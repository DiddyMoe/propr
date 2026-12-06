/**
 * The contributor review worker job end to end against stored records and a
 * fake GitHub: a queued request is rechecked, read, claimed, analyzed once and
 * published; a moved target ends stale; transient GitHub failures retry before
 * the claim; a claimed failure or cancellation is recorded and never published;
 * and an analyzed request publishes without running the model again.
 */
import { after, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Agent, AnalysisResult, AnalyzeOptions } from '../packages/core/src/agents/types.js';
import type { ContributorReviewRecords as Records } from '../packages/api/contributorReviews/records.js';
import type { ContributorRequestRow } from '../packages/api/contributorReviews/types.js';
import type { ContributorReviewJobServices } from '../src/jobs/contributorReview/job.js';
import type { ReviewRuntimeSettings } from '../src/jobs/reviewRuntimeSettings.js';
import {
    createDatabase, CREDENTIAL_REVISION, FakeGitHub, HEAD, insertRequest, MOVED_HEAD, OWNER, REVIEW_TEXT, silentLogger,
} from './helpers/contributorReviewFakes.js';

const { processContributorReviewJob } = await import('../src/jobs/contributorReview/job.js');
const { ContributorReviewRecords } = await import('../packages/api/contributorReviews/records.js');
const { ContributorReviewError } = await import('../packages/api/contributorReviews/types.js');
const { GitHubRequestError } = await import('../packages/api/contributorReviews/githubClient.js');
const { closeConnection, logger } = await import('@propr/core');

mock.method(logger, 'withCorrelation', () => silentLogger);
const database = await createDatabase();
after(async () => {
    mock.restoreAll();
    await database.destroy();
    await closeConnection();
});

const SETTINGS: ReviewRuntimeSettings = {
    reviewPromptOverride: '', reviewContextEnabled: true, reviewContextModel: '', fastAnalysisModel: '',
    configuredReviewMaxContextTokens: 0, reviewContextBudgetPercent: 100,
};

type Recheck = ContributorReviewJobServices['admission']['recheck'];

interface Harness {
    services: ContributorReviewJobServices;
    github: FakeGitHub;
    records: Records;
    /** The verifyReviewer flag of each recheck, in order. */
    rechecks: boolean[];
    analyzeCalls: AnalyzeOptions[];
    rejected: Array<[string, number]>;
    /** Replaces the recheck; the default verifies against the fake GitHub. */
    recheck: Recheck | null;
    respond: (row: ContributorRequestRow) => Promise<AnalysisResult>;
}

let h: Harness;

beforeEach(() => {
    const records = new ContributorReviewRecords(database);
    const github = new FakeGitHub();
    const harness: Harness = {
        github, records, rechecks: [], analyzeCalls: [], rejected: [], recheck: null,
        respond: async () => ({ response: REVIEW_TEXT, modelUsed: 'opus', executionTimeMs: 5, success: true }),
        services: undefined as unknown as ContributorReviewJobServices,
    };
    let current: ContributorRequestRow | null = null;
    const agent = {
        config: { id: 'claude', type: 'claude', alias: 'claude', enabled: true, dockerImage: 'unused', configPath: '', supportedModels: ['opus'] },
        goalCapable: false,
        executeTask: async () => { throw new Error('a contributor review never executes a task'); },
        analyze: async (_prompt: string, options: AnalyzeOptions) => {
            harness.analyzeCalls.push(options);
            return harness.respond(current!);
        },
        healthCheck: async () => true,
    } as unknown as Agent;
    harness.services = {
        records,
        admission: {
            recheck: async (row, options) => {
                current = row;
                harness.rechecks.push(options.verifyReviewer);
                return harness.recheck ? harness.recheck(row, options) : github.verified();
            },
        },
        credentials: { markRejected: async (ownerId, revision) => { harness.rejected.push([ownerId, revision]); } },
        loadAgent: async () => agent,
        loadSettings: async () => SETTINGS,
    };
    h = harness;
});

