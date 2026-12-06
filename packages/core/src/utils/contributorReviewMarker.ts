/**
 * Provenance marker for contributor-review output. ProPR publishes contributor
 * reviews as the connected contributor, so the output looks like ordinary
 * allowed-user input: comment intake (webhook and polling) and the follow-up
 * comment history skip any comment that carries this marker. Fix, Ultrafix,
 * and score paths need ProPR's own review marker, which contributor output
 * never carries. The marker supports reconciliation only; it never authorizes work.
 */
export const CONTRIBUTOR_REVIEW_MARKER_PREFIX = '<!-- propr:contributor-review';

/** Whether a comment or review body carries contributor-review provenance. */
export function hasContributorReviewMarker(body: string | null | undefined): boolean {
    return typeof body === 'string' && body.includes(CONTRIBUTOR_REVIEW_MARKER_PREFIX);
}
