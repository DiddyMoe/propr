import { logger } from '@propr/core';

/**
 * The daemon's two contributor review producers: the `/propr review` comment
 * scan and the recovery sweep for requests that were stored but never queued,
 * or whose claim outlived its worker. Both run in the daemon, so all-in-one
 * deployments get them too, and an idle drain pauses them with the other
 * producers. The contributor review modules load lazily, keeping them out of
 * the daemon's static import graph.
 */

export const CONTRIBUTOR_REVIEW_RECOVERY_INTERVAL_MS = 60_000;
const POLL_INTERVAL_SETTING = 'CONTRIBUTOR_REVIEW_POLL_INTERVAL_SECONDS';
const DEFAULT_POLL_INTERVAL_SECONDS = 60;
const MIN_POLL_INTERVAL_SECONDS = 15;
/** A request left unqueued this long after its last write is queued by the sweep; the request path queues it itself first. */
const UNQUEUED_GRACE_MS = 2 * 60_000;
/** Above the 30-minute model timeout, so only a run whose worker stopped is ended. */
const ANALYSIS_CLAIM_LIMIT_MS = 45 * 60_000;
const PUBLICATION_CLAIM_LIMIT_MS = 15 * 60_000;

/** Runs `run` every `intervalMs`, never two at once. The stop clears the timer and waits for a run in progress. */
function scheduleSweep(name: string, intervalMs: number, run: () => Promise<void>): () => Promise<void> {
    let running: Promise<void> | null = null;
    const tick = (): void => {
        if (running) return;
        running = run()
            .catch((error: unknown) => { logger.warn({ err: error }, `${name} failed`); })
            .finally(() => { running = null; });
    };
    const interval = setInterval(tick, intervalMs);
    interval.unref?.();
    return async () => {
        clearInterval(interval);
        await running;
    };
}

/** The comment poll interval in milliseconds. An invalid or too-small value is reported and replaced. */
export function contributorReviewPollIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env[POLL_INTERVAL_SETTING]?.trim();
    if (!raw) return DEFAULT_POLL_INTERVAL_SECONDS * 1000;
    const seconds = Number(raw);
    if (!Number.isInteger(seconds) || seconds < MIN_POLL_INTERVAL_SECONDS) {
        logger.warn(
            { setting: POLL_INTERVAL_SETTING, value: raw, minimum: MIN_POLL_INTERVAL_SECONDS, defaultSeconds: DEFAULT_POLL_INTERVAL_SECONDS },
            `${POLL_INTERVAL_SETTING} must be a whole number of seconds, at least ${MIN_POLL_INTERVAL_SECONDS}; using the default`,
        );
        return DEFAULT_POLL_INTERVAL_SECONDS * 1000;
    }
    return seconds * 1000;
}

export function scheduleContributorReviewRecovery(intervalMs: number = CONTRIBUTOR_REVIEW_RECOVERY_INTERVAL_MS): () => Promise<void> {
    return scheduleSweep('Contributor review recovery sweep', intervalMs, async () => {
        const [{ ContributorReviewRecords }, { enqueueStoredRequest }] = await Promise.all([
            import('../../packages/api/contributorReviews/records.js'),
            import('../../packages/api/contributorReviews/queue.js'),
        ]);
        const records = new ContributorReviewRecords();
        const now = Date.now();
        const expired = await records.expireClaims(new Date(now - ANALYSIS_CLAIM_LIMIT_MS).toISOString(), new Date(now - PUBLICATION_CLAIM_LIMIT_MS).toISOString());
        let queued = 0;
        const pending = await records.listUnqueued(new Date(now - UNQUEUED_GRACE_MS).toISOString());
        for (const row of pending) {
            if (await enqueueStoredRequest(records, row)) queued += 1;
        }
        if (expired.interrupted || expired.uncertain || pending.length) {
            logger.info({ ...expired, queued, unqueued: pending.length }, 'Contributor review recovery sweep finished');
        }
    });
}

export function scheduleContributorReviewPolling(intervalMs: number = contributorReviewPollIntervalMs()): () => Promise<void> {
    return scheduleSweep('Contributor review comment scan', intervalMs, async () => {
        const [{ scanWatchedRepositories }, { ContributorReviewAdmission }, { ContributorReviewRecords }, { ContributorCredentialStore }, { ContributorRepositoryStore }] = await Promise.all([
            import('../../packages/api/contributorReviews/commandWatch.js'),
            import('../../packages/api/contributorReviews/admission.js'),
            import('../../packages/api/contributorReviews/records.js'),
            import('../../packages/api/contributorReviews/credentialStore.js'),
            import('../../packages/api/contributorReviews/repositories.js'),
        ]);
        const records = new ContributorReviewRecords();
        const credentials = new ContributorCredentialStore();
        await scanWatchedRepositories({
            repositories: new ContributorRepositoryStore(),
            records,
            credentials,
            admission: new ContributorReviewAdmission({ records, credentials }),
            pollIntervalMs: intervalMs,
        });
    });
}