const job = (row: ContributorRequestRow, attemptsMade = 0, attempts = 3) =>
    ({ data: { requestId: row.id, correlationId: `corr-${row.id}` }, attemptsMade, opts: { attempts } });

const run = (row: ContributorRequestRow, attemptsMade = 0, attempts = 3) =>
    processContributorReviewJob(job(row, attemptsMade, attempts), h.services);

const stored = async (row: ContributorRequestRow) => (await h.records.get(row.id))!;

const headMoved = () => new ContributorReviewError('HEAD_MOVED', 'The pull request moved.', 409, { stale: true });

describe('a queued request', () => {
    test('is rechecked, analyzed once under confinement, and published as one COMMENT review', async () => {
        const row = await insertRequest(h.records);
        assert.deepEqual(await run(row), { status: 'published', correlationId: `corr-${row.id}` });

        assert.deepEqual(h.rechecks, [true, false], 'the reviewer is verified before analysis only');
        assert.equal(h.analyzeCalls.length, 1);
        assert.equal(h.analyzeCalls[0]!.confinement, 'supplied-context');
        assert.equal(h.github.posts().length, 1);
        const payload = h.github.posts()[0]!.body as { event: string; commit_id: string; comments: Array<{ path: string; line: number }> };
        assert.equal(payload.event, 'COMMENT');
        assert.equal(payload.commit_id, HEAD);
        assert.deepEqual(payload.comments.map(comment => [comment.path, comment.line]), [['src/a.ts', 11]]);

        const saved = await stored(row);
        assert.equal(saved.state, 'published');
        assert.equal(saved.analysis_attempts, 1);
        assert.equal(saved.publication_url, h.github.reviews[0]!.html_url);
        assert.deepEqual(JSON.parse(saved.analysis_json!).findings.map((finding: { id: string }) => finding.id), ['F1', 'F2']);
    });

    test('a preview stops after analysis and never writes to GitHub', async () => {
        const row = await insertRequest(h.records, { publish: false });
        assert.equal((await run(row)).status, 'preview_complete');
        assert.equal(h.github.posts().length, 0);
        assert.deepEqual(h.rechecks, [true]);
        assert.equal((await stored(row)).state, 'preview_complete');
    });
});

