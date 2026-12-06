/**
 * Publication of a stored contributor review: one GitHub write in the chosen
 * format, a refusal recorded without a model rerun, and a write whose outcome
 * was not observed reconciled by its marker instead of being posted twice.
 */
import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ActionableFinding } from '../src/jobs/reviewOutputParser.js';
import type { ContributorReviewRecords as Records } from '../packages/api/contributorReviews/records.js';
import type { ContributorRequestRow, ContributorReviewFormat } from '../packages/api/contributorReviews/types.js';
import type { StoredContributorAnalysis, StoredContributorCoverage } from '../src/jobs/contributorReview/analysis.js';
import {
    createDatabase, CREDENTIAL_REVISION, FakeGitHub, HEAD, insertRequest, OWNER, PATCH_A, PUBLISHER_ID, silentLogger,
} from './helpers/contributorReviewFakes.js';

const { publishContributorReview } = await import('../src/jobs/contributorReview/publish.js');
const { findingMarker, requestMarker } = await import('../src/jobs/contributorReview/payloads.js');
const { patchDigest } = await import('../src/jobs/contributorReview/snapshot.js');
const { ContributorReviewRecords } = await import('../packages/api/contributorReviews/records.js');
const { closeConnection } = await import('@propr/core');

const database = await createDatabase();
after(async () => {
    await database.destroy();
    await closeConnection();
});

/** The patch of src/b.ts the reviewer saw, and the one GitHub serves now. */
const PATCH_B_REVIEWED = '@@ -1,2 +1,3 @@\n b1\n+b2\n b3';
const PATCH_B_CURRENT = '@@ -1,2 +1,3 @@\n b1\n+b2 changed\n b3';

function finding(n: number, location: ActionableFinding['location']): ActionableFinding {
    return {
        id: `F${n}`, title: `Finding ${n}`, category: 'correctness', violatedRequirement: `Requirement ${n}.`,
        evidence: `src/a.ts:${n} — trace ${n}.`, introducedByPR: true, introducedByPRExplanation: 'the PR added it',
        requiredForMerge: true, minimumCorrection: `Correction ${n}.`, ...(location && { location }),
    };
}

const ANALYSIS: StoredContributorAnalysis = {
    reviewer: { agentAlias: 'claude', model: 'opus' },
    status: 'valid_with_blockers',
    overall: 'The change is close.',
    findings: [
        finding(1, { path: 'src/a.ts', side: 'RIGHT', line: 11 }),
        // Outside every hunk: never an inline comment.
        finding(2, { path: 'src/a.ts', side: 'RIGHT', line: 99 }),
        // Inside the hunk, but the patch changed after the review: stays in the body.
        finding(3, { path: 'src/b.ts', side: 'RIGHT', line: 2 }),
    ],
    suggestions: [],
    score: 6,
    rawOutput: 'unused here',
};

const COVERAGE: StoredContributorCoverage = {
    changedFilesReported: 2, filesListed: 2, fileListCapped: false, missingPatchFiles: [], ioGuardOmittedFiles: [],
    budgetOmittedFiles: [], diffTruncated: false, trimmedSections: [],
    reviewedFiles: { 'src/a.ts': patchDigest(PATCH_A), 'src/b.ts': patchDigest(PATCH_B_REVIEWED) },
};

let records: Records;
let github: FakeGitHub;
let rejected: Array<[string, number]>;

beforeEach(() => {
    records = new ContributorReviewRecords(database);
    github = new FakeGitHub();
    github.files = [
        { filename: 'src/a.ts', status: 'modified', patch: PATCH_A },
        { filename: 'src/b.ts', status: 'modified', patch: PATCH_B_CURRENT },
    ];
    rejected = [];
});

async function analyzedRequest(format: ContributorReviewFormat = 'inline'): Promise<ContributorRequestRow> {
    const row = await insertRequest(records, { format });
    const token = await records.claimAnalysis(row.id);
    assert.ok(token);
    assert.equal(await records.completeAnalysis(row.id, token, JSON.stringify(ANALYSIS), JSON.stringify(COVERAGE)), 'analyzed');
    return (await records.get(row.id))!;
}

