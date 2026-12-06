import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '@propr/core';
import { type ContributorGitHub, GitHubRequestError, isRecord, repoPath } from './githubClient.js';
import { type ContributorRepositoryRow, ContributorReviewError, isEnabled, nowIso, toIso } from './types.js';

const REPOSITORIES = 'contributor_review_repositories';
const FULL_NAME = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const MAX_REJECTIONS = 10;

/** A command from the contributor that admission refused; shown in Settings instead of a public reply. */
export interface ContributorCommandRejection {
  commentId: string;
  commentUrl: string | null;
  pullNumber: number | null;
  code: string;
  message: string;
  at: string;
}

export interface ContributorRepositoryView {
  id: string;
  repositoryId: string;
  fullName: string;
  watchEnabled: boolean;
  watchActivatedAt: string | null;
  lastScanStartedAt: string | null;
  lastScanCompletedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  backoffUntil: string | null;
  recentRejections: ContributorCommandRejection[];
}

export interface PublicRepository {
  repositoryId: string;
  fullName: string;
}

function parseRejections(value: string | null): ContributorCommandRejection[] {
  return value ? JSON.parse(value) as ContributorCommandRejection[] : [];
}

export function projectRepository(row: ContributorRepositoryRow): ContributorRepositoryView {
  return {
    id: row.id,
    repositoryId: row.repository_id,
    fullName: row.full_name,
    watchEnabled: isEnabled(row.watch_enabled),
    watchActivatedAt: toIso(row.watch_activated_at),
    lastScanStartedAt: toIso(row.last_scan_started_at),
    lastScanCompletedAt: toIso(row.last_scan_completed_at),
    lastError: row.last_error,
    lastErrorAt: toIso(row.last_error_at),
    backoffUntil: toIso(row.backoff_until),
    recentRejections: parseRejections(row.recent_rejections),
  };
}

export function normalizeFullName(value: string): string {
  const trimmed = value.trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!FULL_NAME.test(trimmed)) {
    throw new ContributorReviewError('INVALID_REPOSITORY', `“${value.slice(0, 120)}” is not a GitHub repository; use owner/name.`, 400);
  }
  return trimmed;
}

/**
 * Reads a repository through the contributor credential and requires it to be
 * public. Lookups by ID survive renames and transfers; lookups by name may not.
 */
export async function readPublicRepository(github: ContributorGitHub, target: { repositoryId: string } | { fullName: string }): Promise<PublicRepository> {
  const path = 'repositoryId' in target ? `/repositories/${encodeURIComponent(target.repositoryId)}` : repoPath(target.fullName);
  const result = await github.get(path, { accept: [404] });
  const body = result.body;
  if (result.status === 404 || !isRecord(body)) {
    throw new ContributorReviewError('REPOSITORY_NOT_FOUND', 'The repository does not exist or is not visible to the contributor credential.', 404);
  }
  if (typeof body.id !== 'number' || typeof body.full_name !== 'string') {
    throw new GitHubRequestError(502, 'GET', path);
  }
  if (body.private !== false || (body.visibility !== undefined && body.visibility !== 'public')) {
    throw new ContributorReviewError('REPOSITORY_NOT_PUBLIC', `${body.full_name} is not public. Contributor reviews work only on public repositories.`, 403);
  }
  return { repositoryId: String(body.id), fullName: body.full_name };
}

/**
 * The owner's allowlist of upstream repositories and the comment-command watch
 * on each. Selecting a repository here does not add it to ProPR's App-managed
 * repositories.
 */
export class ContributorRepositoryStore {
  constructor(private readonly database: Knex = db) {}

  async list(ownerId: string): Promise<ContributorRepositoryRow[]> {
    return this.database<ContributorRepositoryRow>(REPOSITORIES).where({ owner_id: ownerId }).orderBy('full_name', 'asc');
  }

  async get(ownerId: string, id: string): Promise<ContributorRepositoryRow | null> {
    return (await this.database<ContributorRepositoryRow>(REPOSITORIES).where({ owner_id: ownerId, id }).first()) ?? null;
  }

  async findByRepositoryId(ownerId: string, repositoryId: string): Promise<ContributorRepositoryRow | null> {
    return (await this.database<ContributorRepositoryRow>(REPOSITORIES).where({ owner_id: ownerId, repository_id: repositoryId }).first()) ?? null;
  }

  async findByName(ownerId: string, fullName: string): Promise<ContributorRepositoryRow | null> {
    return (await this.database<ContributorRepositoryRow>(REPOSITORIES)
      .where({ owner_id: ownerId })
      .whereRaw('lower(full_name) = ?', [fullName.toLowerCase()])
      .first()) ?? null;
  }

