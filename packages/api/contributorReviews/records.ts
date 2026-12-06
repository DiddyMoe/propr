import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '@propr/core';
import {
  type ContributorPublicationRow,
  type ContributorRequestRow,
  ContributorReviewError,
  type ContributorReviewState,
  nowIso,
} from './types.js';

const REQUESTS = 'contributor_review_requests';
const PUBLICATIONS = 'contributor_review_publications';
/** Bound on stored error text. */
const MAX_ERROR_CHARS = 2000;

export type NewContributorRequest = Omit<ContributorRequestRow,
  'state' | 'error_code' | 'error_message' | 'claim_token' | 'claimed_at' | 'analysis_attempts' | 'retry_count'
  | 'analysis_json' | 'coverage_json' | 'publication_url' | 'enqueued_at' | 'started_at' | 'analyzed_at'
  | 'completed_at' | 'cancelled_at' | 'created_at' | 'updated_at'>;

export interface NewPublicationAttempt {
  format: ContributorPublicationRow['format'];
  publisherGitHubUserId: string;
  commitId: string;
  marker: string;
  payloadJson: string;
  payloadHash: string;
}

export interface PublicationOutcome {
  githubId: string;
  url: string;
  /** GitHub review-comment ID per finding ID, for native reviews. */
  inlineCommentIds?: Record<string, number>;
}

const CANCELLABLE: ContributorReviewState[] = ['queued', 'running', 'analyzed', 'interrupted', 'failed', 'publication_uncertain'];