const publish = (row: ContributorRequestRow) => publishContributorReview(row, github.verified(), {
    records,
    credentials: { markRejected: async (ownerId: string, revision: number) => { rejected.push([ownerId, revision]); } },
    logger: silentLogger,
});

async function publications(requestId: string) {
    return database('contributor_review_publications').where({ request_id: requestId }).orderBy('attempt', 'asc');
}

describe('publishing a stored review', () => {
    test('inline: one COMMENT review at the reviewed head with only anchored findings inline', async () => {
        const row = await analyzedRequest('inline');
        assert.equal(await publish(row), 'published');

        const posts = github.posts();
        assert.equal(posts.length, 1);
        assert.equal(posts[0]!.path, '/repos/acme/widgets/pulls/7/reviews');
        const payload = posts[0]!.body as { event: string; commit_id: string; body: string; comments: Array<{ path: string; line: number; side: string; body: string }> };
        assert.equal(payload.event, 'COMMENT');
        assert.equal(payload.commit_id, HEAD);
        assert.deepEqual(payload.comments.map(comment => [comment.path, comment.line, comment.side]), [['src/a.ts', 11, 'RIGHT']]);
        assert.ok(payload.comments[0]!.body.includes(findingMarker(row.id, HEAD, 'F1')));
        assert.ok(payload.body.includes(requestMarker(row.id, HEAD)));
        assert.ok(payload.body.includes('#### F2: Finding 2'));
        assert.ok(payload.body.includes('#### F3: Finding 3'));
        assert.ok(!payload.body.includes('#### F1:'));
        // The contributor's pending reviews are never listed before the write.
        assert.ok(!github.calls.some(call => call.method === 'GET' && /\/pulls\/7\/reviews\?/.test(call.path)));

        const stored = (await records.get(row.id))!;
        const review = github.reviews[0]!;
        assert.equal(stored.state, 'published');
        assert.equal(stored.publication_url, review.html_url);
        assert.equal(stored.claim_token, null);
        const [publication] = await publications(row.id);
        assert.equal(publication.state, 'published');
        assert.equal(publication.github_id, String(review.id));
        assert.equal(publication.publisher_github_user_id, String(PUBLISHER_ID));
        assert.equal(publication.marker, requestMarker(row.id, HEAD));
        const inlineComment = github.reviewComments.get(review.id)![0]!;
        assert.deepEqual(JSON.parse(publication.inline_comment_ids), { F1: inlineComment.id });
    });

    test('summary: one issue comment with every finding in the body and the marker', async () => {
        const row = await analyzedRequest('summary');
        assert.equal(await publish(row), 'published');

        const posts = github.posts();
        assert.equal(posts.length, 1);
        assert.equal(posts[0]!.path, '/repos/acme/widgets/issues/7/comments');
        const payload = posts[0]!.body as Record<string, unknown> & { body: string };
        assert.deepEqual(Object.keys(payload), ['body']);
        assert.ok(payload.body.includes(requestMarker(row.id, HEAD)));
        for (const id of ['F1', 'F2', 'F3']) assert.ok(payload.body.includes(`#### ${id}:`), id);
        assert.ok(!github.calls.some(call => call.path.includes('/files')), 'a summary needs no anchors');
        const stored = (await records.get(row.id))!;
        assert.equal(stored.state, 'published');
        assert.equal(stored.publication_url, github.issueComments[0]!.html_url);
    });
});

