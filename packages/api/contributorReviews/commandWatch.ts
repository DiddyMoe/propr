/**
 * The `/propr review` comment interface. A scan reads one watched repository's
 * issue and pull request conversation comments updated since its checkpoint,
 * verifies each candidate command's provenance through GraphQL, and admits it
 * through the same admission service as MCP. The checkpoint advances only after
 * a completed scan; a failed scan keeps it, and admission's uniqueness makes the
 * re-read harmless. Refused commands are recorded for Settings; nothing is
 * posted on GitHub in reply.
 */

import type { Logger } from 'pino';
import { logger as defaultLogger } from '@propr/core';
import { type ContributorReviewAdmission, commentSourceKey } from './admission.js';
import { parseContributorCommand } from './commandParser.js';
import type { ContributorCredential, ContributorCredentialStore } from './credentialStore.js';
import { ContributorGitHub, GitHubRequestError, isRecord } from './githubClient.js';
import type { ContributorReviewRecords } from './records.js';
import type { ContributorRepositoryStore } from './repositories.js';
import { type ContributorRepositoryRow, ContributorReviewError, isEnabled, toMillis } from './types.js';

/** Re-read window behind the checkpoint, covering clock skew and comments GitHub indexed late. */
export const CHECKPOINT_OVERLAP_MS = 2 * 60_000;
const COMMENTS_PER_PAGE = 100;
/** Bound on one scan; a larger backlog is reported rather than partly skipped. */
export const MAX_SCAN_PAGES = 50;
const MAX_BACKOFF_MS = 30 * 60_000;
const PAUSED_RECHECK_MS = 5 * 60_000;

/** Commands that end a scan because they concern the owner's credential, not the comment. */
const SCAN_ABORTING_CODES = new Set(['CREDENTIAL_UNAVAILABLE', 'CREDENTIAL_IDENTITY_MISMATCH']);

const PROVENANCE_QUERY = `query ContributorCommandProvenance($id: ID!) {
  node(id: $id) {
    ... on IssueComment {
      fullDatabaseId
      body
      createdAt
      lastEditedAt
      url
      author { ... on User { databaseId } }
      editor { ... on User { databaseId } }
      userContentEdits(first: 100) { totalCount nodes { editor { ... on User { databaseId } } } }
      repository { databaseId }
      pullRequest { number }
    }
  }
}`;

export interface CommandWatchDependencies {
  repositories: ContributorRepositoryStore;
  records: Pick<ContributorReviewRecords, 'findBySourceKey'>;
  credentials: Pick<ContributorCredentialStore, 'getAccount' | 'load' | 'markRejected'>;
  admission: Pick<ContributorReviewAdmission, 'admit'>;
  pollIntervalMs: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  logger?: Logger;
}

interface PageValidator {
  etag: string;
  count: number;
}

interface ListedComment {
  id: string;
  nodeId: string;
  authorId: string;
  body: string;
  createdAt: number;
}

/** The comment as GraphQL reports it now; the only body a request is admitted from. */
interface VerifiedComment {
  body: string;
  createdAt: string;
  url: string | null;
  pullNumber: number | null;
}

interface ScanContext {
  row: ContributorRepositoryRow;
  github: ContributorGitHub;
  deps: CommandWatchDependencies;
  log: Logger;
  activatedAt: number;
  seen: Set<string>;
}

interface WindowRead {
  pages: number;
  items: number;
  serverTime: number | null;
  pollIntervalMs: number | null;
  validators: Record<string, PageValidator>;
}

class CatchUpIncomplete extends Error {}

const iso = (ms: number): string => new Date(ms).toISOString();
/** GitHub's `since` takes ISO 8601 at second precision. */
const sinceParam = (ms: number): string => iso(Math.floor(ms / 1000) * 1000).replace('.000Z', 'Z');

