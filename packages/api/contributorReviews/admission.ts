import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '@propr/core';
import { isBootstrapAdmin, resolveDurableInstanceAuthorization } from '../authorization.js';
import { isDemoMode } from '../demoMode.js';
import { type ContributorCredential, ContributorCredentialStore } from './credentialStore.js';
import { ContributorGitHub, GitHubRequestError, isRecord, repoPath } from './githubClient.js';
import { type ContributorReviewEnqueue, enqueueOnIssueQueue, enqueueStoredRequest } from './queue.js';
import { ContributorReviewRecords, type NewContributorRequest } from './records.js';
import { ContributorRepositoryStore, normalizeFullName, readPublicRepository } from './repositories.js';
import { enabledReviewers, type ReviewerResolver, type ReviewerRoute } from './reviewers.js';
import {
  CONTRIBUTOR_REVIEW_FORMATS,
  type ContributorRepositoryRow,
  type ContributorRequestRow,
  type ContributorReviewFormat,
  ContributorReviewError,
  isEnabled,
  toIso,
} from './types.js';

export type ContributorReviewSource =
  | { kind: 'mcp'; idempotencyKey: string; operationId?: string }
  | { kind: 'comment'; repositoryId: string; commentId: string; nodeId: string; url: string | null; createdAt: string };

export interface ContributorReviewInput {
  /** The verified requester: the MCP principal's or the comment author's GitHub user ID. */
  ownerId: string;
  /** The requester's verified login, used only for the bootstrap-administrator check. */
  ownerLogin: string | null;
  /** The repository by name (MCP) or by canonical ID (a watched repository's comment). */
  target: { repository: string } | { repositoryId: string };
  pullNumber: number;
  /** Required for MCP (validated there); a comment's implicit head is the head at acceptance. */
  expectedHead: string | null;
  model: string | null;
  format: ContributorReviewFormat | null;
  instruction: string | null;
  publish: boolean;
  source: ContributorReviewSource;
}

export interface AdmissionResult {
  request: ContributorRequestRow;
  /** False when the source key already had a request (idempotent replay or a re-scanned comment). */
  created: boolean;
}

interface PullTarget {
  pullId: string;
  authorId: string;
  open: boolean;
  headSha: string;
  baseSha: string;
  baseRef: string;
  baseRepositoryId: string;
  headRepository: string | null;
}

/** The checked target the worker may act on, bound to the request's credential. */
export interface VerifiedTarget {
  credential: ContributorCredential;
  github: ContributorGitHub;
  repository: string;
  route: ReviewerRoute | null;
}

export interface AdmissionDependencies {
  database?: Knex;
  records?: ContributorReviewRecords;
  credentials?: ContributorCredentialStore;
  repositories?: ContributorRepositoryStore;
  reviewers?: ReviewerResolver;
  fetchImpl?: typeof fetch;
  enqueue?: ContributorReviewEnqueue;
}

/**
 * Whether the operator lets this user spend the instance's provider accounts.
 * Contributor reviews are limited to instance administrators (bootstrap or
 * stored); demo viewers never qualify.
 */
export async function ownerMayReview(ownerId: string, login: string | null, database: Knex = db): Promise<boolean> {
  if (isDemoMode()) return false;
  if (login && isBootstrapAdmin(login)) return true;
  const authorization = await resolveDurableInstanceAuthorization(ownerId, database);
  return authorization.permissions.includes('instance.manage_settings');
}

