import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import type { Knex } from 'knex';
import { closeConnection, type ContributorReviewJobData } from '@propr/core';
import { configureDemoMode, resetConfiguredDemoMode } from '../demoMode.js';
import { ContributorReviewAdmission, type ContributorReviewInput } from '../contributorReviews/admission.js';
import { ContributorCredentialStore } from '../contributorReviews/credentialStore.js';
import { ContributorReviewRecords } from '../contributorReviews/records.js';
import { ContributorRepositoryStore } from '../contributorReviews/repositories.js';
import type { ReviewerResolver, ReviewerRoute } from '../contributorReviews/reviewers.js';
import { type ContributorAccountRow, ContributorReviewError, type ContributorRequestRow } from '../contributorReviews/types.js';
import {
  BASE_SHA, createContributorDatabase, ENV, fakeFetch, type FetchCall, HEAD_SHA, jsonResponse, OWNER, OWNER_LOGIN, REPO_ID, REPO_NAME, seedAccount, TOKEN,
} from './contributorReviewHarness.js';

const API = 'https://api.github.com';
const OTHER_HEAD = 'c'.repeat(40);

interface World {
  repository: Record<string, unknown>;
  pull: Record<string, unknown>;
  /** Replaces GitHub's answer for one path. */
  override: Map<string, () => Response>;
}

let db: Knex;
let records: ContributorReviewRecords;
let credentials: ContributorCredentialStore;
let repositories: ContributorRepositoryStore;
let world: World;
let calls: FetchCall[];
let enqueued: Array<{ data: ContributorReviewJobData; jobId: string }>;
let enqueueFailure: Error | null;
let admission: ContributorReviewAdmission;

const reviewers: ReviewerResolver = {
  async resolve(requested: string): Promise<ReviewerRoute> {
    if (requested !== 'opus' && requested !== 'sonnet') throw new ContributorReviewError('UNKNOWN_MODEL', `${requested} is not an enabled model.`, 400);
    return { agentAlias: 'claude', model: `claude-${requested}`, agentType: 'claude' };
  },
  async verify(agentAlias: string, model: string): Promise<ReviewerRoute> {
    return { agentAlias, model, agentType: 'claude' };
  },
};

function githubAnswer(call: FetchCall): Response | undefined {
  const path = call.url.slice(API.length);
  const override = world.override.get(path);
  if (override) return override();
  if (path === `/repositories/${REPO_ID}`) return jsonResponse(world.repository);
  if (path === `/repos/${String(world.repository.full_name)}`) return jsonResponse(world.repository);
  if (path === `/repos/${String(world.repository.full_name)}/pulls/7`) return jsonResponse(world.pull);
  if (path.startsWith('/repos/')) return jsonResponse({ message: 'Not Found' }, { status: 404 });
  return undefined;
}

before(() => configureDemoMode(false));

after(async () => {
  resetConfiguredDemoMode();
  await closeConnection();
});

beforeEach(async () => {
  db = await createContributorDatabase();
  records = new ContributorReviewRecords(db);
  credentials = new ContributorCredentialStore(db, ENV, fakeFetch(() => undefined).fetchImpl);
  repositories = new ContributorRepositoryStore(db);
  await seedAccount(db);
  await db('instance_members').insert({ github_user_id: OWNER, github_username: OWNER_LOGIN, role: 'admin', source: 'local' });
  await repositories.add(OWNER, { repositoryId: REPO_ID, fullName: REPO_NAME });

  world = {
    repository: { id: Number(REPO_ID), full_name: REPO_NAME, private: false, visibility: 'public' },
    pull: {
      id: 9007, state: 'open', user: { id: Number(OWNER) },
      head: { sha: HEAD_SHA, repo: { full_name: `${OWNER_LOGIN}/project` } },
      base: { sha: BASE_SHA, ref: 'main', repo: { id: Number(REPO_ID) } },
    },
    override: new Map(),
  };
  const gh = fakeFetch(githubAnswer);
  calls = gh.calls;
  enqueued = [];
  enqueueFailure = null;
  admission = new ContributorReviewAdmission({
    database: db, records, credentials, repositories, reviewers, fetchImpl: gh.fetchImpl,
    enqueue: async (data, jobId) => {
      if (enqueueFailure) throw enqueueFailure;
      enqueued.push({ data, jobId });
    },
  });
});

afterEach(async () => db.destroy());