/** Scans every enabled watch that is not backing off, one repository at a time. */
export async function scanWatchedRepositories(deps: CommandWatchDependencies): Promise<void> {
  const now = deps.now ?? Date.now;
  for (const row of await deps.repositories.listWatched()) {
    const notBefore = toMillis(row.backoff_until);
    if (notBefore !== null && notBefore > now()) continue;
    await scanRepository(row, deps);
  }
}

/** One scan of one watched repository. Records its own outcome; never throws for GitHub or admission failures. */
export async function scanRepository(row: ContributorRepositoryRow, deps: CommandWatchDependencies): Promise<void> {
  const now = deps.now ?? Date.now;
  const scope = { contributorRepository: row.full_name, watchId: row.id };
  const log = deps.logger ? deps.logger.child(scope) : defaultLogger.withCorrelation(defaultLogger.generateCorrelationId(), scope);
  const activatedAt = toMillis(row.watch_activated_at);
  if (activatedAt === null) {
    await deps.repositories.recordScanFailed(row, 'The watch has no start time. Turn it off and on again.', iso(now() + MAX_BACKOFF_MS));
    return;
  }
  const account = await deps.credentials.getAccount(row.owner_id);
  if (!account || !isEnabled(account.enabled)) {
    await deps.repositories.recordScanFailed(row, 'Paused: contributor reviews are off for this account.', iso(now() + PAUSED_RECHECK_MS), 'paused');
    return;
  }
  let credential: ContributorCredential;
  try {
    credential = await deps.credentials.load(row.owner_id);
  } catch (error) {
    if (!(error instanceof ContributorReviewError)) throw error;
    await deps.repositories.recordScanFailed(row, `Paused: ${error.message}`, iso(now() + PAUSED_RECHECK_MS), 'paused');
    return;
  }

  const context: ScanContext = { row, github: new ContributorGitHub(credential.token, deps.fetchImpl), deps, log, activatedAt, seen: new Set() };
  const startedAt = now();
  const lowerBound = toMillis(row.checkpoint) ?? activatedAt;
  await deps.repositories.recordScanStarted(row.id, iso(startedAt));
  try {
    const first = await readWindow(context, lowerBound, row.page_validators ? JSON.parse(row.page_validators) as Record<string, PageValidator> : {});
    // Offset pages can shift under deletions while they are read, so a window
    // longer than one page is read once more before the checkpoint moves.
    const read = first.pages > 1 ? await readWindow(context, lowerBound, first.validators) : first;
    const total = first.items + (read === first ? 0 : read.items);
    // An empty window keeps its bound, so the next scan repeats the same URLs
    // and GitHub can answer 304 from the saved validators.
    const advance = total > 0;
    await deps.repositories.recordScanCompleted(row, {
      checkpoint: advance ? iso((first.serverTime ?? startedAt) - CHECKPOINT_OVERLAP_MS) : iso(lowerBound),
      pageValidators: advance ? null : JSON.stringify(read.validators),
      notBefore: read.pollIntervalMs ? iso(now() + read.pollIntervalMs) : null,
    });
  } catch (error) {
    await recordFailure(context, credential, error, now());
  }
}

async function recordFailure(context: ScanContext, credential: ContributorCredential, error: unknown, now: number): Promise<void> {
  const { row, deps, log } = context;
  const failures = Number(row.consecutive_failures ?? 0) + 1;
  let delay = Math.min(deps.pollIntervalMs * 2 ** Math.min(failures - 1, 10), MAX_BACKOFF_MS);
  let message: string;
  if (error instanceof CatchUpIncomplete) {
    message = error.message;
    delay = MAX_BACKOFF_MS;
  } else if (error instanceof GitHubRequestError) {
    if (error.status === 401) await deps.credentials.markRejected(row.owner_id, credential.revision);
    message = error.status === 401
      ? 'GitHub rejected the contributor credential. Reconnect it in Settings → Contributor reviews.'
      : `GitHub did not answer the comment scan (HTTP ${error.status || 'no response'}). ProPR will try again.`;
    delay = Math.max(delay, error.retryAfterMs ?? 0);
  } else if (error instanceof ContributorReviewError) {
    message = `Paused: ${error.message}`;
  } else {
    message = 'The comment scan failed. ProPR will try again; the daemon log has the details.';
  }
  log.warn({ err: error, failures, retryInMs: delay }, 'Contributor command scan did not complete; the checkpoint was kept');
  await deps.repositories.recordScanFailed(row, message, iso(now + delay));
}

