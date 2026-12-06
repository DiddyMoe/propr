/**
 * The worker job for one contributor review request. A `queued` request is
 * rechecked, its public snapshot read, then claimed and analyzed once; an
 * `analyzed` request is rechecked and published. Work before a claim may be
 * retried by BullMQ for transient GitHub failures. Claimed work records its own
 * outcome, and nothing here posts an error to GitHub: the owner reads it in
 * ProPR.
 */

import type { Job } from 'bullmq';
import type { Logger } from 'pino';
import { type Agent, AgentRegistry, type ContributorReviewJobData, type JobResult, logger } from '@propr/core';
import { ContributorReviewAdmission, type VerifiedTarget } from '../../../packages/api/contributorReviews/admission.js';
import { ContributorCredentialStore } from '../../../packages/api/contributorReviews/credentialStore.js';
import { GitHubRequestError } from '../../../packages/api/contributorReviews/githubClient.js';
import { ContributorReviewRecords } from '../../../packages/api/contributorReviews/records.js';
import { type ContributorRequestRow, ContributorReviewError } from '../../../packages/api/contributorReviews/types.js';
import { loadReviewRuntimeSettings, type ReviewRuntimeSettings } from '../reviewRuntimeSettings.js';
import { type ContributorAnalysisResult, runContributorAnalysis } from './analysis.js';
import { publishContributorReview } from './publish.js';
import { type PullSnapshot, readPullSnapshot } from './snapshot.js';

export interface ContributorReviewJobServices {
    records: ContributorReviewRecords;
    admission: Pick<ContributorReviewAdmission, 'recheck'>;
    credentials: Pick<ContributorCredentialStore, 'markRejected'>;
    loadAgent: (alias: string) => Promise<Agent>;
    loadSettings: (log: Logger) => Promise<ReviewRuntimeSettings>;
}

type JobAttempt = Pick<Job<ContributorReviewJobData>, 'data' | 'attemptsMade' | 'opts'>;

interface JobContext {
    services: ContributorReviewJobServices;
    log: Logger;
    correlationId: string;
    lastAttempt: boolean;
}

async function loadRegisteredAgent(alias: string): Promise<Agent> {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    const agent = registry.getAgentByAlias(alias);
    if (!agent) throw new ContributorReviewError('REVIEWER_UNAVAILABLE', `The reviewer agent ${alias} is no longer configured. Request a new review with an enabled model.`, 409);
    return agent;
}

function defaultServices(): ContributorReviewJobServices {
    const records = new ContributorReviewRecords();
    const credentials = new ContributorCredentialStore();
    return {
        records,
        credentials,
        admission: new ContributorReviewAdmission({ records, credentials }),
        loadAgent: loadRegisteredAgent,
        loadSettings: loadReviewRuntimeSettings,
    };
}

export async function processContributorReviewJob(job: JobAttempt, services: ContributorReviewJobServices = defaultServices()): Promise<JobResult> {
    const { requestId, correlationId } = job.data;
    const context: JobContext = {
        services,
        log: logger.withCorrelation(correlationId, { requestId }),
        correlationId,
        lastAttempt: job.attemptsMade + 1 >= (job.opts.attempts ?? 1),
    };
    let row = await services.records.get(requestId);
    if (row?.state === 'queued') {
        const analyzed = await analyze(row, context);
        if (analyzed !== 'analyzed') return { status: analyzed, correlationId };
        row = await services.records.get(requestId);
    }
    if (row?.state !== 'analyzed') {
        context.log.info({ state: row?.state ?? 'missing' }, 'Contributor review job found no work in this state');
        return { status: 'skipped', correlationId };
    }
    return { status: await publish(row, context), correlationId };
}

async function analyze(row: ContributorRequestRow, context: JobContext): Promise<string> {
    const { services, log } = context;
    let verified: VerifiedTarget | undefined;
    let snapshot: PullSnapshot;
    try {
        verified = await services.admission.recheck(row, { verifyReviewer: true });
        snapshot = await readPullSnapshot(verified.github, { repository: verified.repository, pullNumber: row.pull_number, headSha: row.head_sha });
    } catch (error) {
        return settleUnclaimed(row, error, context, verified);
    }

    const claimToken = await services.records.claimAnalysis(row.id);
    if (!claimToken) return 'skipped';
    let result: ContributorAnalysisResult;
    try {
        const agent = await services.loadAgent(row.agent_alias);
        const settings = await services.loadSettings(log);
        result = await runContributorAnalysis(agent, row, snapshot, { settings, correlationId: context.correlationId, logger: log });
    } catch (error) {
        const failure = describeFailure(error);
        await services.records.endClaimed(row.id, claimToken, failure);
        log.warn({ err: error, code: failure.code }, 'Contributor review analysis failed');
        return 'failed';
    }
    const next = await services.records.completeAnalysis(row.id, claimToken, JSON.stringify(result.analysis), JSON.stringify(result.coverage));
    if (!next) {
        log.info('Contributor review analysis finished after its claim ended (cancelled or expired); the result was discarded');
        return 'skipped';
    }
    log.info({ state: next, findings: result.analysis.findings.length }, 'Contributor review analysis stored');
    return next;
}

async function publish(row: ContributorRequestRow, context: JobContext): Promise<string> {
    const { services, log } = context;
    let verified: VerifiedTarget | undefined;
    try {
        verified = await services.admission.recheck(row, { verifyReviewer: false });
        return await publishContributorReview(row, verified, { records: services.records, credentials: services.credentials, logger: log });
    } catch (error) {
        return settleUnclaimed(row, error, context, verified);
    }
}

/**
 * Ends an unclaimed request, from the state it was read in, after a failed
 * recheck or read. A moved target ends
 * `stale`; another ProPR-explained refusal ends `failed`. A transient failure
 * throws so BullMQ retries, and ends `failed` on the last attempt, where an
 * owner retry resumes from the same state without spending again.
 */
async function settleUnclaimed(row: ContributorRequestRow, error: unknown, context: JobContext, verified: VerifiedTarget | undefined): Promise<string> {
    const { services, log } = context;
    let reason = error;
    if (error instanceof GitHubRequestError && error.status === 401 && verified) {
        await services.credentials.markRejected(row.owner_id, verified.credential.revision);
        reason = new ContributorReviewError('CREDENTIAL_UNAVAILABLE', 'GitHub rejected the contributor credential. Reconnect it in Settings → Contributor reviews, then retry.', 409, { cause: error });
    }
    if (reason instanceof ContributorReviewError && (reason.stale || reason.status < 500)) {
        const state = reason.stale ? 'stale' : 'failed';
        await services.records.endUnclaimed(row.id, row.state, state, { code: reason.code, message: reason.message });
        log.info({ code: reason.code, state }, 'Contributor review ended before work started');
        return state;
    }
    if (!context.lastAttempt) throw reason;
    const failure = describeFailure(reason);
    await services.records.endUnclaimed(row.id, row.state, 'failed', failure);
    log.warn({ err: reason, code: failure.code }, 'Contributor review gave up after its last attempt');
    return 'failed';
}

/** An owner-facing failure: ProPR's own message, or a generic one that never echoes a lower-level error. */
function describeFailure(error: unknown): { code: string; message: string } {
    if (error instanceof ContributorReviewError) return { code: error.code, message: error.message };
    if (error instanceof GitHubRequestError) {
        return { code: 'GITHUB_UNAVAILABLE', message: `GitHub did not answer through the contributor credential (HTTP ${error.status || 'no response'}). Retry the review.` };
    }
    return { code: 'INTERNAL_ERROR', message: 'ProPR could not finish this step. Retry the review; the worker log has the details.' };
}