describe('before the analysis claim', () => {
    test('a stale recheck ends the request stale without claiming or reading GitHub', async () => {
        const row = await insertRequest(h.records);
        h.recheck = async () => { throw headMoved(); };
        assert.equal((await run(row)).status, 'stale');

        const saved = await stored(row);
        assert.equal(saved.state, 'stale');
        assert.equal(saved.error_code, 'HEAD_MOVED');
        assert.equal(saved.analysis_attempts, 0);
        assert.equal(saved.claim_token, null);
        assert.equal(h.analyzeCalls.length, 0);
        assert.equal(h.github.calls.length, 0);
    });

    test('a head that moves while the snapshot is read ends the request stale', async () => {
        for (const heads of [[MOVED_HEAD], [HEAD, MOVED_HEAD]]) {
            const row = await insertRequest(h.records);
            h.github.heads = [...heads];
            assert.equal((await run(row)).status, 'stale', heads.join(' then '));
            const saved = await stored(row);
            assert.equal(saved.state, 'stale');
            assert.equal(saved.error_code, 'HEAD_MOVED');
            assert.equal(saved.analysis_attempts, 0);
        }
        assert.equal(h.analyzeCalls.length, 0);
    });

    test('a transient GitHub failure throws for a BullMQ retry, then ends failed on the last attempt', async () => {
        const row = await insertRequest(h.records);
        h.github.getFailures.set('/repos/acme/widgets/pulls/7', 502);
        await assert.rejects(run(row, 0, 3), (error: unknown) => error instanceof GitHubRequestError && error.status === 502);
        await assert.rejects(run(row, 1, 3), GitHubRequestError);
        let saved = await stored(row);
        assert.equal(saved.state, 'queued', 'nothing is recorded while attempts remain');
        assert.equal(saved.analysis_attempts, 0);

        assert.equal((await run(row, 2, 3)).status, 'failed');
        saved = await stored(row);
        assert.equal(saved.state, 'failed');
        assert.equal(saved.error_code, 'GITHUB_UNAVAILABLE');
        assert.match(saved.error_message ?? '', /HTTP 502/);
        assert.equal(saved.analysis_attempts, 0);
        assert.equal(h.analyzeCalls.length, 0);
    });

    test('a transient recheck failure without retries left ends failed with its own code', async () => {
        const row = await insertRequest(h.records);
        h.recheck = async () => { throw new ContributorReviewError('GITHUB_UNAVAILABLE', 'GitHub is unavailable.', 503); };
        await assert.rejects(run(row, 0, 2), { code: 'GITHUB_UNAVAILABLE' });
        assert.equal((await stored(row)).state, 'queued');
        assert.equal((await run(row, 0, 1)).status, 'failed', 'a single-attempt job is its own last attempt');
        assert.equal((await stored(row)).error_code, 'GITHUB_UNAVAILABLE');
    });

    test('a 401 marks the credential rejected and ends failed with CREDENTIAL_UNAVAILABLE on the first attempt', async () => {
        const row = await insertRequest(h.records);
        h.github.getFailures.set('/repos/acme/widgets/pulls/7', 401);
        assert.equal((await run(row, 0, 3)).status, 'failed');

        assert.deepEqual(h.rejected, [[OWNER, CREDENTIAL_REVISION]]);
        const saved = await stored(row);
        assert.equal(saved.state, 'failed');
        assert.equal(saved.error_code, 'CREDENTIAL_UNAVAILABLE');
        assert.match(saved.error_message ?? '', /Reconnect it/);
        assert.equal(saved.analysis_attempts, 0);
        assert.equal(h.analyzeCalls.length, 0);
    });
});

describe('after the analysis claim', () => {
    test('an analysis failure ends the claimed request failed and stores nothing', async () => {
        const row = await insertRequest(h.records);
        h.respond = async () => ({ response: 'Looks good to me!', modelUsed: 'opus', executionTimeMs: 5, success: true });
        assert.equal((await run(row)).status, 'failed');

        const saved = await stored(row);
        assert.equal(saved.state, 'failed');
        assert.equal(saved.error_code, 'INVALID_REVIEW_OUTPUT');
        assert.equal(saved.analysis_json, null);
        assert.equal(saved.coverage_json, null);
        assert.equal(saved.claim_token, null);
        assert.equal(saved.analysis_attempts, 1);
        assert.equal(h.github.posts().length, 0);
    });

    test('an unexpected error is recorded with a generic message that does not echo it', async () => {
        const row = await insertRequest(h.records);
        h.services.loadSettings = async () => { throw new Error('SQLITE_CANTOPEN /srv/propr/secret.sqlite'); };
        assert.equal((await run(row)).status, 'failed');
        const saved = await stored(row);
        assert.equal(saved.error_code, 'INTERNAL_ERROR');
        assert.ok(!(saved.error_message ?? '').includes('secret.sqlite'));
        assert.equal(h.analyzeCalls.length, 0);
    });

    test('a request cancelled during analysis discards the result and never publishes', async () => {
        const row = await insertRequest(h.records);
        h.respond = async current => {
            await h.records.cancel(OWNER, current.id);
            return { response: REVIEW_TEXT, modelUsed: 'opus', executionTimeMs: 5, success: true };
        };
        assert.equal((await run(row)).status, 'skipped');

        const saved = await stored(row);
        assert.equal(saved.state, 'cancelled');
        assert.equal(saved.analysis_json, null);
        assert.equal(h.github.posts().length, 0);
        assert.deepEqual(h.rechecks, [true]);
    });

    test('a duplicate delivery during or after the claim never runs the model again', async () => {
        const row = await insertRequest(h.records);
        const duplicates: string[] = [];
        h.respond = async current => {
            duplicates.push(String((await run(current)).status));
            return { response: REVIEW_TEXT, modelUsed: 'opus', executionTimeMs: 5, success: true };
        };
        assert.equal((await run(row)).status, 'published');
        assert.deepEqual(duplicates, ['skipped'], 'a delivery while the analysis runs finds no work');
        assert.equal((await run(row)).status, 'skipped', 'a delivery after publication finds no work');
        assert.equal(h.analyzeCalls.length, 1);
        assert.equal(h.github.posts().length, 1);
        assert.equal((await stored(row)).analysis_attempts, 1);
    });

    test('two concurrent deliveries of a queued request analyze and publish once', async () => {
        const row = await insertRequest(h.records);
        const results = await Promise.all([run(row), run(row)]);
        assert.deepEqual(results.map(result => result.status).sort(), ['published', 'skipped']);
        assert.equal(h.analyzeCalls.length, 1);
        assert.equal(h.github.posts().length, 1);
    });
});