/** Stable hash of an MCP request's arguments as given, before defaults resolve. */
function hashContributorInput(input: Pick<ContributorReviewInput, 'target' | 'pullNumber' | 'expectedHead' | 'model' | 'format' | 'instruction' | 'publish'>): string {
  const normalized = {
    repository: 'repository' in input.target ? input.target.repository.trim().toLowerCase() : `id:${input.target.repositoryId}`,
    pullRequest: input.pullNumber,
    expectedHead: input.expectedHead?.trim().toLowerCase() ?? null,
    model: input.model?.trim() || null,
    format: input.format ?? null,
    instruction: input.instruction?.trim() || null,
    publish: input.publish,
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/** The deduplication key of an accepted command comment: one request per comment. */
export function commentSourceKey(repositoryId: string, commentId: string): string {
  return `comment:${repositoryId}:${commentId}`;
}

function sourceKeyFor(source: ContributorReviewSource): string {
  return source.kind === 'comment' ? commentSourceKey(source.repositoryId, source.commentId) : `mcp:${source.idempotencyKey}`;
}

function parsePull(body: unknown): PullTarget | null {
  if (!isRecord(body) || !isRecord(body.user) || !isRecord(body.head) || !isRecord(body.base) || !isRecord(body.base.repo)) return null;
  const { user, head, base } = body;
  const baseRepo = body.base.repo;
  if (typeof body.id !== 'number' || typeof user.id !== 'number' || typeof head.sha !== 'string' || typeof base.sha !== 'string'
    || typeof base.ref !== 'string' || typeof baseRepo.id !== 'number' || typeof body.state !== 'string') return null;
  const headRepo = isRecord(head.repo) && typeof head.repo.full_name === 'string' ? head.repo.full_name : null;
  return {
    pullId: String(body.id),
    authorId: String(user.id),
    open: body.state === 'open',
    headSha: head.sha.toLowerCase(),
    baseSha: base.sha.toLowerCase(),
    baseRef: base.ref,
    baseRepositoryId: String(baseRepo.id),
    headRepository: headRepo,
  };
}

async function readPull(github: ContributorGitHub, fullName: string, pullNumber: number): Promise<PullTarget> {
  const path = `${repoPath(fullName)}/pulls/${pullNumber}`;
  const result = await github.get(path, { accept: [404] });
  if (result.status === 404) {
    throw new ContributorReviewError('NOT_A_PULL_REQUEST', `${fullName}#${pullNumber} is not a pull request.`, 404);
  }
  const pull = parsePull(result.body);
  if (!pull) throw new GitHubRequestError(502, 'GET', path);
  return pull;
}

/**
 * Translates a GitHub failure. A 401 marks the credential revoked (fenced by
 * revision); other failures are temporary and never fall back to another token.
 */
export async function githubFailure(error: unknown, credentials: ContributorCredentialStore, credential: ContributorCredential, ownerId: string): Promise<never> {
  if (!(error instanceof GitHubRequestError)) throw error;
  if (error.status === 401) {
    await credentials.markRejected(ownerId, credential.revision);
    throw new ContributorReviewError('CREDENTIAL_UNAVAILABLE', 'GitHub rejected the contributor credential. Reconnect it in Settings → Contributor reviews.', 409, { cause: error });
  }
  throw new ContributorReviewError('GITHUB_UNAVAILABLE', 'GitHub could not be reached through the contributor credential. Try again shortly.', 503, { cause: error });
}

/**
 * The single admission path for MCP requests and comment commands. It checks
 * authorization, the credential, the allowlisted public target, PR authorship,
 * the expected head, and the reviewer, then freezes them into a durable request
 * before anything is queued.
 */
export class ContributorReviewAdmission {
  private readonly database: Knex;
  private readonly records: ContributorReviewRecords;
  private readonly credentials: ContributorCredentialStore;
  private readonly repositories: ContributorRepositoryStore;
  private readonly reviewers: ReviewerResolver;
  private readonly fetchImpl: typeof fetch;
  private readonly enqueue: ContributorReviewEnqueue;

  constructor(dependencies: AdmissionDependencies = {}) {
    this.database = dependencies.database ?? db;
    this.records = dependencies.records ?? new ContributorReviewRecords(this.database);
    this.credentials = dependencies.credentials ?? new ContributorCredentialStore(this.database);
    this.repositories = dependencies.repositories ?? new ContributorRepositoryStore(this.database);
    this.reviewers = dependencies.reviewers ?? enabledReviewers;
    this.fetchImpl = dependencies.fetchImpl ?? fetch;
    this.enqueue = dependencies.enqueue ?? enqueueOnIssueQueue;
  }

  // eslint-disable-next-line complexity -- one ordered admission checklist; splitting it would hide the order the handoff requires
  async admit(input: ContributorReviewInput): Promise<AdmissionResult> {
    const sourceKey = sourceKeyFor(input.source);
    const inputHash = input.source.kind === 'mcp' ? hashContributorInput(input) : null;
    const existing = await this.records.findBySourceKey(input.ownerId, sourceKey);
    if (existing) return replay(existing, inputHash);

    const account = await this.credentials.getAccount(input.ownerId);
    if (!account || !isEnabled(account.enabled)) {
      throw new ContributorReviewError('FEATURE_DISABLED', 'Contributor reviews are off for your account. Turn them on in Settings → Contributor reviews.', 403);
    }
    if (!await ownerMayReview(input.ownerId, input.ownerLogin ?? account.credential_login, this.database)) {
      throw new ContributorReviewError('NOT_AUTHORIZED', 'Only instance administrators may request contributor reviews.', 403);
    }
    const { expectedHead } = input;
    const instruction = input.instruction?.trim() || null;
    const format = input.format ?? CONTRIBUTOR_REVIEW_FORMATS.find(value => value === account.default_format) ?? 'inline';
    const requestedModel = input.model?.trim() || account.default_model;
    if (!requestedModel) {
      throw new ContributorReviewError('MODEL_REQUIRED', 'Name a model, or choose a default reviewer in Settings → Contributor reviews.', 400);
    }
    const route = await this.reviewers.resolve(requestedModel);

    const credential = await this.credentials.load(input.ownerId);
    const github = new ContributorGitHub(credential.token, this.fetchImpl);
    let allowed: ContributorRepositoryRow;
    let pull: PullTarget;
    try {
      allowed = await this.allowedRepository(github, input.ownerId, input.target);
      pull = await readPull(github, allowed.full_name, input.pullNumber);
    } catch (error) {
      return githubFailure(error, this.credentials, credential, input.ownerId);
    }
    if (pull.baseRepositoryId !== allowed.repository_id) {
      throw new ContributorReviewError('NOT_A_PULL_REQUEST', `${allowed.full_name}#${input.pullNumber} is not a pull request into ${allowed.full_name}.`, 404);
    }
    if (!pull.open) {
      throw new ContributorReviewError('PR_NOT_OPEN', `${allowed.full_name}#${input.pullNumber} is not open.`, 409);
    }
    if (pull.authorId !== input.ownerId) {
      throw new ContributorReviewError('NOT_PR_AUTHOR', `${allowed.full_name}#${input.pullNumber} was opened by another account. Contributor reviews cover only pull requests you opened.`, 403);
    }
    if (expectedHead && pull.headSha !== expectedHead) {
      throw new ContributorReviewError('HEAD_MISMATCH', `The pull request head is ${pull.headSha}, not ${expectedHead}. Push first, then request the review with the current head.`, 409);
    }

    const request: NewContributorRequest = {
      id: randomUUID(),
      owner_id: input.ownerId,
      source: input.source.kind,
      source_key: sourceKey,
      input_hash: inputHash,
      mcp_operation_id: input.source.kind === 'mcp' ? input.source.operationId ?? null : null,
      source_comment_id: input.source.kind === 'comment' ? input.source.commentId : null,
      source_comment_node_id: input.source.kind === 'comment' ? input.source.nodeId : null,
      source_comment_url: input.source.kind === 'comment' ? input.source.url : null,
      source_comment_created_at: input.source.kind === 'comment' ? toIso(input.source.createdAt) : null,
      credential_github_user_id: credential.githubUserId,
      credential_revision: credential.revision,
      repository_id: allowed.repository_id,
      repository: allowed.full_name,
      pull_number: input.pullNumber,
      pull_id: pull.pullId,
      pr_author_id: pull.authorId,
      head_sha: pull.headSha,
      base_sha: pull.baseSha,
      base_ref: pull.baseRef,
      head_repository: pull.headRepository,
      agent_alias: route.agentAlias,
      model: route.model,
      model_requested: input.model?.trim() || null,
      format,
      instruction,
      publish: input.publish,
    };
    const stored = await this.records.insert(request);
    if (!stored.created) return replay(stored.row, inputHash);
    await enqueueStoredRequest(this.records, stored.row, this.enqueue);
    return { request: (await this.records.get(stored.row.id)) ?? stored.row, created: true };
  }

  /**
   * Rechecks a frozen request before the model runs and before publication:
   * operator enablement and authorization, the same verified credential, the
   * allowlist, public visibility, open state, authorship, head, and base.
   * A moved target throws a `stale` error; nothing falls back to another token.
   */
  async recheck(row: ContributorRequestRow, options: { verifyReviewer: boolean }): Promise<VerifiedTarget> {
    const account = await this.credentials.getAccount(row.owner_id);
    if (!account || !isEnabled(account.enabled)) {
      throw new ContributorReviewError('FEATURE_DISABLED', 'Contributor reviews were turned off before this review finished.', 403);
    }
    if (!await ownerMayReview(row.owner_id, account.credential_login, this.database)) {
      throw new ContributorReviewError('NOT_AUTHORIZED', 'The requester is no longer allowed to run contributor reviews.', 403);
    }
    const credential = await this.credentials.load(row.owner_id, row.credential_github_user_id);
    const github = new ContributorGitHub(credential.token, this.fetchImpl);
    if (!await this.repositories.findByRepositoryId(row.owner_id, row.repository_id)) {
      throw new ContributorReviewError('REPOSITORY_NOT_ALLOWED', `${row.repository} was removed from your contributor repositories.`, 403);
    }
    let repository: string;
    let pull: PullTarget;
    try {
      repository = (await readPublicRepository(github, { repositoryId: row.repository_id })).fullName;
      pull = await readPull(github, repository, row.pull_number);
    } catch (error) {
      return githubFailure(error, this.credentials, credential, row.owner_id);
    }
    await this.repositories.rename(row.owner_id, row.repository_id, repository);
    if (pull.pullId !== row.pull_id || pull.baseRepositoryId !== row.repository_id || pull.authorId !== row.owner_id) {
      throw new ContributorReviewError('TARGET_CHANGED', `${repository}#${row.pull_number} is no longer the pull request this review was accepted for.`, 409);
    }
    if (!pull.open) {
      throw new ContributorReviewError('PR_CLOSED', `${repository}#${row.pull_number} was closed before the review was published.`, 409, { stale: true });
    }
    if (pull.headSha !== row.head_sha) {
      throw new ContributorReviewError('HEAD_MOVED', `The pull request moved from ${row.head_sha.slice(0, 12)} to ${pull.headSha.slice(0, 12)}. Request a new review for the new head.`, 409, { stale: true });
    }
    if (pull.baseRef !== row.base_ref) {
      throw new ContributorReviewError('BASE_CHANGED', `The pull request now targets ${pull.baseRef} instead of ${row.base_ref}. Request a new review.`, 409, { stale: true });
    }
    const route = options.verifyReviewer ? await this.reviewers.verify(row.agent_alias, row.model) : null;
    return { credential, github, repository, route };
  }

  /** The owner's allowlisted repository, read through the credential and required to be public. */
  private async allowedRepository(github: ContributorGitHub, ownerId: string, target: ContributorReviewInput['target']): Promise<ContributorRepositoryRow> {
    let row: ContributorRepositoryRow | null;
    if ('repositoryId' in target) {
      row = await this.repositories.findByRepositoryId(ownerId, target.repositoryId);
    } else {
      const fullName = normalizeFullName(target.repository);
      row = await this.repositories.findByName(ownerId, fullName);
      if (!row) {
        // A repository renamed or transferred upstream keeps its ID, but the stored name changes only when ProPR next reads it.
        // Match a new name through its ID; a failed lookup leaves the refusal below unchanged.
        const named = await readPublicRepository(github, { fullName }).catch((error: unknown) => {
          if (error instanceof ContributorReviewError || error instanceof GitHubRequestError) return null;
          throw error;
        });
        if (named) row = await this.repositories.findByRepositoryId(ownerId, named.repositoryId);
      }
    }
    if (!row) {
      const name = 'repository' in target ? target.repository.slice(0, 120) : 'This repository';
      throw new ContributorReviewError('REPOSITORY_NOT_ALLOWED', `${name} is not in your contributor repositories. Add it in Settings → Contributor reviews.`, 403);
    }
    const current = await readPublicRepository(github, { repositoryId: row.repository_id });
    await this.repositories.rename(ownerId, row.repository_id, current.fullName);
    return { ...row, full_name: current.fullName };
  }
}

function replay(existing: ContributorRequestRow, inputHash: string | null): AdmissionResult {
  if (existing.source === 'mcp' && existing.input_hash !== inputHash) {
    throw new ContributorReviewError('IDEMPOTENCY_CONFLICT', 'This idempotencyKey was already used with different arguments. Use a new key for a new review.', 409);
  }
  return { request: existing, created: false };
}
