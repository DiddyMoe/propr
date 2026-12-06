/**
 * Contributor-review reconciliation: recognizing ProPR's own earlier
 * publication after an unobserved publish outcome, and never a copy of it.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';

const { matchNativeReview, matchSummaryComment, mapInlineCommentIds } = await import('../src/jobs/contributorReview/reconcile.js');
const { findingMarker, requestMarker } = await import('../src/jobs/contributorReview/payloads.js');
const { closeConnection } = await import('@propr/core');

after(async () => {
    await closeConnection();
});

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const OTHER_HEAD = '1111111111111111111111111111111111111111';
const PUBLISHER = 4242;
const MARKER = requestMarker('req-1', HEAD);
const BODY = `## ProPR review\n\nOverall.  \n\n${MARKER}`;

const review = (id: number, overrides: Record<string, unknown> = {}) => ({
    id, user: { id: PUBLISHER }, body: BODY, commit_id: HEAD, state: 'COMMENTED', html_url: `https://github.com/acme/widgets/pull/7#pullrequestreview-${id}`,
    ...overrides,
});
const comment = (id: number, overrides: Record<string, unknown> = {}) => ({
    id, user: { id: PUBLISHER }, body: BODY, html_url: `https://github.com/acme/widgets/pull/7#issuecomment-${id}`, ...overrides,
});
const expectedReview = { publisherId: String(PUBLISHER), commitId: HEAD, body: BODY };
const expectedComment = { publisherId: String(PUBLISHER), body: BODY };

describe('matching the published native review', () => {
    test('a copied marker never matches without the publisher, the exact body, and the commit', () => {
        const copies = [
            review(1, { user: { id: 7 } }),
            review(2, { user: null }),
            review(3, { body: `Quoting ProPR:\n\n${MARKER}` }),
            review(4, { body: BODY.replace('Overall.', 'Overall!') }),
            review(5, { commit_id: OTHER_HEAD }),
            review(6, { state: 'PENDING' }),
            review(7, { state: 'pending' }),
            review(8, { body: null }),
            review(9, { body: BODY.replace(MARKER, requestMarker('req-2', HEAD)) }),
        ];
        assert.equal(matchNativeReview(copies, expectedReview), null);
        assert.equal(matchNativeReview([...copies, review(20)], expectedReview)?.id, 20);
    });

    test('line endings and trailing whitespace do not count, and the earliest duplicate wins', () => {
        const crlf = `${BODY.replace(/\n/g, '\r\n').replace('Overall.  ', 'Overall.')}\r\n  \r\n`;
        assert.equal(matchNativeReview([review(31, { body: crlf, state: 'commented' })], expectedReview)?.id, 31);
        assert.equal(matchNativeReview([review(41), review(40), review(42)], expectedReview)?.id, 40);
        // Leading whitespace and inner changes still count.
        assert.equal(matchNativeReview([review(50, { body: ` ${BODY}` })], expectedReview), null);
    });
});

describe('matching the published summary comment', () => {
    test('needs the publisher and the exact body', () => {
        assert.equal(matchSummaryComment([
            comment(1, { user: { id: 7 } }),
            comment(2, { body: `> ${BODY}` }),
            comment(3, { body: undefined }),
            comment(4, { user: null }),
        ], expectedComment), null);
        assert.equal(matchSummaryComment([comment(6), comment(5, { body: `${BODY.replace(/\n/g, '\r\n')}\n` })], expectedComment)?.id, 5);
    });
});

describe('mapping inline comment ids', () => {
    test('maps each finding marker of this request and head to its lowest comment id; other requests, heads, and ids are ignored', () => {
        const comments = [
            { id: 101, body: `**F1: A**\n\n${findingMarker('req-1', HEAD, 'F1')}` },
            { id: 102, body: `**F2: B**\n\n${findingMarker('req-1', HEAD, 'F2')}` },
            { id: 99, body: `dup\n\n${findingMarker('req-1', HEAD, 'F2')}`, path: 'src/a.ts' },
            { id: 103, body: findingMarker('req-2', HEAD, 'F3'), path: 'src/a.ts' },
            { id: 104, body: findingMarker('req-1', OTHER_HEAD, 'F4'), path: 'src/a.ts' },
            { id: 105, body: findingMarker('req-1', HEAD, 'F0'), path: 'src/a.ts' },
            { id: 106, body: findingMarker('req-1', HEAD, 'S1'), path: 'src/a.ts' },
            { id: 107, body: 'no marker', path: 'src/a.ts' },
            { id: 108, body: findingMarker('req-10', HEAD, 'F5'), path: 'src/a.ts' },
        ];
        assert.deepEqual(mapInlineCommentIds(comments, 'req-1', HEAD), { F1: 101, F2: 99 });
        assert.deepEqual(mapInlineCommentIds([], 'req-1', HEAD), {});
    });
});