describe('a write whose outcome was not observed', () => {
    test('a lost response is uncertain, and the retry finds the landed review instead of posting again', async () => {
        const row = await analyzedRequest('inline');
        github.postOutcomes = [{ land: true, respond: 'network-error' }];
        github.hiddenListingReads = 1;
        assert.equal(await publish(row), 'publication_uncertain');
        let stored = (await records.get(row.id))!;
        assert.equal(stored.state, 'publication_uncertain');
        assert.equal(stored.error_code, 'PUBLICATION_UNCERTAIN');
        assert.equal((await publications(row.id))[0].state, 'uncertain');

        assert.equal((await records.retry(OWNER, row.id)).state, 'analyzed');
        assert.equal(await publish((await records.get(row.id))!), 'published');

        assert.equal(github.posts().length, 1, 'reconciliation never posts a second copy');
        assert.equal(github.reviews.length, 1);
        stored = (await records.get(row.id))!;
        assert.equal(stored.state, 'published');
        assert.equal(stored.publication_url, github.reviews[0]!.html_url);
        const attempts = await publications(row.id);
        assert.equal(attempts.length, 1);
        assert.equal(attempts[0].state, 'published');
        assert.equal(attempts[0].github_id, String(github.reviews[0]!.id));
        assert.ok(attempts[0].inline_comment_ids, 'the inline receipts are read during reconciliation');
    });

    test('a 5xx whose write landed is found at once and published without a second write', async () => {
        const row = await analyzedRequest('summary');
        github.postOutcomes = [{ land: true, respond: 502 }];
        assert.equal(await publish(row), 'published');
        assert.equal(github.posts().length, 1);
        assert.equal((await records.get(row.id))!.publication_url, github.issueComments[0]!.html_url);
        assert.ok(github.calls.some(call => call.method === 'GET' && call.path.startsWith('/repos/acme/widgets/issues/7/comments?since=')));
    });

    test('a 5xx that never landed is posted again only after reconciliation proves it absent', async () => {
        const row = await analyzedRequest('inline');
        github.postOutcomes = [{ land: false, respond: 503 }];
        assert.equal(await publish(row), 'publication_uncertain');
        await records.retry(OWNER, row.id);
        assert.equal(await publish((await records.get(row.id))!), 'published');

        assert.equal(github.posts().length, 2);
        assert.equal(github.reviews.length, 1);
        const attempts = await publications(row.id);
        assert.deepEqual(attempts.map(attempt => [attempt.attempt, attempt.state, attempt.error_code]), [
            [1, 'failed', 'NOT_PUBLISHED'],
            [2, 'published', null],
        ]);
    });

    test('a 2xx with an unreadable body is ambiguous: reconciled, never recorded as refused', async () => {
        const row = await analyzedRequest('inline');
        github.postOutcomes = [{ land: true, respond: 'unreadable' }];
        assert.equal(await publish(row), 'published');
        assert.equal(github.posts().length, 1);
        const stored = (await records.get(row.id))!;
        assert.equal(stored.state, 'published');
        assert.equal(stored.error_code, null);
        assert.equal((await publications(row.id))[0].state, 'published');
    });
});

describe('a definite refusal', () => {
    const cases: Array<{ status: number; format: ContributorReviewFormat; code: string; message: RegExp }> = [
        { status: 403, format: 'inline', code: 'GITHUB_FORBIDDEN', message: /HTTP 403/ },
        { status: 429, format: 'summary', code: 'GITHUB_FORBIDDEN', message: /HTTP 429/ },
        { status: 422, format: 'inline', code: 'GITHUB_REJECTED', message: /pending review of your own/ },
        { status: 422, format: 'summary', code: 'GITHUB_REJECTED', message: /^GitHub rejected the publication \(HTTP 422\)/ },
        { status: 401, format: 'inline', code: 'CREDENTIAL_REVOKED', message: /Reconnect it/ },
    ];
    for (const { status, format, code, message } of cases) {
        test(`HTTP ${status} on ${format === 'inline' ? 'an inline' : 'a summary'} write ends failed with ${code} and keeps the analysis`, async () => {
            const row = await analyzedRequest(format);
            github.postOutcomes = [{ land: false, respond: status }];
            assert.equal(await publish(row), 'failed');

            assert.equal(github.posts().length, 1);
            assert.ok(!github.calls.some(call => call.method === 'GET' && /\/(reviews|comments)\?/.test(call.path)), 'a refusal is not reconciled');
            const stored = (await records.get(row.id))!;
            assert.equal(stored.state, 'failed');
            assert.equal(stored.error_code, code);
            assert.match(stored.error_message ?? '', message);
            assert.match(stored.error_message ?? '', /retry to publish it without running the model again/);
            assert.equal(stored.analysis_json, JSON.stringify(ANALYSIS));
            const [publication] = await publications(row.id);
            assert.equal(publication.state, 'failed');
            assert.equal(publication.error_code, code);
            assert.deepEqual(rejected, status === 401 ? [[OWNER, CREDENTIAL_REVISION]] : []);
            // An owner retry resumes at publication.
            assert.equal((await records.retry(OWNER, row.id)).state, 'analyzed');
        });
    }
});
