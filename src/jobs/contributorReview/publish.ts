/**
 * Publication of a stored contributor review as the contributor. The payload is
 * built from the persisted analysis, saved with its marker and hash before the
 * single GitHub write, and an earlier attempt whose outcome was never observed
 * is reconciled against GitHub before another write. The model never runs
 * here. A native review is always event COMMENT; the contributor's own
 * pending review is never read for reuse, submitted, or changed.
 */

import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import type { VerifiedTarget } from '../../../packages/api/contributorReviews/admission.js';
import type { ContributorCredentialStore } from '../../../packages/api/contributorReviews/credentialStore.js';
import { type ContributorGitHub, GitHubRequestError, isRecord, repoPath } from '../../../packages/api/contributorReviews/githubClient.js';
import type { ContributorReviewRecords, PublicationOutcome } from '../../../packages/api/contributorReviews/records.js';
import { type ContributorPublicationRow, type ContributorRequestRow, toMillis } from '../../../packages/api/contributorReviews/types.js';
import type { StoredContributorAnalysis, StoredContributorCoverage } from './analysis.js';
import { buildAnchorMap } from './anchors.js';
import { buildNativeReviewPayload, buildSummaryCommentPayload, type PublicationTarget, requestMarker } from './payloads.js';
import { type ListedIssueComment, type ListedReview, type ListedReviewComment, mapInlineCommentIds, matchNativeReview, matchSummaryComment } from './reconcile.js';
import { listPullFiles, patchDigest } from './snapshot.js';

const PER_PAGE = 100;
/** Bound on listing pages read while reconciling; a longer history leaves the outcome unknown. */
const MAX_RECONCILE_PAGES = 30;
/** Clock-skew margin for the `since` filter on conversation comments. */
const SINCE_MARGIN_MS = 10 * 60 * 1000;

export interface PublisherDependencies {
    records: ContributorReviewRecords;
    credentials: Pick<ContributorCredentialStore, 'markRejected'>;
    logger: Logger;
}

export type PublicationResult = 'published' | 'failed' | 'publication_uncertain' | 'skipped';

interface PublicationPlan {
    format: ContributorRequestRow['format'];
    path: string;
    payload: { body: string };
    marker: string;
    inlineCount: number;
    overflowCount: number;
}

interface Publisher {
    row: ContributorRequestRow;
    verified: VerifiedTarget;
    deps: PublisherDependencies;
}

/**
 * Publishes an `analyzed` request whose target the caller just rechecked.
 * Building the plan reads GitHub before the claim, so a failure there leaves
 * the request `analyzed` and throws for the caller to retry or end. After the
 * claim, every outcome is recorded and nothing throws for GitHub reasons.
 */
export async function publishContributorReview(row: ContributorRequestRow, verified: VerifiedTarget, deps: PublisherDependencies): Promise<PublicationResult> {
    const plan = await planPublication(row, verified);
    const claimToken = await deps.records.claimPublication(row.id);
    if (!claimToken) return 'skipped';
    const publisher: Publisher = { row, verified, deps };

    const previous = await deps.records.latestPublication(row.id);
    if (previous && (previous.state === 'pending' || previous.state === 'uncertain')) {
        const reconciled = await reconcileOrHold(publisher, claimToken, previous);
        if (reconciled !== null) return reconciled;
    }

    const payloadJson = JSON.stringify(plan.payload);
    const attempt = await deps.records.recordAttempt(row.id, claimToken, {
        format: plan.format,
        publisherGitHubUserId: verified.credential.githubUserId,
        commitId: row.head_sha,
        marker: plan.marker,
        payloadJson,
        payloadHash: createHash('sha256').update(payloadJson).digest('hex'),
    });
    if (!attempt) return 'skipped';
    deps.logger.info({
        requestId: row.id, publicationId: attempt.id, attempt: attempt.attempt, format: plan.format,
        inlineComments: plan.inlineCount, overflowFindings: plan.overflowCount,
    }, 'Publishing contributor review');
    return send(publisher, claimToken, attempt, plan);
}

async function planPublication(row: ContributorRequestRow, verified: VerifiedTarget): Promise<PublicationPlan> {
    if (!row.analysis_json || !row.coverage_json) {
        throw new Error(`Contributor review ${row.id} is analyzed without a stored analysis`);
    }
    // ProPR wrote both documents in completeAnalysis; they are not external input.
    const analysis = JSON.parse(row.analysis_json) as StoredContributorAnalysis;
    const coverage = JSON.parse(row.coverage_json) as StoredContributorCoverage;
    const target: PublicationTarget = {
        requestId: row.id, repository: verified.repository, pullNumber: row.pull_number, headSha: row.head_sha, baseSha: row.base_sha,
    };
    const marker = requestMarker(row.id, row.head_sha);
    const base = repoPath(verified.repository);
    if (row.format === 'summary') {
        const build = buildSummaryCommentPayload(target, analysis, coverage);
        return {
            format: 'summary', path: `${base}/issues/${row.pull_number}/comments`, payload: build.payload, marker,
            inlineCount: 0, overflowCount: build.overflowFindingIds.length,
        };
    }
    // Anchor only to patches identical to the ones the reviewer saw.
    const files = await listPullFiles(verified.github, verified.repository, row.pull_number);
    const reviewed = files.filter(file => file.patch !== undefined && coverage.reviewedFiles[file.filename] === patchDigest(file.patch));
    const build = buildNativeReviewPayload(target, analysis, coverage, buildAnchorMap(reviewed));
    return {
        format: 'inline', path: `${base}/pulls/${row.pull_number}/reviews`, payload: build.payload, marker,
        inlineCount: build.inlineFindingIds.length, overflowCount: build.overflowFindingIds.length,
    };
}

