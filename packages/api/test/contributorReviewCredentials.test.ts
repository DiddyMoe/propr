import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, test } from 'node:test';
import type { Knex } from 'knex';
import { closeConnection } from '@propr/core';
import { decryptToken } from '../githubUserGrantCrypto.js';
import { CONTRIBUTOR_CREDENTIAL_CONTEXT, ContributorCredentialStore } from '../contributorReviews/credentialStore.js';
import { ContributorReviewRecords } from '../contributorReviews/records.js';
import type { ContributorAccountRow, ContributorReviewState } from '../contributorReviews/types.js';
import { createContributorDatabase, ENV, fakeFetch, jsonResponse, newRequest, OWNER, OWNER_LOGIN, seedAccount, TOKEN } from './contributorReviewHarness.js';

after(async () => closeConnection());

const ROTATED = `ghp_${'Z9y8'.repeat(9)}`;

let db: Knex;
let records: ContributorReviewRecords;

beforeEach(async () => {
  db = await createContributorDatabase();
  records = new ContributorReviewRecords(db);
});

afterEach(async () => db.destroy());

/** GitHub's `GET /user` for a token, with the scope and expiry headers it sends. */
function githubUser(profile: { id: number; login: string } = { id: Number(OWNER), login: OWNER_LOGIN }, headers: Record<string, string> = { 'x-oauth-scopes': 'public_repo' }) {
  return fakeFetch(call => (call.url === 'https://api.github.com/user' ? jsonResponse(profile, { headers }) : undefined));
}

async function account(): Promise<ContributorAccountRow | undefined> {
  return db<ContributorAccountRow>('contributor_review_accounts').where({ owner_id: OWNER }).first();
}

/** One request per state, so a test can see which ones a credential change stops. */
async function requestsInEveryState(ownerId = OWNER): Promise<Map<ContributorReviewState, string>> {
  const states: ContributorReviewState[] = ['queued', 'running', 'analyzed', 'interrupted', 'publishing', 'publication_uncertain', 'published'];
  const ids = new Map<ContributorReviewState, string>();
  for (const state of states) {
    const request = newRequest({ owner_id: ownerId });
    await records.insert(request);
    await db('contributor_review_requests').where({ id: request.id }).update({ state, claim_token: 'held' });
    ids.set(state, request.id);
  }
  return ids;
}

async function statesOf(ids: Map<ContributorReviewState, string>): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const [state, id] of ids) {
    const row = await records.get(id);
    result[state] = `${row?.state}:${row?.error_code ?? ''}`;
  }
  return result;
}

test('connect verifies the token with GitHub and stores it only encrypted', async () => {
  const gh = githubUser(undefined, { 'x-oauth-scopes': 'repo, public_repo,  repo', 'github-authentication-token-expiration': '2027-01-31 00:00:00 UTC' });
  const view = await new ContributorCredentialStore(db, ENV, gh.fetchImpl).connect(OWNER, `  ${TOKEN}\n`);

  assert.equal(gh.calls.length, 1);
  assert.equal(gh.calls[0]?.headers.get('authorization'), `Bearer ${TOKEN}`);
  assert.deepEqual(view.credential, {
    status: 'active', reason: null, githubUserId: OWNER, login: OWNER_LOGIN, scopes: ['public_repo', 'repo'], broaderThanNeeded: true,
    expiresAt: '2027-01-31T00:00:00.000Z', verifiedAt: view.credential.verifiedAt, revision: 1,
  });
  assert.ok(view.credential.verifiedAt);
  assert.ok(!JSON.stringify(view).includes(TOKEN), 'the view never carries the token');

  const row = await account();
  assert.ok(row?.credential_token_encrypted);
  assert.ok(!JSON.stringify(row).includes(TOKEN), 'no column holds the raw token');
  assert.equal(decryptToken(row.credential_token_encrypted, ENV, CONTRIBUTOR_CREDENTIAL_CONTEXT), TOKEN);
  assert.throws(() => decryptToken(row.credential_token_encrypted ?? '', ENV), 'it never decrypts as a sign-in grant');
});

test('connecting again rotates the token and raises the revision', async () => {
  await seedAccount(db, { credential_status: 'revoked', credential_status_reason: 'rejected_by_github' });
  const view = await new ContributorCredentialStore(db, ENV, githubUser().fetchImpl).connect(OWNER, ROTATED);
  assert.equal(view.credential.status, 'active');
  assert.equal(view.credential.reason, null);
  assert.equal(view.credential.revision, 4);
  assert.equal(view.credential.broaderThanNeeded, false);
  assert.equal(view.enabled, true, 'rotation keeps the account settings');
  const row = await account();
  assert.equal(decryptToken(row?.credential_token_encrypted ?? '', ENV, CONTRIBUTOR_CREDENTIAL_CONTEXT), ROTATED);
});

test('connect refuses tokens it cannot verify and keeps the stored credential', async () => {
  await seedAccount(db);
  const before = await account();
  const cases: Array<[string, string, ReturnType<typeof fakeFetch>, number]> = [
    ['UNSUPPORTED_TOKEN', `github_pat_${'x'.repeat(40)}`, githubUser(), 0],
    ['INVALID_TOKEN', ROTATED, fakeFetch(() => new Response('{}', { status: 401 })), 1],
    ['INSUFFICIENT_SCOPE', ROTATED, githubUser(undefined, { 'x-oauth-scopes': 'read:user, gist' }), 1],
    ['CREDENTIAL_IDENTITY_MISMATCH', ROTATED, githubUser({ id: 2002, login: 'someone-else' }), 1],
    ['GITHUB_UNAVAILABLE', ROTATED, fakeFetch(() => new Response('', { status: 502 })), 1],
    ['GITHUB_UNAVAILABLE', ROTATED, githubUser({ id: 1001, login: 'bad login!' }), 1],
  ];
  for (const [code, token, gh, githubCalls] of cases) {
    await assert.rejects(new ContributorCredentialStore(db, ENV, gh.fetchImpl).connect(OWNER, token), (error: { code: string; message: string }) => {
      assert.equal(error.code, code);
      assert.ok(!error.message.includes(token), `${code} does not echo the token`);
      return true;
    });
    assert.equal(gh.calls.length, githubCalls, code);
  }
  assert.deepEqual(await account(), before);
});