/**
 * Reads every page of the window with a fixed lower bound. A page GitHub
 * answers 304 was processed in full by an earlier completed scan; its saved
 * count says whether a later page follows.
 */
async function readWindow(context: ScanContext, lowerBound: number, validators: Record<string, PageValidator>): Promise<WindowRead> {
  const read: WindowRead = { pages: 0, items: 0, serverTime: null, pollIntervalMs: null, validators: {} };
  const base = `/repositories/${encodeURIComponent(context.row.repository_id)}/issues/comments?since=${sinceParam(lowerBound)}&sort=created&direction=asc&per_page=${COMMENTS_PER_PAGE}`;
  for (let page = 1; page <= MAX_SCAN_PAGES; page += 1) {
    const url = `${base}&page=${page}`;
    const cached = validators[url];
    const result = await context.github.get(url, { accept: [304], headers: cached ? { 'if-none-match': cached.etag } : {} });
    read.pages = page;
    const date = Date.parse(result.headers.get('date') ?? '');
    if (read.serverTime === null && Number.isFinite(date)) read.serverTime = date;
    const pollSeconds = Number(result.headers.get('x-poll-interval'));
    if (Number.isFinite(pollSeconds) && pollSeconds > 0) read.pollIntervalMs = Math.max(read.pollIntervalMs ?? 0, pollSeconds * 1000);

    let count: number;
    if (result.status === 304 && cached) {
      count = cached.count;
      read.validators[url] = cached;
    } else {
      if (!Array.isArray(result.body)) throw new GitHubRequestError(502, 'GET', '/repositories/{id}/issues/comments');
      for (const item of result.body) await handleListedComment(context, item);
      count = result.body.length;
      const etag = result.headers.get('etag');
      if (etag) read.validators[url] = { etag, count };
    }
    read.items += count;
    if (count < COMMENTS_PER_PAGE) return read;
  }
  throw new CatchUpIncomplete(`More than ${MAX_SCAN_PAGES * COMMENTS_PER_PAGE} comments changed since ${sinceParam(lowerBound)}, so ProPR could not read them all. Turn the watch off and on to restart it from now.`);
}

function parseListedComment(value: unknown): ListedComment | null {
  if (!isRecord(value) || typeof value.id !== 'number' || typeof value.node_id !== 'string' || typeof value.body !== 'string') return null;
  if (!isRecord(value.user) || typeof value.user.id !== 'number' || typeof value.created_at !== 'string') return null;
  const createdAt = Date.parse(value.created_at);
  if (!Number.isFinite(createdAt)) return null;
  return { id: String(value.id), nodeId: value.node_id, authorId: String(value.user.id), body: value.body, createdAt };
}

/**
 * Cheap filters first (author, command syntax, created after activation, not
 * already accepted), then GraphQL provenance, then admission. A GitHub failure
 * throws so the scan keeps its checkpoint.
 */