/**
 * Resolves an earlier attempt that may have reached GitHub. Returns the final
 * result when it was found or cannot be checked, or null when GitHub shows it
 * never landed and a new attempt may go out.
 */
async function reconcileOrHold(publisher: Publisher, claimToken: string, previous: ContributorPublicationRow): Promise<PublicationResult | null> {
    const { row, deps } = publisher;
    let found: PublicationOutcome | null;
    try {
        found = await findPublished(publisher, previous);
    } catch (error) {
        await noteRejectedCredential(publisher, error);
        deps.logger.warn({ err: error, requestId: row.id, publicationId: previous.id }, 'Contributor review reconciliation could not read GitHub');
        await deps.records.markPublicationUncertain(row.id, claimToken, previous.id,
            'ProPR could not check GitHub for an earlier publication attempt, so it did not post again. Retry to check once more.');
        return 'publication_uncertain';
    }
    if (found) {
        await deps.records.completePublication(row.id, claimToken, previous.id, found);
        deps.logger.info({ requestId: row.id, publicationId: previous.id }, 'Contributor review publication found on GitHub by reconciliation');
        return 'published';
    }
    await deps.records.markAttemptAbsent(previous.id);
    return null;
}

async function send(publisher: Publisher, claimToken: string, attempt: ContributorPublicationRow, plan: PublicationPlan): Promise<PublicationResult> {
    const { row, verified, deps } = publisher;
    let created: { id: number; url: string } | null;
    try {
        created = createdObject((await verified.github.post(plan.path, plan.payload)).body);
    } catch (error) {
        if (!(error instanceof GitHubRequestError)) throw error;
        if (!error.ambiguous) return refuse(publisher, claimToken, attempt.id, error);
        created = null;
    }
    if (created) {
        const inlineCommentIds = plan.format === 'inline' && plan.inlineCount > 0 ? await inlineReceipts(publisher, created.id) : undefined;
        await deps.records.completePublication(row.id, claimToken, attempt.id, {
            githubId: String(created.id), url: created.url, ...(inlineCommentIds && { inlineCommentIds }),
        });
        deps.logger.info({ requestId: row.id, publicationId: attempt.id, url: created.url }, 'Contributor review published');
        return 'published';
    }
    // The write may have landed: look before deciding, and never post again here.
    const found = await findPublished(publisher, attempt).catch((error: unknown) => {
        deps.logger.warn({ err: error, requestId: row.id, publicationId: attempt.id }, 'Contributor review reconciliation after a lost response failed');
        return null;
    });
    if (found) {
        await deps.records.completePublication(row.id, claimToken, attempt.id, found);
        return 'published';
    }
    await deps.records.markPublicationUncertain(row.id, claimToken, attempt.id,
        'GitHub did not confirm the publication and ProPR could not find it yet. Retry to check GitHub again before anything is posted.');
    return 'publication_uncertain';
}

/** GitHub definitively refused the write. The analysis stays stored for a publication-only retry. */
async function refuse(publisher: Publisher, claimToken: string, publicationId: string, error: GitHubRequestError): Promise<PublicationResult> {
    const { row, deps } = publisher;
    await noteRejectedCredential(publisher, error);
    deps.logger.warn({ requestId: row.id, publicationId, status: error.status }, 'GitHub refused the contributor review publication');
    await deps.records.failPublication(row.id, claimToken, publicationId, refusal(row.format, error.status));
    return 'failed';
}

function refusal(format: ContributorRequestRow['format'], status: number): { code: string; message: string } {
    const kept = 'The analysis is kept; retry to publish it without running the model again.';
    if (status === 401) {
        return { code: 'CREDENTIAL_REVOKED', message: `GitHub rejected the contributor credential (HTTP 401). Reconnect it in Settings → Contributor reviews. ${kept}` };
    }
    if (status === 403 || status === 429) {
        return { code: 'GITHUB_FORBIDDEN', message: `GitHub refused the publication (HTTP ${status}). The conversation may be locked, the credential may lack access, or GitHub may be rate limiting the account. ${kept}` };
    }
    if (status === 422 && format === 'inline') {
        return {
            code: 'GITHUB_REJECTED',
            message: `GitHub rejected the review (HTTP 422). A pending review of your own on this pull request causes this; ProPR does not submit or change it. Submit or delete it on GitHub, then retry. ${kept}`,
        };
    }
    return { code: 'GITHUB_REJECTED', message: `GitHub rejected the publication (HTTP ${status}). ${kept}` };
}

