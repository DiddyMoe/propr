import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, test } from 'node:test';
import type { Knex } from 'knex';
import { pino } from 'pino';
import { closeConnection } from '@propr/core';
import { commentSourceKey, type ContributorReviewInput } from '../contributorReviews/admission.js';
import {
  CHECKPOINT_OVERLAP_MS,
  type CommandWatchDependencies,
  MAX_SCAN_PAGES,
  scanRepository,
  scanWatchedRepositories,
} from '../contributorReviews/commandWatch.js';
import { ContributorCredentialStore } from '../contributorReviews/credentialStore.js';
import { isRecord } from '../contributorReviews/githubClient.js';
import { ContributorReviewRecords } from '../contributorReviews/records.js';
import { type ContributorCommandRejection, ContributorRepositoryStore } from '../contributorReviews/repositories.js';
import { type ContributorAccountRow, type ContributorRepositoryRow, ContributorReviewError } from '../contributorReviews/types.js';
import {
  createContributorDatabase,
  ENV,
  fakeFetch,
  type FetchCall,
  jsonResponse,
  newRequest,
  OWNER,
  REPO_ID,
  REPO_NAME,
  seedAccount,
  TOKEN,
} from './contributorReviewHarness.js';

after(async () => closeConnection());

const ACTIVATED = '2026-12-01T00:00:00.000Z';
const CHECKPOINT = '2026-12-06T11:00:00.000Z';
const SINCE = '2026-12-06T11:00:00Z';
const CREATED = '2026-12-06T11:30:00Z';
const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const POLL_MS = 60_000;
const COMMENT = 4242;
const OTHER_USER = 2002;
const SELF = { databaseId: Number(OWNER) };
const OTHER = { databaseId: OTHER_USER };
const isoAt = (ms: number): string => new Date(ms).toISOString();
const commentUrl = (id: number): string => `https://github.com/${REPO_NAME}/pull/7#issuecomment-${id}`;
const silent = pino({ level: 'silent' });

interface Context {
  db: Knex;
  repositories: ContributorRepositoryStore;
  records: ContributorReviewRecords;
  credentials: ContributorCredentialStore;
  watchId: string;
  admitted: ContributorReviewInput[];
  admissionError: unknown;
}

let ctx: Context;

/** Records each admission and stores it, so a re-scan sees the comment as accepted. */
const admission: CommandWatchDependencies['admission'] = {
  admit: async input => {
    ctx.admitted.push(input);
    if (ctx.admissionError) throw ctx.admissionError;
    if (input.source.kind !== 'comment') throw new Error('the watch admits comments only');
    return ctx.records.insert(newRequest({ source: 'comment', source_key: commentSourceKey(input.source.repositoryId, input.source.commentId) }))
      .then(({ row, created }) => ({ request: row, created }));
  },
};

beforeEach(async () => {
  const db = await createContributorDatabase();
  await seedAccount(db);
  const repositories = new ContributorRepositoryStore(db);
  const added = await repositories.add(OWNER, { repositoryId: REPO_ID, fullName: REPO_NAME });
  await repositories.setWatch(OWNER, added.id, true);
  await db('contributor_review_repositories').where({ id: added.id }).update({ watch_activated_at: ACTIVATED, checkpoint: CHECKPOINT });
  ctx = {
    db,
    repositories,
    records: new ContributorReviewRecords(db),
    credentials: new ContributorCredentialStore(db, ENV, async () => { throw new Error('the watch never verifies tokens'); }),
    watchId: added.id,
    admitted: [],
    admissionError: null,
  };
});

afterEach(async () => ctx.db.destroy());

function deps(fetchImpl: typeof fetch): CommandWatchDependencies {
  return {
    repositories: ctx.repositories, records: ctx.records, credentials: ctx.credentials, admission,
    pollIntervalMs: POLL_MS, fetchImpl, now: () => NOW, logger: silent,
  };
}

async function watchRow(id = ctx.watchId): Promise<ContributorRepositoryRow> {
  const row = await ctx.db<ContributorRepositoryRow>('contributor_review_repositories').where({ id }).first();
  assert.ok(row);
  return row;
}

async function scan(fetchImpl: typeof fetch): Promise<ContributorRepositoryRow> {
  await scanRepository(await watchRow(), deps(fetchImpl));
  return watchRow();
}

async function rejections(): Promise<Array<{ commentId: string; commentUrl: string | null; pullNumber: number | null; code: string }>> {
  return (JSON.parse((await watchRow()).recent_rejections ?? '[]') as ContributorCommandRejection[]).map(({ commentId, commentUrl: url, pullNumber, code }) => ({ commentId, commentUrl: url, pullNumber, code }));
}

