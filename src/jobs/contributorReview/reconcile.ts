/**
 * Pure matchers that find an already-published contributor review after a
 * publish attempt whose outcome ProPR did not observe. A match needs the
 * publishing account, the exact request marker, and the exact expected body:
 * anyone can copy a marker into their own comment, so the marker alone
 * never identifies ProPR's publication.
 */

import { escapeRegExp } from '../reviewMarkdownRecords.js';
import { findingMarker } from './payloads.js';

export interface ListedReview {
    id: number;
    user: { id: number } | null;
    body: string | null;
    commit_id: string | null;
    state: string;
    html_url: string;
}

export interface ListedIssueComment {
    id: number;
    user: { id: number } | null;
    body?: string;
    html_url: string;
}

export interface ListedReviewComment {
    id: number;
    body: string;
}

/** Compare bodies as GitHub may return them: CRLF line endings and trailing whitespace do not count. */
function normalizeBody(body: string): string {
    return body.replace(/\r\n?/g, '\n').split('\n').map(line => line.trimEnd()).join('\n').trimEnd();
}

/** The lowest-id candidate, so a duplicate publication always resolves to the same one. */
function earliest<T extends { id: number }>(candidates: T[]): T | null {
    return candidates.reduce<T | null>((first, candidate) => (first === null || candidate.id < first.id ? candidate : first), null);
}

/**
 * The submitted review ProPR published for this request, or null. It must be
 * by `publisherId`, review `commitId`, be submitted (not `PENDING`), and have
 * the expected body, which ends with the request marker.
 */
export function matchNativeReview(
    reviews: readonly ListedReview[],
    expected: { publisherId: string; commitId: string; body: string },
): ListedReview | null {
    const expectedBody = normalizeBody(expected.body);
    return earliest(reviews.filter(review =>
        review.user !== null && String(review.user.id) === expected.publisherId
        && review.body !== null
        && review.commit_id === expected.commitId
        && review.state.toUpperCase() !== 'PENDING'
        && normalizeBody(review.body) === expectedBody,
    ));
}

/** The conversation comment ProPR published for this request, or null; the same rules without commit or state. */
export function matchSummaryComment(
    comments: readonly ListedIssueComment[],
    expected: { publisherId: string; body: string },
): ListedIssueComment | null {
    const expectedBody = normalizeBody(expected.body);
    return earliest(comments.filter(comment =>
        comment.user !== null && String(comment.user.id) === expected.publisherId
        && typeof comment.body === 'string'
        && normalizeBody(comment.body) === expectedBody,
    ));
}

/**
 * Map finding ids to the inline review comments that carry their finding
 * marker for this request and head commit. Call it with the comments of the
 * review `matchNativeReview` returned; a finding marked twice maps to its
 * lowest comment id.
 */
export function mapInlineCommentIds(
    reviewComments: readonly ListedReviewComment[],
    requestId: string,
    headSha: string,
): Record<string, number> {
    const [before, after] = findingMarker(requestId, headSha, '\0').split('\0');
    const markerRe = new RegExp(`${escapeRegExp(before)}(F[1-9]\\d*)${escapeRegExp(after)}`);
    const ids: Record<string, number> = {};
    for (const comment of reviewComments) {
        const findingId = markerRe.exec(comment.body)?.[1];
        if (findingId === undefined) continue;
        const known = ids[findingId];
        if (known === undefined || comment.id < known) ids[findingId] = comment.id;
    }
    return ids;
}