function mcpInput(overrides: Partial<ContributorReviewInput> = {}): ContributorReviewInput {
  return {
    ownerId: OWNER,
    ownerLogin: OWNER_LOGIN,
    target: { repository: REPO_NAME },
    pullNumber: 7,
    expectedHead: HEAD_SHA,
    model: 'opus',
    format: null,
    instruction: null,
    publish: true,
    source: { kind: 'mcp', idempotencyKey: 'key-1' },
    ...overrides,
  };
}

function commentInput(model: string | null = 'opus', commentId = '77'): ContributorReviewInput {
  return mcpInput({
    target: { repositoryId: REPO_ID },
    expectedHead: null,
    model,
    instruction: 'Check the retry loop.',
    source: { kind: 'comment', repositoryId: REPO_ID, commentId, nodeId: `IC_${commentId}`, url: `https://github.com/${REPO_NAME}/pull/7#issuecomment-${commentId}`, createdAt: '2026-12-06T10:00:00Z' },
  });
}

async function storedRequests(): Promise<ContributorRequestRow[]> {
  return db<ContributorRequestRow>('contributor_review_requests').select('*');
}

async function setAccount(changes: Partial<ContributorAccountRow>): Promise<void> {
  await db('contributor_review_accounts').where({ owner_id: OWNER }).update(changes);
}

/** Admission refuses with `code` and stores and queues nothing. */
async function refuses(input: ContributorReviewInput, code: string, status: number): Promise<void> {
  await assert.rejects(admission.admit(input), (error: unknown) => {
    assert.ok(error instanceof ContributorReviewError, String(error));
    assert.equal(error.code, code);
    assert.equal(error.status, status, code);
    return true;
  });
  assert.equal((await storedRequests()).length, 0, `${code} stores nothing`);
  assert.equal(enqueued.length, 0, `${code} queues nothing`);
}

test('admits an MCP request, freezes the checked target, and queues it', async () => {
  const result = await admission.admit(mcpInput({ format: 'summary', instruction: '  Focus on errors.  ', source: { kind: 'mcp', idempotencyKey: 'key-1', operationId: 'op-9' } }));
  assert.equal(result.created, true);
  const row = result.request;
  assert.equal(row.state, 'queued');
  assert.equal(row.source_key, 'mcp:key-1');
  assert.equal(row.mcp_operation_id, 'op-9');
  assert.equal(row.repository_id, REPO_ID);
  assert.equal(row.repository, REPO_NAME);
  assert.equal(row.pull_id, '9007');
  assert.equal(row.pr_author_id, OWNER);
  assert.equal(row.head_sha, HEAD_SHA);
  assert.equal(row.base_sha, BASE_SHA);
  assert.equal(row.base_ref, 'main');
  assert.equal(row.head_repository, `${OWNER_LOGIN}/project`);
  assert.equal(row.agent_alias, 'claude');
  assert.equal(row.model, 'claude-opus');
  assert.equal(row.model_requested, 'opus');
  assert.equal(row.format, 'summary');
  assert.equal(row.instruction, 'Focus on errors.');
  assert.equal(row.credential_github_user_id, OWNER);
  assert.equal(row.credential_revision, 3);
  assert.ok(row.enqueued_at, 'queued and recorded');

  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0]?.jobId, `contributor-review-${row.id}`);
  assert.equal(enqueued[0]?.data.requestId, row.id);
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.equal(call.method, 'GET');
    assert.equal(call.headers.get('authorization'), `Bearer ${TOKEN}`, 'GitHub is read with the contributor credential');
  }
});

test('admits a watched comment by repository ID with the account defaults', async () => {
  await setAccount({ default_model: 'sonnet', default_format: 'summary' });
  const { request, created } = await admission.admit(commentInput(null));
  assert.equal(created, true);
  assert.equal(request.source, 'comment');
  assert.equal(request.source_key, `comment:${REPO_ID}:77`);
  assert.equal(request.source_comment_id, '77');
  assert.equal(request.source_comment_node_id, 'IC_77');
  assert.equal(request.source_comment_created_at, '2026-12-06T10:00:00.000Z');
  assert.equal(request.model, 'claude-sonnet');
  assert.equal(request.model_requested, null);
  assert.equal(request.format, 'summary');
  assert.equal(request.head_sha, HEAD_SHA, 'a comment reviews the head at acceptance');
});