function listed(id: number, body: string, options: { author?: number; createdAt?: string } = {}): Record<string, unknown> {
  return { id, node_id: `IC_${id}`, body, user: { id: options.author ?? Number(OWNER) }, created_at: options.createdAt ?? CREATED };
}

function others(from: number, count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, index) => listed(from + index, 'Looks good to me.', { author: OTHER_USER }));
}

/** The GraphQL IssueComment node for a comment the owner wrote and never edited. */
function verified(id: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fullDatabaseId: String(id), body: '/propr review', createdAt: CREATED, lastEditedAt: null, url: commentUrl(id),
    author: SELF, editor: null, userContentEdits: { totalCount: 0, nodes: [] }, repository: { databaseId: Number(REPO_ID) },
    pullRequest: { number: 7 }, ...overrides,
  };
}

const nodeId = (call: FetchCall): string => (isRecord(call.body) && isRecord(call.body.variables) ? String(call.body.variables.id) : '');
const graphqlIds = (calls: FetchCall[]): string[] => calls.filter(call => call.url.endsWith('/graphql')).map(nodeId);
const listingPages = (calls: FetchCall[]): number[] => calls.filter(call => call.url.includes('/issues/comments')).map(call => Number(new URL(call.url).searchParams.get('page')));

interface GitHubScript {
  /** Answers one listing page; `read` counts earlier requests for the same page. */
  comments?: (page: number, read: number, call: FetchCall) => Response;
  node?: (id: string) => Record<string, unknown> | null;
}

function github(script: GitHubScript): ReturnType<typeof fakeFetch> {
  const reads = new Map<number, number>();
  return fakeFetch(call => {
    const url = new URL(call.url);
    if (call.method === 'GET' && url.pathname === `/repositories/${REPO_ID}/issues/comments`) {
      const page = Number(url.searchParams.get('page'));
      const read = reads.get(page) ?? 0;
      reads.set(page, read + 1);
      return script.comments ? script.comments(page, read, call) : jsonResponse([]);
    }
    if (call.method === 'POST' && url.pathname === '/graphql') return jsonResponse({ data: { node: script.node ? script.node(nodeId(call)) : null } });
    return undefined;
  });
}

const oneCommand = (node: Record<string, unknown> | null = verified(COMMENT)): ReturnType<typeof fakeFetch> =>
  github({ comments: () => jsonResponse([listed(COMMENT, '/propr review')]), node: () => node });

test('admits a verified command with the options from the GraphQL body, not the listing', async () => {
  const gh = github({
    comments: () => jsonResponse([listed(COMMENT, '/propr review model=listed-model')], { headers: { date: 'Sun, 06 Dec 2026 12:00:30 GMT' } }),
    node: () => verified(COMMENT, { body: '/propr review model=opus format=summary\nCheck the error paths.' }),
  });
  const row = await scan(gh.fetchImpl);

  assert.deepEqual(ctx.admitted, [{
    ownerId: OWNER, ownerLogin: null, target: { repositoryId: REPO_ID }, pullNumber: 7, expectedHead: null,
    model: 'opus', format: 'summary', instruction: 'Check the error paths.', publish: true,
    source: { kind: 'comment', repositoryId: REPO_ID, commentId: String(COMMENT), nodeId: `IC_${COMMENT}`, url: commentUrl(COMMENT), createdAt: CREATED },
  }]);
  assert.equal(gh.calls[0]?.url, `https://api.github.com/repositories/${REPO_ID}/issues/comments?since=${SINCE}&sort=created&direction=asc&per_page=100&page=1`);
  assert.equal(gh.calls[0]?.headers.get('authorization'), `Bearer ${TOKEN}`);
  assert.deepEqual(graphqlIds(gh.calls), [`IC_${COMMENT}`]);
  assert.equal(row.checkpoint, isoAt(Date.parse('2026-12-06T12:00:30Z') - CHECKPOINT_OVERLAP_MS), 'the checkpoint follows GitHub’s clock');
  assert.equal(row.page_validators, null);
  assert.equal(row.consecutive_failures, 0);
  assert.equal(row.last_error, null);
  assert.deepEqual(await rejections(), []);
});