test('load refuses an unusable credential', async () => {
  const store = new ContributorCredentialStore(db, ENV);
  await assert.rejects(store.load(OWNER), { code: 'CREDENTIAL_UNAVAILABLE', status: 409 });

  await seedAccount(db);
  await db('contributor_review_accounts').where({ owner_id: OWNER }).update({ credential_status: 'revoked' });
  await assert.rejects(store.load(OWNER), { code: 'CREDENTIAL_UNAVAILABLE', status: 409 });
  await db('contributor_review_accounts').where({ owner_id: OWNER }).update({ credential_status: 'active', credential_token_encrypted: null });
  await assert.rejects(store.load(OWNER), { code: 'CREDENTIAL_UNAVAILABLE' }, 'no stored token');
});

test('load marks an expired token so Settings shows why', async () => {
  await seedAccount(db, { credential_expires_at: '2026-01-01T00:00:00.000Z' });
  await assert.rejects(new ContributorCredentialStore(db, ENV).load(OWNER), { code: 'CREDENTIAL_UNAVAILABLE', message: /has expired/ });
  const row = await account();
  assert.equal(row?.credential_status, 'expired');
  assert.equal(row?.credential_status_reason, 'expired');
});

test('a token sealed under a previous encryption key asks for a reconnect instead of failing opaquely', async () => {
  await seedAccount(db);
  const gh = githubUser();
  const store = new ContributorCredentialStore(db, { PROPR_CREDENTIAL_ENCRYPTION_KEY: 'a-rotated-key' }, gh.fetchImpl);

  await assert.rejects(store.load(OWNER), { code: 'CREDENTIAL_UNAVAILABLE', status: 409, message: /encryption key may have changed.*Connect the token again/ });
  assert.equal((await account())?.credential_status, 'invalid');
  assert.equal((await account())?.credential_status_reason, 'unreadable');

  await db('contributor_review_accounts').where({ owner_id: OWNER }).update({ credential_status: 'active', credential_status_reason: null });
  const view = await store.recheck(OWNER);
  assert.equal(view.credential.status, 'invalid');
  assert.equal(view.credential.reason, 'unreadable');
  assert.equal(gh.calls.length, 0, 'nothing unreadable is sent to GitHub');
});

test('load refuses a credential for another GitHub account', async () => {
  const store = new ContributorCredentialStore(db, ENV);
  await seedAccount(db, { credential_github_user_id: '2002' });
  await assert.rejects(store.load(OWNER), { code: 'CREDENTIAL_IDENTITY_MISMATCH', status: 409 });

  await db('contributor_review_accounts').where({ owner_id: OWNER }).update({ credential_github_user_id: OWNER });
  await assert.rejects(store.load(OWNER, '2002'), { code: 'CREDENTIAL_IDENTITY_MISMATCH', status: 409 }, 'a request frozen under another account');
});

test('markRejected revokes only the revision GitHub refused and stops unpublished work', async () => {
  await seedAccount(db);
  const store = new ContributorCredentialStore(db, ENV);
  const mine = await requestsInEveryState();
  const theirs = await requestsInEveryState('2002');

  await store.markRejected(OWNER, 2);
  assert.equal((await account())?.credential_status, 'active', 'a token rotated meanwhile stays active');
  assert.equal((await statesOf(mine)).queued, 'queued:');

  await store.markRejected(OWNER, 3);
  const row = await account();
  assert.equal(row?.credential_status, 'revoked');
  assert.equal(row?.credential_status_reason, 'rejected_by_github');
  assert.deepEqual(await statesOf(mine), {
    queued: 'failed:CREDENTIAL_REVOKED',
    running: 'failed:CREDENTIAL_REVOKED',
    analyzed: 'failed:CREDENTIAL_REVOKED',
    interrupted: 'failed:CREDENTIAL_REVOKED',
    publishing: 'publishing:',
    publication_uncertain: 'publication_uncertain:',
    published: 'published:',
  });
  assert.equal((await records.get(mine.get('running') ?? ''))?.claim_token, null, 'the running analysis loses its claim');
  assert.equal((await statesOf(theirs)).queued, 'queued:', 'another owner’s work is untouched');
});

test('disconnect removes the token and stops unpublished work', async () => {
  await seedAccount(db);
  const store = new ContributorCredentialStore(db, ENV);
  const mine = await requestsInEveryState();

  const view = await store.disconnect(OWNER);
  assert.equal(view.credential.status, 'disconnected');
  assert.equal(view.credential.revision, 4);
  const row = await account();
  assert.equal(row?.credential_token_encrypted, null);
  const states = await statesOf(mine);
  assert.equal(states.queued, 'failed:CREDENTIAL_DISCONNECTED');
  assert.equal(states.interrupted, 'failed:CREDENTIAL_DISCONNECTED');
  assert.equal(states.publishing, 'publishing:');
  assert.equal(states.publication_uncertain, 'publication_uncertain:');
  await assert.rejects(store.load(OWNER), { code: 'CREDENTIAL_UNAVAILABLE', message: /was disconnected/ });
  await store.markRejected(OWNER, 3);
  assert.equal((await account())?.credential_status, 'disconnected', 'a late 401 for the old revision changes nothing');
});