  /** Adds a verified public repository; adding one that is already listed returns it. */
  async add(ownerId: string, repository: PublicRepository): Promise<ContributorRepositoryRow> {
    const now = nowIso();
    await this.database(REPOSITORIES)
      .insert({ id: randomUUID(), owner_id: ownerId, repository_id: repository.repositoryId, full_name: repository.fullName, created_at: now, updated_at: now })
      .onConflict(['owner_id', 'repository_id'])
      .merge({ full_name: repository.fullName, updated_at: now });
    const row = await this.findByRepositoryId(ownerId, repository.repositoryId);
    if (!row) throw new Error('Contributor repository was not stored');
    return row;
  }

  /** Removing a repository stops its watch; existing requests keep their own frozen target. */
  async remove(ownerId: string, id: string): Promise<boolean> {
    return (await this.database(REPOSITORIES).where({ owner_id: ownerId, id }).delete()) > 0;
  }

  /** Records a rename or transfer GitHub reported for the same repository ID. */
  async rename(ownerId: string, repositoryId: string, fullName: string): Promise<void> {
    await this.database(REPOSITORIES).where({ owner_id: ownerId, repository_id: repositoryId }).whereNot({ full_name: fullName })
      .update({ full_name: fullName, updated_at: nowIso() });
  }

  /**
   * Enabling a watch starts it now: only commands created after activation
   * count, so turning a watch on never replays old comments. Disabling keeps the
   * scan history for display.
   */
  async setWatch(ownerId: string, id: string, enabled: boolean): Promise<ContributorRepositoryRow | null> {
    const row = await this.get(ownerId, id);
    if (!row) return null;
    if (isEnabled(row.watch_enabled) === enabled) return row;
    const now = nowIso();
    const changes = enabled
      ? { watch_enabled: true, watch_activated_at: now, checkpoint: now, page_validators: null, last_error: null, last_error_at: null, backoff_until: null, consecutive_failures: 0, updated_at: now }
      : { watch_enabled: false, updated_at: now };
    await this.database(REPOSITORIES).where({ owner_id: ownerId, id }).update(changes);
    return this.get(ownerId, id);
  }

  /** Every enabled watch, across owners, for the daemon poller. */
  async listWatched(): Promise<ContributorRepositoryRow[]> {
    return this.database<ContributorRepositoryRow>(REPOSITORIES).where({ watch_enabled: true }).orderBy('id', 'asc');
  }

  async recordScanStarted(id: string, startedAt: string): Promise<void> {
    await this.database(REPOSITORIES).where({ id, watch_enabled: true }).update({ last_scan_started_at: startedAt, updated_at: nowIso() });
  }

  /**
   * Records a completed scan and its checkpoint. Guarded by the activation time
   * so a scan that raced a watch restart cannot move the new watch's
   * checkpoint. `notBefore` carries GitHub's X-Poll-Interval, if it sent one.
   */
  async recordScanCompleted(row: ContributorRepositoryRow, scan: { checkpoint: string; pageValidators: string | null; notBefore: string | null }): Promise<void> {
    const now = nowIso();
    await this.database(REPOSITORIES).where({ id: row.id, watch_enabled: true, watch_activated_at: row.watch_activated_at }).update({
      checkpoint: scan.checkpoint, page_validators: scan.pageValidators, last_scan_completed_at: now, last_error: null, last_error_at: null,
      backoff_until: scan.notBefore, consecutive_failures: 0, updated_at: now,
    });
  }

  /**
   * Keeps the checkpoint, records the error for Settings, and backs off. A
   * pause (reviews off, credential unusable) is not a failed scan: it ends any
   * failure streak, so backoff starts over once scanning resumes.
   */
  async recordScanFailed(row: ContributorRepositoryRow, message: string, backoffUntil: string | null, outcome: 'failed' | 'paused' = 'failed'): Promise<void> {
    const now = nowIso();
    await this.database(REPOSITORIES).where({ id: row.id }).update({
      last_error: message.slice(0, 1000), last_error_at: now, backoff_until: backoffUntil,
      consecutive_failures: outcome === 'paused' ? 0 : this.database.raw('consecutive_failures + 1'), updated_at: now,
    });
  }

  /** Keeps the newest refused commands, one entry per comment. */
  async recordRejection(id: string, rejection: ContributorCommandRejection): Promise<void> {
    await this.database.transaction(async trx => {
      const row = await trx<ContributorRepositoryRow>(REPOSITORIES).where({ id }).first('recent_rejections');
      if (!row) return;
      const rejections = [rejection, ...parseRejections(row.recent_rejections).filter(entry => entry.commentId !== rejection.commentId)].slice(0, MAX_REJECTIONS);
      await trx(REPOSITORIES).where({ id }).update({ recent_rejections: JSON.stringify(rejections), updated_at: nowIso() });
    });
  }
}