const UNVERIFIABLE: Array<[string, Record<string, unknown> | null]> = [
  ['the node is missing', null],
  ['the database ID differs from the listing', verified(COMMENT, { fullDatabaseId: String(COMMENT + 1) })],
  ['the comment is in another repository', verified(COMMENT, { repository: { databaseId: Number(REPO_ID) + 1 } })],
  ['another account wrote it', verified(COMMENT, { author: OTHER })],
  ['the author is unknown', verified(COMMENT, { author: null })],
  ['the edit history is absent', verified(COMMENT, { userContentEdits: null })],
  ['GitHub returned only part of the edit history', verified(COMMENT, {
    lastEditedAt: CREATED, editor: SELF, userContentEdits: { totalCount: 101, nodes: Array.from({ length: 100 }, () => ({ editor: SELF })) },
  })],
];

for (const [name, node] of UNVERIFIABLE) {
  test(`refuses a command as UNVERIFIED_COMMAND when ${name}`, async () => {
    await scan(oneCommand(node).fetchImpl);
    assert.deepEqual(ctx.admitted, []);
    assert.deepEqual(await rejections(), [{ commentId: String(COMMENT), commentUrl: null, pullNumber: null, code: 'UNVERIFIED_COMMAND' }]);
  });
}

const EDITED_BY_OTHERS: Array<[string, Record<string, unknown>]> = [
  ['a recorded edit is by another account', { lastEditedAt: CREATED, editor: SELF, userContentEdits: { totalCount: 2, nodes: [{ editor: SELF }, { editor: OTHER }] } }],
  ['only the latest editor is another account', { lastEditedAt: CREATED, editor: OTHER }],
  ['the latest editor is a deleted account', { lastEditedAt: CREATED, editor: null }],
];

for (const [name, overrides] of EDITED_BY_OTHERS) {
  test(`refuses a command as EDITED_BY_ANOTHER_ACCOUNT when ${name}`, async () => {
    await scan(oneCommand(verified(COMMENT, overrides)).fetchImpl);
    assert.deepEqual(ctx.admitted, []);
    assert.deepEqual(await rejections(), [{ commentId: String(COMMENT), commentUrl: null, pullNumber: null, code: 'EDITED_BY_ANOTHER_ACCOUNT' }]);
  });
}

test('admits a command the owner edited themselves', async () => {
  await scan(oneCommand(verified(COMMENT, { lastEditedAt: CREATED, editor: SELF, userContentEdits: { totalCount: 1, nodes: [{ editor: SELF }] } })).fetchImpl);
  assert.equal(ctx.admitted.length, 1);
  assert.deepEqual(await rejections(), []);
});

test('ignores commands created at or before the watch started', async () => {
  const gh = github({ comments: () => jsonResponse([listed(1, '/propr review', { createdAt: ACTIVATED })]) });
  await scan(gh.fetchImpl);
  assert.deepEqual(graphqlIds(gh.calls), []);
  assert.deepEqual(ctx.admitted, []);
  assert.deepEqual(await rejections(), []);
});

test('skips other authors, non-commands, and admitted comments without a GraphQL call', async () => {
  await ctx.records.insert(newRequest({ source: 'comment', source_key: commentSourceKey(REPO_ID, '3') }));
  const gh = github({
    comments: () => jsonResponse([
      listed(1, '/propr review', { author: OTHER_USER }),
      listed(3, '/propr review'),
      listed(4, '> /propr review'),
    ]),
    node: () => verified(COMMENT),
  });
  const row = await scan(gh.fetchImpl);
  assert.deepEqual(graphqlIds(gh.calls), []);
  assert.deepEqual(ctx.admitted, []);
  assert.deepEqual(await rejections(), []);
  assert.equal(row.checkpoint, isoAt(NOW - CHECKPOINT_OVERLAP_MS), 'the scan completed');
});

test('records NOT_A_PULL_REQUEST for a command on an issue', async () => {
  const issueUrl = `https://github.com/${REPO_NAME}/issues/9#issuecomment-${COMMENT}`;
  await scan(oneCommand(verified(COMMENT, { pullRequest: null, url: issueUrl })).fetchImpl);
  assert.deepEqual(ctx.admitted, []);
  assert.deepEqual(await rejections(), [{ commentId: String(COMMENT), commentUrl: issueUrl, pullNumber: null, code: 'NOT_A_PULL_REQUEST' }]);
});