async function handleListedComment(context: ScanContext, item: unknown): Promise<void> {
  const { row, deps, log } = context;
  const listed = parseListedComment(item);
  if (!listed || context.seen.has(listed.id)) return;
  context.seen.add(listed.id);
  if (listed.authorId !== row.owner_id || parseContributorCommand(listed.body) === null || listed.createdAt <= context.activatedAt) return;
  if (await deps.records.findBySourceKey(row.owner_id, commentSourceKey(row.repository_id, listed.id))) return;

  const provenance = await readProvenance(context.github, listed, row);
  const reject = async (pullNumber: number | null, code: string, message: string, url: string | null = null): Promise<void> => {
    log.info({ commentId: listed.id, pullNumber, code }, 'Contributor review command refused');
    await deps.repositories.recordRejection(row.id, { commentId: listed.id, commentUrl: url, pullNumber, code, message, at: iso((deps.now ?? Date.now)()) });
  };
  if (!provenance.ok) return reject(null, provenance.code, provenance.message);
  const comment = provenance.comment;
  const command = parseContributorCommand(comment.body);
  if (!command) return;
  if (!command.ok) return reject(comment.pullNumber, command.code, command.message, comment.url);
  if (comment.pullNumber === null) return reject(null, 'NOT_A_PULL_REQUEST', 'The command was posted on an issue. Post it on your pull request.', comment.url);

  try {
    const { request, created } = await deps.admission.admit({
      ownerId: row.owner_id,
      ownerLogin: null,
      target: { repositoryId: row.repository_id },
      pullNumber: comment.pullNumber,
      expectedHead: null,
      model: command.model,
      format: command.format,
      instruction: command.instruction,
      publish: true,
      source: { kind: 'comment', repositoryId: row.repository_id, commentId: listed.id, nodeId: listed.nodeId, url: comment.url, createdAt: comment.createdAt },
    });
    log.info({ requestId: request.id, created, pullNumber: comment.pullNumber, commentId: listed.id }, 'Contributor review command accepted');
  } catch (error) {
    if (!(error instanceof ContributorReviewError) || error.status >= 500 || SCAN_ABORTING_CODES.has(error.code)) throw error;
    await reject(comment.pullNumber, error.code, error.message, comment.url);
  }
}

type Provenance = { ok: true; comment: VerifiedComment } | { ok: false; code: string; message: string };

const userId = (actor: unknown): string | null => (isRecord(actor) && typeof actor.databaseId === 'number' ? String(actor.databaseId) : null);

/**
 * Reads the comment's current state through GraphQL and checks it against the
 * REST listing and the watch: the same comment, repository, and original
 * author, and every recorded editor the contributor. GitHub lets repository
 * writers edit another person's comment, so an edit by anyone else, or edit
 * history ProPR cannot read in full, refuses the command.
 */
// eslint-disable-next-line complexity -- one ordered list of identity checks, each failing closed
async function readProvenance(github: ContributorGitHub, listed: ListedComment, row: ContributorRepositoryRow): Promise<Provenance> {
  const data = await github.graphql(PROVENANCE_QUERY, { id: listed.nodeId });
  const node = isRecord(data) ? data.node : null;
  const unverifiable = { ok: false, code: 'UNVERIFIED_COMMAND', message: 'ProPR could not verify who wrote and edited this comment, so it did not act on it. Post a new command.' } as const;
  if (!isRecord(node) || typeof node.body !== 'string' || typeof node.createdAt !== 'string') return unverifiable;
  if (String(node.fullDatabaseId) !== listed.id) return unverifiable;
  if (!isRecord(node.repository) || String(node.repository.databaseId) !== row.repository_id) return unverifiable;
  if (userId(node.author) !== row.owner_id) return unverifiable;

  const edits = isRecord(node.userContentEdits) ? node.userContentEdits : null;
  const editNodes = edits && Array.isArray(edits.nodes) ? edits.nodes : null;
  const edited = node.lastEditedAt !== null && node.lastEditedAt !== undefined;
  if (!editNodes || typeof edits?.totalCount !== 'number' || edits.totalCount > editNodes.length) return unverifiable;
  const editors = editNodes.map(edit => (isRecord(edit) ? userId(edit.editor) : null));
  if (edited) editors.push(userId(node.editor));
  if (editors.some(editor => editor !== row.owner_id)) {
    return { ok: false, code: 'EDITED_BY_ANOTHER_ACCOUNT', message: 'Someone other than you edited this comment, so ProPR did not act on it. Post a new command.' };
  }

  const pullNumber = isRecord(node.pullRequest) && typeof node.pullRequest.number === 'number' ? node.pullRequest.number : null;
  return { ok: true, comment: { body: node.body, createdAt: node.createdAt, url: typeof node.url === 'string' ? node.url : null, pullNumber } };
}