test('the same idempotency key and arguments replay the stored request without new work', async () => {
  const first = await admission.admit(mcpInput());
  const githubCalls = calls.length;
  const replay = await admission.admit(mcpInput({ expectedHead: HEAD_SHA.toUpperCase(), target: { repository: ` ${REPO_NAME.toUpperCase()} ` } }));
  assert.equal(replay.created, false);
  assert.equal(replay.request.id, first.request.id);
  assert.equal(calls.length, githubCalls, 'a replay does not read GitHub');
  assert.equal(enqueued.length, 1, 'a replay does not queue again');

  await assert.rejects(admission.admit(mcpInput({ model: 'sonnet' })), { code: 'IDEMPOTENCY_CONFLICT', status: 409 });
  await assert.rejects(admission.admit(mcpInput({ publish: false })), { code: 'IDEMPOTENCY_CONFLICT', status: 409 });
  assert.equal((await storedRequests()).length, 1);
});

test('a re-scanned comment returns its existing request', async () => {
  const first = await admission.admit(commentInput());
  const again = await admission.admit({ ...commentInput(), instruction: 'edited later' });
  assert.equal(again.created, false);
  assert.equal(again.request.id, first.request.id);
  assert.equal(enqueued.length, 1);
});

test('refuses when the feature is off or the requester is not an administrator, before reading GitHub', async () => {
  await setAccount({ enabled: false });
  await refuses(mcpInput(), 'FEATURE_DISABLED', 403);
  await db('contributor_review_accounts').delete();
  await refuses(mcpInput(), 'FEATURE_DISABLED', 403);

  await seedAccount(db);
  await db('instance_members').update({ role: 'member' });
  await refuses(mcpInput(), 'NOT_AUTHORIZED', 403);
  await db('instance_members').delete();
  await refuses(mcpInput(), 'NOT_AUTHORIZED', 403);

  await db('instance_members').insert({ github_user_id: OWNER, github_username: OWNER_LOGIN, role: 'admin', source: 'local' });
  configureDemoMode(true);
  try {
    await refuses(mcpInput(), 'NOT_AUTHORIZED', 403);
  } finally {
    configureDemoMode(false);
  }
  assert.equal(calls.length, 0);
});

test('refuses a missing or unknown reviewer and an unusable credential before reading GitHub', async () => {
  await refuses(mcpInput({ model: null }), 'MODEL_REQUIRED', 400);
  await refuses(mcpInput({ model: 'gpt-unknown' }), 'UNKNOWN_MODEL', 400);

  await setAccount({ credential_status: 'revoked' });
  await refuses(mcpInput(), 'CREDENTIAL_UNAVAILABLE', 409);
  await setAccount({ credential_status: 'active', credential_github_user_id: '2002' });
  await refuses(mcpInput(), 'CREDENTIAL_IDENTITY_MISMATCH', 409);
  assert.equal(calls.length, 0);
});

test('refuses a repository that is not on the allowlist', async () => {
  await refuses(mcpInput({ target: { repository: 'other/repo' } }), 'REPOSITORY_NOT_ALLOWED', 403);
  await refuses(mcpInput({ target: { repositoryId: '777' }, source: { kind: 'comment', repositoryId: '777', commentId: '1', nodeId: 'IC_1', url: null, createdAt: '2026-12-06T10:00:00Z' } }), 'REPOSITORY_NOT_ALLOWED', 403);
  assert.deepEqual(calls.map(call => call.url.slice(API.length)), ['/repos/other/repo'], 'only the name lookup; no pull request is read');
});

test('an MCP request naming a repository renamed upstream is matched by its ID', async () => {
  world.repository = { ...world.repository, full_name: 'upstream/renamed' };
  const { request } = await admission.admit(mcpInput({ target: { repository: 'upstream/renamed' } }));
  assert.equal(request.repository, 'upstream/renamed');
  assert.equal(request.repository_id, REPO_ID);
  assert.equal((await repositories.findByRepositoryId(OWNER, REPO_ID))?.full_name, 'upstream/renamed');
});

test('a watched repository renamed upstream is followed by its ID', async () => {
  world.repository = { ...world.repository, full_name: 'upstream/renamed' };
  const { request } = await admission.admit(commentInput());
  assert.equal(request.repository, 'upstream/renamed');
  assert.equal(request.repository_id, REPO_ID);
  assert.equal((await repositories.findByRepositoryId(OWNER, REPO_ID))?.full_name, 'upstream/renamed');
});