function bounded(text: string): string {
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS)}…` : text;
}

/**
 * Durable contributor-review requests and publication attempts. Every state
 * change is a conditional update on the expected state (and, for claimed work,
 * the claim token), so a stale worker or a duplicate queue delivery cannot
 * advance a request it no longer owns.
 */
export class ContributorReviewRecords {
  constructor(private readonly database: Knex = db) {}

  async findBySourceKey(ownerId: string, sourceKey: string): Promise<ContributorRequestRow | null> {
    return (await this.database<ContributorRequestRow>(REQUESTS).where({ owner_id: ownerId, source_key: sourceKey }).first()) ?? null;
  }

  async get(id: string): Promise<ContributorRequestRow | null> {
    return (await this.database<ContributorRequestRow>(REQUESTS).where({ id }).first()) ?? null;
  }

  /** Owner-scoped read; another owner's request is indistinguishable from a missing one. */
  async getForOwner(ownerId: string, id: string): Promise<ContributorRequestRow | null> {
    return (await this.database<ContributorRequestRow>(REQUESTS).where({ id, owner_id: ownerId }).first()) ?? null;
  }

  async listForOwner(ownerId: string, options: { limit: number; states?: ContributorReviewState[] }): Promise<ContributorRequestRow[]> {
    const query = this.database<ContributorRequestRow>(REQUESTS).where({ owner_id: ownerId });
    if (options.states?.length) query.whereIn('state', options.states);
    return query.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(options.limit);
  }

  /**
   * Inserts a queued request unless the owner already has one for this source
   * key. Returns the stored row and whether this call created it.
   */
  async insert(request: NewContributorRequest): Promise<{ row: ContributorRequestRow; created: boolean }> {
    const now = nowIso();
    await this.database(REQUESTS)
      .insert({ ...request, state: 'queued', created_at: now, updated_at: now })
      .onConflict(['owner_id', 'source_key'])
      .ignore();
    const row = await this.findBySourceKey(request.owner_id, request.source_key);
    if (!row) throw new Error('Contributor review request was not stored');
    return { row, created: row.id === request.id };
  }

  async markEnqueued(id: string): Promise<void> {
    await this.database(REQUESTS).where({ id }).whereNull('enqueued_at').update({ enqueued_at: nowIso(), updated_at: nowIso() });
  }

  /** Queued requests whose queue insertion never completed. */
  async listUnqueued(createdBefore: string): Promise<ContributorRequestRow[]> {
    return this.database<ContributorRequestRow>(REQUESTS)
      .whereIn('state', ['queued', 'analyzed'])
      .whereNull('enqueued_at')
      .where('updated_at', '<', createdBefore)
      .orderBy('created_at', 'asc')
      .limit(50);
  }

  /** Claims a queued request for analysis. Only the holder of the returned token may run the model. */
  async claimAnalysis(id: string): Promise<string | null> {
    const token = randomUUID();
    const now = nowIso();
    const changed = await this.database(REQUESTS).where({ id, state: 'queued' }).update({
      state: 'running', claim_token: token, claimed_at: now, started_at: now, updated_at: now,
      analysis_attempts: this.database.raw('analysis_attempts + 1'),
    });
    return changed === 1 ? token : null;
  }

  /** Stores the analysis; a preview completes here, a publish request waits for the publisher. */
  async completeAnalysis(id: string, claimToken: string, analysisJson: string, coverageJson: string): Promise<ContributorReviewState | null> {
    const request = await this.get(id);
    if (!request) return null;
    const next: ContributorReviewState = request.publish ? 'analyzed' : 'preview_complete';
    const now = nowIso();
    const changed = await this.database(REQUESTS).where({ id, state: 'running', claim_token: claimToken }).update({
      state: next, analysis_json: analysisJson, coverage_json: coverageJson, analyzed_at: now, claim_token: null,
      error_code: null, error_message: null, updated_at: now, ...(next === 'preview_complete' ? { completed_at: now } : {}),
    });
    return changed === 1 ? next : null;
  }

  /** Ends a claimed analysis or publication as failed; stored analysis is kept. */
  async endClaimed(id: string, claimToken: string, error: { code: string; message: string }): Promise<boolean> {
    const now = nowIso();
    const changed = await this.database(REQUESTS).where({ id, claim_token: claimToken }).whereIn('state', ['running', 'publishing']).update({
      state: 'failed', error_code: error.code, error_message: bounded(error.message), claim_token: null, completed_at: now, updated_at: now,
    });
    return changed === 1;
  }

  /** Ends an unclaimed request that failed a recheck before work started. */
  async endUnclaimed(id: string, from: ContributorReviewState, state: 'failed' | 'stale', error: { code: string; message: string }): Promise<boolean> {
    const now = nowIso();
    const changed = await this.database(REQUESTS).where({ id, state: from }).update({
      state, error_code: error.code, error_message: bounded(error.message), completed_at: now, updated_at: now,
    });
    return changed === 1;
  }

  /**
   * Moves expired claims out of their working states: an analysis becomes
   * `interrupted` (an explicit retry may spend again), and a publication becomes
   * `publication_uncertain` (reconciled, never blindly re-posted).
   */
  async expireClaims(analysisBefore: string, publicationBefore: string): Promise<{ interrupted: number; uncertain: number }> {
    const now = nowIso();
    const interrupted = await this.database(REQUESTS).where({ state: 'running' }).where('claimed_at', '<', analysisBefore).update({
      state: 'interrupted', claim_token: null, error_code: 'ANALYSIS_INTERRUPTED',
      error_message: 'The review stopped before it finished, for example because a worker restarted. Retry to run it again.', updated_at: now,
    });
    const stuck = await this.database<ContributorRequestRow>(REQUESTS).where({ state: 'publishing' }).where('claimed_at', '<', publicationBefore).select('id', 'claim_token');
    let uncertain = 0;
    for (const row of stuck) {
      if (row.claim_token && await this.markPublicationUncertain(row.id, row.claim_token, null, 'The publication outcome is unknown because the worker stopped.')) uncertain += 1;
    }
    return { interrupted, uncertain };
  }

  async latestPublication(requestId: string): Promise<ContributorPublicationRow | null> {
    return (await this.database<ContributorPublicationRow>(PUBLICATIONS).where({ request_id: requestId }).orderBy('attempt', 'desc').first()) ?? null;
  }

  /**
   * Atomically moves `analyzed` to `publishing`. Cancellation updates the same
   * row conditionally, so exactly one of them wins. The holder of the returned
   * token reconciles earlier attempts and records the next one.
   */
  async claimPublication(requestId: string): Promise<string | null> {
    const claimToken = randomUUID();
    const now = nowIso();
    const changed = await this.database(REQUESTS).where({ id: requestId, state: 'analyzed' }).update({
      state: 'publishing', claim_token: claimToken, claimed_at: now, updated_at: now, error_code: null, error_message: null,
    });
    return changed === 1 ? claimToken : null;
  }

  /** Persists the exact payload of the next attempt before anything is sent. */
  async recordAttempt(requestId: string, claimToken: string, attempt: NewPublicationAttempt): Promise<ContributorPublicationRow | null> {
    return this.database.transaction(async trx => {
      const owned = await trx(REQUESTS).where({ id: requestId, state: 'publishing', claim_token: claimToken }).first('id');
      if (!owned) return null;
      const now = nowIso();
      const previous = await trx(PUBLICATIONS).where({ request_id: requestId }).max<{ attempt: number | null }>('attempt as attempt').first();
      const publication: ContributorPublicationRow = {
        id: randomUUID(), request_id: requestId, attempt: Number(previous?.attempt ?? 0) + 1, format: attempt.format,
        publisher_github_user_id: attempt.publisherGitHubUserId, commit_id: attempt.commitId, marker: attempt.marker,
        payload_json: attempt.payloadJson, payload_hash: attempt.payloadHash, state: 'pending', github_id: null,
        github_url: null, inline_comment_ids: null, error_code: null, error_message: null, created_at: now, updated_at: now,
      };
      await trx(PUBLICATIONS).insert(publication);
      return publication;
    });
  }

  /** Records a publication GitHub confirmed, directly or through reconciliation. */
  async completePublication(requestId: string, claimToken: string, publicationId: string, outcome: PublicationOutcome): Promise<boolean> {
    return this.database.transaction(async trx => {
      const now = nowIso();
      const changed = await trx(REQUESTS).where({ id: requestId, state: 'publishing', claim_token: claimToken }).update({
        state: 'published', publication_url: outcome.url, claim_token: null, completed_at: now, updated_at: now, error_code: null, error_message: null,
      });
      if (changed !== 1) return false;
      await trx(PUBLICATIONS).where({ id: publicationId }).update({
        state: 'published', github_id: outcome.githubId, github_url: outcome.url,
        inline_comment_ids: outcome.inlineCommentIds && Object.keys(outcome.inlineCommentIds).length > 0 ? JSON.stringify(outcome.inlineCommentIds) : null,
        updated_at: now,
      });
      return true;
    });
  }

  /** GitHub definitively refused the write; the analysis stays for a publication-only retry. */
  async failPublication(requestId: string, claimToken: string, publicationId: string | null, error: { code: string; message: string }): Promise<boolean> {
    return this.database.transaction(async trx => {
      const now = nowIso();
      const changed = await trx(REQUESTS).where({ id: requestId, state: 'publishing', claim_token: claimToken }).update({
        state: 'failed', error_code: error.code, error_message: bounded(error.message), claim_token: null, completed_at: now, updated_at: now,
      });
      if (changed !== 1) return false;
      if (publicationId) {
        await trx(PUBLICATIONS).where({ id: publicationId }).update({ state: 'failed', error_code: error.code, error_message: bounded(error.message), updated_at: now });
      }
      return true;
    });
  }

  /** The write may have reached GitHub; keep the claim token so only reconciliation resolves it. */
  async markPublicationUncertain(requestId: string, claimToken: string, publicationId: string | null, message: string): Promise<boolean> {
    return this.database.transaction(async trx => {
      const now = nowIso();
      const changed = await trx(REQUESTS).where({ id: requestId, state: 'publishing', claim_token: claimToken }).update({
        state: 'publication_uncertain', error_code: 'PUBLICATION_UNCERTAIN', error_message: bounded(message), updated_at: now,
      });
      if (changed !== 1) return false;
      const target = publicationId
        ? trx(PUBLICATIONS).where({ id: publicationId })
        : trx(PUBLICATIONS).where({ request_id: requestId, state: 'pending' });
      await target.update({ state: 'uncertain', error_code: 'PUBLICATION_UNCERTAIN', updated_at: now });
      return true;
    });
  }

  /** A pending or uncertain attempt that reconciliation proved never reached GitHub. */
  async markAttemptAbsent(publicationId: string): Promise<void> {
    await this.database(PUBLICATIONS).where({ id: publicationId }).whereIn('state', ['pending', 'uncertain'])
      .update({ state: 'failed', error_code: 'NOT_PUBLISHED', error_message: 'Reconciliation found no matching review or comment.', updated_at: nowIso() });
  }

  /** Owner cancellation. Refused once publication has started. */
  async cancel(ownerId: string, id: string): Promise<ContributorRequestRow> {
    const row = await this.getForOwner(ownerId, id);
    if (!row) throw reviewNotFound();
    const now = nowIso();
    const changed = await this.database(REQUESTS).where({ id, owner_id: ownerId }).whereIn('state', CANCELLABLE).update({
      state: 'cancelled', claim_token: null, cancelled_at: now, completed_at: now, updated_at: now,
    });
    if (changed !== 1) {
      const current = await this.getForOwner(ownerId, id);
      if (current?.state === 'publishing') throw new ContributorReviewError('PUBLICATION_IN_PROGRESS', 'Publication has already started and cannot be cancelled.', 409);
      if (current?.state === 'cancelled') return current;
      throw new ContributorReviewError('ALREADY_FINISHED', `The review is already ${current?.state ?? 'finished'}.`, 409);
    }
    return (await this.getForOwner(ownerId, id)) ?? row;
  }

  /**
   * Owner retry. An interrupted or never-analyzed failure analyzes again; a
   * request with stored analysis only publishes again and never reruns the
   * model, and the publisher reconciles any pending or uncertain attempt before
   * it sends another. Stale and cancelled requests need a new request.
   */
  async retry(ownerId: string, id: string): Promise<ContributorRequestRow> {
    const row = await this.getForOwner(ownerId, id);
    if (!row) throw reviewNotFound();
    const hasAnalysis = row.analysis_json !== null;
    const retryable = row.state === 'interrupted' || row.state === 'publication_uncertain' || row.state === 'failed';
    if (!retryable) {
      throw new ContributorReviewError('NOT_RETRYABLE', row.state === 'stale' || row.state === 'cancelled'
        ? `A ${row.state} review cannot be retried; request a new review.`
        : `A ${row.state} review cannot be retried.`, 409);
    }
    const next: ContributorReviewState = hasAnalysis && row.publish ? 'analyzed' : hasAnalysis ? 'preview_complete' : 'queued';
    if (next === 'preview_complete') throw new ContributorReviewError('NOT_RETRYABLE', 'The preview already finished.', 409);
    const changed = await this.database(REQUESTS).where({ id, owner_id: ownerId, state: row.state }).update({
      state: next, error_code: null, error_message: null, enqueued_at: null, completed_at: null, updated_at: nowIso(),
      claim_token: null, retry_count: this.database.raw('retry_count + 1'),
    });
    if (changed !== 1) throw new ContributorReviewError('STATE_CHANGED', 'The review changed state; read it again before retrying.', 409);
    return (await this.getForOwner(ownerId, id)) ?? row;
  }
}

export function reviewNotFound(): ContributorReviewError {
  return new ContributorReviewError('REVIEW_NOT_FOUND', 'No contributor review with that ID exists for your account.', 404);
}