test('refuses invalid options in the verified body and ignores a body edited into a non-command', async () => {
  const gh = github({
    comments: () => jsonResponse([listed(1, '/propr review'), listed(2, '/propr review')]),
    node: id => (id === 'IC_1'
      ? verified(1, { body: '/propr review format=pdf' })
      : verified(2, { body: 'Never mind.', lastEditedAt: CREATED, editor: SELF, userContentEdits: { totalCount: 1, nodes: [{ editor: SELF }] } })),
  });
  await scan(gh.fetchImpl);
  assert.deepEqual(ctx.admitted, []);
  assert.deepEqual(await rejections(), [{ commentId: '1', commentUrl: commentUrl(1), pullNumber: 7, code: 'INVALID_FORMAT' }]);
});

test('records an admission refusal below 500 and completes the scan', async () => {
  ctx.admissionError = new ContributorReviewError('PR_NOT_OPEN', `${REPO_NAME}#7 is not open.`, 409);
  const row = await scan(oneCommand().fetchImpl);
  assert.deepEqual(await rejections(), [{ commentId: String(COMMENT), commentUrl: commentUrl(COMMENT), pullNumber: 7, code: 'PR_NOT_OPEN' }]);
  assert.equal(row.checkpoint, isoAt(NOW - CHECKPOINT_OVERLAP_MS));
  assert.equal(row.consecutive_failures, 0);
});

const ABORTING: Array<[unknown, string]> = [
  [new ContributorReviewError('GITHUB_UNAVAILABLE', 'GitHub could not be reached.', 503), 'Paused: GitHub could not be reached.'],
  [new ContributorReviewError('CREDENTIAL_IDENTITY_MISMATCH', 'The credential belongs to another account.', 409), 'Paused: The credential belongs to another account.'],
  [new Error('database is locked'), 'The comment scan failed. ProPR will try again; the daemon log has the details.'],
];

for (const [error, message] of ABORTING) {
  test(`an admission ${error instanceof ContributorReviewError ? error.code : 'crash'} aborts the scan and keeps the checkpoint`, async () => {
    ctx.admissionError = error;
    const row = await scan(oneCommand().fetchImpl);
    assert.equal(ctx.admitted.length, 1);
    assert.deepEqual(await rejections(), [], 'the comment is not refused; the next scan reads it again');
    assert.equal(row.checkpoint, CHECKPOINT);
    assert.equal(row.consecutive_failures, 1);
    assert.equal(row.last_error, message);
    assert.equal(row.backoff_until, isoAt(NOW + POLL_MS));
  });
}

const LISTING_FAILURES: Array<[string, number]> = [
  ['600', 600_000],
  ['5', 4 * POLL_MS],
];

for (const [retryAfter, delay] of LISTING_FAILURES) {
  test(`a failed listing keeps the checkpoint and backs off ${delay} ms with Retry-After ${retryAfter}`, async () => {
    await ctx.db('contributor_review_repositories').where({ id: ctx.watchId }).update({ consecutive_failures: 2 });
    const row = await scan(github({ comments: () => new Response('busy', { status: 503, headers: { 'retry-after': retryAfter } }) }).fetchImpl);
    assert.equal(row.checkpoint, CHECKPOINT);
    assert.equal(row.consecutive_failures, 3);
    assert.equal(row.last_error, 'GitHub did not answer the comment scan (HTTP 503). ProPR will try again.');
    assert.equal(row.backoff_until, isoAt(NOW + delay));
  });
}

test('a 401 from the listing marks the credential rejected', async () => {
  const row = await scan(github({ comments: () => new Response('', { status: 401 }) }).fetchImpl);
  const account = await ctx.db<ContributorAccountRow>('contributor_review_accounts').where({ owner_id: OWNER }).first();
  assert.equal(account?.credential_status, 'revoked');
  assert.equal(account?.credential_status_reason, 'rejected_by_github');
  assert.equal(row.last_error, 'GitHub rejected the contributor credential. Reconnect it in Settings → Contributor reviews.');
  assert.equal(row.checkpoint, CHECKPOINT);
});

test('an empty window keeps its bound and its validators, then reuses them for a 304', async () => {
  const etag = 'W/"empty-window"';
  const gh = github({
    comments: (_page, read, call) => (read > 0 && call.headers.get('if-none-match') === etag
      ? new Response(null, { status: 304, headers: { etag } })
      : jsonResponse([], { headers: { etag } })),
  });
  let row = await scan(gh.fetchImpl);
  assert.equal(row.checkpoint, CHECKPOINT);
  const saved = row.page_validators;
  assert.deepEqual(JSON.parse(saved ?? 'null'), {
    [`/repositories/${REPO_ID}/issues/comments?since=${SINCE}&sort=created&direction=asc&per_page=100&page=1`]: { etag, count: 0 },
  });

  row = await scan(gh.fetchImpl);
  assert.equal(gh.calls[1]?.headers.get('if-none-match'), etag);
  assert.equal(row.checkpoint, CHECKPOINT);
  assert.equal(row.page_validators, saved);
  assert.equal(row.consecutive_failures, 0);
  assert.ok(row.last_scan_completed_at);
});