test('refuses a repository that is no longer public', async () => {
  world.repository = { ...world.repository, private: true, visibility: 'private' };
  await refuses(mcpInput(), 'REPOSITORY_NOT_PUBLIC', 403);
  world.repository = { ...world.repository, private: false, visibility: 'internal' };
  await refuses(mcpInput(), 'REPOSITORY_NOT_PUBLIC', 403);
  assert.ok(!calls.some(call => call.url.includes('/pulls/')), 'the pull request is never read');
});

test('refuses a target that is not an open pull request the requester opened at the expected head', async () => {
  world.override.set(`/repos/${REPO_NAME}/pulls/7`, () => jsonResponse({ message: 'Not Found' }, { status: 404 }));
  await refuses(mcpInput(), 'NOT_A_PULL_REQUEST', 404);
  world.override.clear();

  const pull = world.pull;
  world.pull = { ...pull, base: { sha: BASE_SHA, ref: 'main', repo: { id: 999 } } };
  await refuses(mcpInput(), 'NOT_A_PULL_REQUEST', 404);
  world.pull = { ...pull, state: 'closed' };
  await refuses(mcpInput(), 'PR_NOT_OPEN', 409);
  world.pull = { ...pull, user: { id: 2002 } };
  await refuses(mcpInput(), 'NOT_PR_AUTHOR', 403);
  await refuses(commentInput(), 'NOT_PR_AUTHOR', 403);
  world.pull = { ...pull, head: { sha: OTHER_HEAD, repo: null } };
  await refuses(mcpInput(), 'HEAD_MISMATCH', 409);
});

test('a GitHub 401 revokes the credential; other GitHub failures leave it active', async () => {
  world.override.set(`/repositories/${REPO_ID}`, () => new Response('', { status: 502 }));
  await refuses(mcpInput(), 'GITHUB_UNAVAILABLE', 503);
  assert.equal((await credentials.getAccount(OWNER))?.credential_status, 'active');

  world.override.set(`/repositories/${REPO_ID}`, () => jsonResponse({ unexpected: true }));
  await refuses(mcpInput(), 'GITHUB_UNAVAILABLE', 503);

  world.override.clear();

  world.override.set(`/repos/${REPO_NAME}/pulls/7`, () => new Response('', { status: 401 }));
  await refuses(mcpInput(), 'CREDENTIAL_UNAVAILABLE', 409);
  const account = await credentials.getAccount(OWNER);
  assert.equal(account?.credential_status, 'revoked');
  assert.equal(account?.credential_status_reason, 'rejected_by_github');
});

test('a queue failure keeps the stored request for the recovery sweep', async () => {
  enqueueFailure = new Error('redis down');
  const { request, created } = await admission.admit(mcpInput());
  assert.equal(created, true);
  assert.equal(request.state, 'queued');
  assert.equal(request.enqueued_at, null);
  assert.deepEqual((await records.listUnqueued(new Date(Date.now() + 60_000).toISOString())).map(row => row.id), [request.id]);
});

test('recheck passes an unchanged target and marks a moved or closed one stale', async () => {
  const { request } = await admission.admit(mcpInput());
  const verified = await admission.recheck(request, { verifyReviewer: true });
  assert.equal(verified.repository, REPO_NAME);
  assert.equal(verified.credential.revision, 3);
  assert.deepEqual(verified.route, { agentAlias: 'claude', model: 'claude-opus', agentType: 'claude' });

  const pull = world.pull;
  world.pull = { ...pull, head: { sha: OTHER_HEAD, repo: null } };
  await assert.rejects(admission.recheck(request, { verifyReviewer: false }), { code: 'HEAD_MOVED', stale: true });
  world.pull = { ...pull, state: 'closed' };
  await assert.rejects(admission.recheck(request, { verifyReviewer: false }), { code: 'PR_CLOSED', stale: true });
  world.pull = { ...pull, base: { sha: BASE_SHA, ref: 'develop', repo: { id: Number(REPO_ID) } } };
  await assert.rejects(admission.recheck(request, { verifyReviewer: false }), { code: 'BASE_CHANGED', stale: true });
  world.pull = { ...pull, id: 1 };
  await assert.rejects(admission.recheck(request, { verifyReviewer: false }), { code: 'TARGET_CHANGED', stale: false });

  world.pull = pull;
  await repositories.remove(OWNER, (await repositories.findByRepositoryId(OWNER, REPO_ID))?.id ?? '');
  await assert.rejects(admission.recheck(request, { verifyReviewer: false }), { code: 'REPOSITORY_NOT_ALLOWED' });
});
