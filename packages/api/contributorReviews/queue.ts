import { randomUUID } from 'node:crypto';
import type { JobsOptions } from 'bullmq';
import { type ContributorReviewJobData, getIssueQueue, logger } from '@propr/core';
import type { ContributorReviewRecords } from './records.js';
import type { ContributorRequestRow } from './types.js';

export const CONTRIBUTOR_REVIEW_JOB_NAME = 'processContributorReview';

/**
 * Retried only to finish storing state. The processor claims the request with a
 * conditional update, so a retried or duplicate delivery never runs the model or
 * publishes twice.
 */
const JOB_OPTIONS: Readonly<JobsOptions> = { attempts: 3, backoff: { type: 'exponential', delay: 5_000 } };

export type ContributorReviewEnqueue = (data: ContributorReviewJobData, jobId: string) => Promise<void>;

/** One job ID per request and retry, so BullMQ deduplicates repeated enqueues of the same attempt. */
export function contributorReviewJobId(row: Pick<ContributorRequestRow, 'id' | 'retry_count'>): string {
  const retries = row.retry_count;
  return retries > 0 ? `contributor-review-${row.id}-r${retries}` : `contributor-review-${row.id}`;
}

export const enqueueOnIssueQueue: ContributorReviewEnqueue = async (data, jobId) => {
  await (await getIssueQueue()).add(CONTRIBUTOR_REVIEW_JOB_NAME, data as never, { ...JOB_OPTIONS, jobId });
};

/**
 * Queues a stored request and records that it was queued. A queue failure is
 * logged and left for the recovery sweep, which re-enqueues requests whose
 * `enqueued_at` is still empty; the request itself is already durable.
 */
export async function enqueueStoredRequest(
  records: ContributorReviewRecords,
  row: Pick<ContributorRequestRow, 'id' | 'retry_count'>,
  enqueue: ContributorReviewEnqueue = enqueueOnIssueQueue,
): Promise<boolean> {
  const correlationId = randomUUID();
  try {
    await enqueue({ requestId: row.id, correlationId }, contributorReviewJobId(row));
    await records.markEnqueued(row.id);
    return true;
  } catch (error) {
    logger.warn({ err: error, requestId: row.id, correlationId }, 'Contributor review was stored but not queued; the recovery sweep will queue it');
    return false;
  }
}