test('reads a multi-page window twice and finds a command a deletion shifted onto an earlier page', async () => {
  const gh = github({
    comments: (page, read) => {
      if (page !== 1) return jsonResponse([]);
      // Comment 1 is deleted between the two reads, so the command moves from page 2 to page 1.
      return jsonResponse(read === 0 ? others(1, 100) : [...others(2, 99), listed(101, '/propr review')]);
    },
    node: id => verified(Number(id.slice('IC_'.length))),
  });
  const row = await scan(gh.fetchImpl);
  assert.deepEqual(listingPages(gh.calls), [1, 2, 1, 2]);
  assert.deepEqual(ctx.admitted.map(input => input.source.kind === 'comment' ? input.source.commentId : null), ['101']);
  assert.equal(row.checkpoint, isoAt(NOW - CHECKPOINT_OVERLAP_MS), 'without a Date header the scan start sets the checkpoint');
});

test('X-Poll-Interval delays the next scan', async () => {
  const row = await scan(github({ comments: () => jsonResponse([], { headers: { 'x-poll-interval': '120' } }) }).fetchImpl);
  assert.equal(row.backoff_until, isoAt(NOW + 120_000));
  assert.equal(row.consecutive_failures, 0);
  assert.ok(row.last_scan_completed_at);
});

test('a backlog beyond MAX_SCAN_PAGES full pages is reported and keeps the checkpoint', async () => {
  const gh = github({ comments: page => jsonResponse(others(page * 1000, 100)) });
  const row = await scan(gh.fetchImpl);
  assert.equal(listingPages(gh.calls).length, MAX_SCAN_PAGES);
  assert.equal(row.last_error, `More than ${MAX_SCAN_PAGES * 100} comments changed since ${SINCE}, so ProPR could not read them all. Turn the watch off and on to restart it from now.`);
  assert.equal(row.backoff_until, isoAt(NOW + 30 * 60_000));
  assert.equal(row.checkpoint, CHECKPOINT);
});

const PAUSES: Array<[string, Record<string, unknown>, string]> = [
  ['the account is off', { enabled: false }, 'Paused: contributor reviews are off for this account.'],
  ['the credential belongs to another account', { credential_github_user_id: String(OTHER_USER) },
    'Paused: The connected contributor credential belongs to a different GitHub account than this request.'],
];

for (const [name, change, message] of PAUSES) {
  test(`pauses without calling GitHub when ${name}`, async () => {
    await ctx.db('contributor_review_accounts').where({ owner_id: OWNER }).update(change);
    await ctx.db('contributor_review_repositories').where({ id: ctx.watchId }).update({ consecutive_failures: 4 });
    const gh = github({});
    const row = await scan(gh.fetchImpl);
    assert.deepEqual(gh.calls, []);
    assert.equal(row.last_error, message);
    assert.equal(row.backoff_until, isoAt(NOW + 5 * 60_000));
    assert.equal(row.consecutive_failures, 0, 'a pause ends the failure streak');
    assert.equal(row.checkpoint, CHECKPOINT);
    assert.equal(row.last_scan_started_at, null);
  });
}

test('scanWatchedRepositories skips watches that are off or still backing off', async () => {
  const waiting = await ctx.repositories.add(OWNER, { repositoryId: '556', fullName: 'upstream/waiting' });
  await ctx.repositories.setWatch(OWNER, waiting.id, true);
  await ctx.db('contributor_review_repositories').where({ id: waiting.id }).update({ watch_activated_at: ACTIVATED, backoff_until: isoAt(NOW + 1) });
  await ctx.repositories.add(OWNER, { repositoryId: '557', fullName: 'upstream/unwatched' });
  await ctx.db('contributor_review_repositories').where({ id: ctx.watchId }).update({ backoff_until: isoAt(NOW - 1) });

  const gh = fakeFetch(call => (call.url.includes('/issues/comments') ? jsonResponse([]) : undefined));
  await scanWatchedRepositories(deps(gh.fetchImpl));
  assert.deepEqual(gh.calls.map(call => new URL(call.url).pathname), [`/repositories/${REPO_ID}/issues/comments`]);
  assert.ok((await watchRow()).last_scan_completed_at);
  assert.equal((await watchRow(waiting.id)).last_scan_started_at, null);
});