describe('an analyzed request', () => {
    async function refusedOnce(): Promise<ContributorRequestRow> {
        const row = await insertRequest(h.records);
        h.github.postOutcomes = [{ land: false, respond: 403 }];
        assert.equal((await run(row)).status, 'failed');
        const saved = await stored(row);
        assert.equal(saved.error_code, 'GITHUB_FORBIDDEN');
        assert.ok(saved.analysis_json);
        return saved;
    }

    test('a retry after a refused publication publishes without running the model again', async () => {
        const row = await refusedOnce();
        assert.equal((await h.records.retry(OWNER, row.id)).state, 'analyzed');
        assert.equal((await run(row)).status, 'published');

        assert.equal(h.analyzeCalls.length, 1);
        assert.deepEqual(h.rechecks, [true, false, false]);
        assert.equal(h.github.posts().length, 2);
        const saved = await stored(row);
        assert.equal(saved.state, 'published');
        assert.equal(saved.analysis_attempts, 1);
    });

    test('a head that moved before publication ends stale with nothing posted', async () => {
        const row = await refusedOnce();
        await h.records.retry(OWNER, row.id);
        h.recheck = async () => { throw headMoved(); };
        assert.equal((await run(row)).status, 'stale');

        const saved = await stored(row);
        assert.equal(saved.state, 'stale');
        assert.equal(saved.error_code, 'HEAD_MOVED');
        assert.ok(saved.analysis_json, 'the analysis stays stored');
        assert.equal(h.github.posts().length, 1, 'only the refused first write');
        assert.equal(h.analyzeCalls.length, 1);
    });

    test('a transient failure before the publication claim keeps it analyzed until the last attempt', async () => {
        const row = await refusedOnce();
        await h.records.retry(OWNER, row.id);
        h.github.getFailures.set('/repos/acme/widgets/pulls/7/files', 500);
        await assert.rejects(run(row, 0, 2), GitHubRequestError);
        assert.equal((await stored(row)).state, 'analyzed');

        assert.equal((await run(row, 1, 2)).status, 'failed');
        const saved = await stored(row);
        assert.equal(saved.state, 'failed');
        assert.equal(saved.error_code, 'GITHUB_UNAVAILABLE');
        assert.ok(saved.analysis_json);
        assert.equal(h.github.posts().length, 1);
        assert.equal(h.analyzeCalls.length, 1);
    });

    test('a 401 while planning the publication marks the credential rejected', async () => {
        const row = await refusedOnce();
        await h.records.retry(OWNER, row.id);
        h.github.getFailures.set('/repos/acme/widgets/pulls/7/files', 401);
        assert.equal((await run(row)).status, 'failed');
        assert.deepEqual(h.rejected, [[OWNER, CREDENTIAL_REVISION]]);
        assert.equal((await stored(row)).error_code, 'CREDENTIAL_UNAVAILABLE');
    });
});