/** A 401 means the token stopped working: mark it so Settings shows why, fenced by its revision. */
async function noteRejectedCredential(publisher: Publisher, error: unknown): Promise<void> {
    if (error instanceof GitHubRequestError && error.status === 401) {
        await publisher.deps.credentials.markRejected(publisher.row.owner_id, publisher.verified.credential.revision);
    }
}

function createdObject(body: unknown): { id: number; url: string } | null {
    if (!isRecord(body) || typeof body.id !== 'number' || typeof body.html_url !== 'string') return null;
    return { id: body.id, url: body.html_url };
}

/**
 * Looks for the attempt's exact payload on GitHub: by the publishing account,
 * with the request marker, at the reviewed commit, with the saved body. Throws
 * when GitHub cannot be read completely.
 */
async function findPublished(publisher: Publisher, attempt: ContributorPublicationRow): Promise<PublicationOutcome | null> {
    const { row, verified } = publisher;
    const saved: unknown = JSON.parse(attempt.payload_json);
    const body = isRecord(saved) && typeof saved.body === 'string' ? saved.body : '';
    const base = repoPath(verified.repository);
    if (attempt.format === 'summary') {
        const since = new Date((toMillis(attempt.created_at) ?? Date.now()) - SINCE_MARGIN_MS).toISOString();
        const comments = await listPages(verified.github, `${base}/issues/${row.pull_number}/comments?since=${encodeURIComponent(since)}`, parseIssueComment);
        const match = matchSummaryComment(comments, { publisherId: attempt.publisher_github_user_id, body });
        return match ? { githubId: String(match.id), url: match.html_url } : null;
    }
    const reviews = await listPages(verified.github, `${base}/pulls/${row.pull_number}/reviews`, parseReview);
    const match = matchNativeReview(reviews, { publisherId: attempt.publisher_github_user_id, commitId: attempt.commit_id, body });
    if (!match) return null;
    const inlineCommentIds = await inlineReceipts(publisher, match.id);
    return { githubId: String(match.id), url: match.html_url, ...(inlineCommentIds && { inlineCommentIds }) };
}

/**
 * Maps each finding to its inline comment ID. The review itself is already
 * confirmed, so a failure here only leaves the receipts unrecorded.
 */
async function inlineReceipts(publisher: Publisher, reviewId: number): Promise<Record<string, number> | undefined> {
    const { row, verified, deps } = publisher;
    try {
        const comments = await listPages(verified.github, `${repoPath(verified.repository)}/pulls/${row.pull_number}/reviews/${reviewId}/comments`, parseReviewComment);
        return mapInlineCommentIds(comments, row.id, row.head_sha);
    } catch (error) {
        deps.logger.warn({ err: error, requestId: row.id, reviewId }, 'Contributor review inline comment receipts could not be read');
        return undefined;
    }
}

async function listPages<T>(github: ContributorGitHub, path: string, parse: (value: unknown) => T | null): Promise<T[]> {
    const items: T[] = [];
    const separator = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= MAX_RECONCILE_PAGES; page += 1) {
        const { body } = await github.get(`${path}${separator}per_page=${PER_PAGE}&page=${page}`);
        if (!Array.isArray(body)) throw new Error('GitHub returned an unexpected list while reconciling a contributor review');
        for (const entry of body) {
            const item = parse(entry);
            if (item) items.push(item);
        }
        if (body.length < PER_PAGE) return items;
    }
    throw new Error(`More than ${MAX_RECONCILE_PAGES * PER_PAGE} entries to reconcile; the publication outcome stays unknown`);
}

function userOf(value: unknown): { id: number } | null {
    return isRecord(value) && typeof value.id === 'number' ? { id: value.id } : null;
}

function parseReview(value: unknown): ListedReview | null {
    if (!isRecord(value) || typeof value.id !== 'number') return null;
    return {
        id: value.id,
        user: userOf(value.user),
        body: typeof value.body === 'string' ? value.body : null,
        commit_id: typeof value.commit_id === 'string' ? value.commit_id : null,
        state: typeof value.state === 'string' ? value.state : '',
        html_url: typeof value.html_url === 'string' ? value.html_url : '',
    };
}

function parseIssueComment(value: unknown): ListedIssueComment | null {
    if (!isRecord(value) || typeof value.id !== 'number') return null;
    return {
        id: value.id,
        user: userOf(value.user),
        ...(typeof value.body === 'string' && { body: value.body }),
        html_url: typeof value.html_url === 'string' ? value.html_url : '',
    };
}

function parseReviewComment(value: unknown): ListedReviewComment | null {
    if (!isRecord(value) || typeof value.id !== 'number' || typeof value.body !== 'string') return null;
    return { id: value.id, body: value.body };
}
