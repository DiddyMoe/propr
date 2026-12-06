import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, test } from 'node:test';
import type { Knex } from 'knex';
import { closeConnection } from '@propr/core';
import { type ContributorCommandRejection, ContributorRepositoryStore } from '../contributorReviews/repositories.js';
import { type ContributorRepositoryRow, isEnabled } from '../contributorReviews/types.js';
import { createContributorDatabase, OWNER, REPO_ID, REPO_NAME } from './contributorReviewHarness.js';

after(async () => closeConnection());

const OLD = '2026-12-01T00:00:00.000Z';
const RESTARTED = '2026-12-06T11:00:00.000Z';
const LATER = '2026-12-06T11:58:00.000Z';
const BACKOFF = '2026-12-06T12:05:00.000Z';

let db: Knex;
let repositories: ContributorRepositoryStore;

beforeEach(async () => {
  db = await createContributorDatabase();
  repositories = new ContributorRepositoryStore(db);
});

afterEach(async () => db.destroy());

async function read(id: string): Promise<ContributorRepositoryRow> {
  const row = await db<ContributorRepositoryRow>('contributor_review_repositories').where({ id }).first();
  assert.ok(row);
  return row;
}

async function watching(): Promise<ContributorRepositoryRow> {
  const row = await repositories.add(OWNER, { repositoryId: REPO_ID, fullName: REPO_NAME });
  const watched = await repositories.setWatch(OWNER, row.id, true);
  assert.ok(watched);
  return watched;
}

const rejectionsOf = (row: ContributorRepositoryRow): ContributorCommandRejection[] => JSON.parse(row.recent_rejections ?? '[]') as ContributorCommandRejection[];
const rejection = (commentId: string, code = 'UNVERIFIED_COMMAND'): ContributorCommandRejection =>
  ({ commentId, commentUrl: null, pullNumber: null, code, message: 'refused', at: OLD });

test('add stores one row per repository ID and follows renames', async () => {
  const first = await repositories.add(OWNER, { repositoryId: REPO_ID, fullName: REPO_NAME });
  const renamed = await repositories.add(OWNER, { repositoryId: REPO_ID, fullName: 'upstream/renamed' });
  assert.equal(renamed.id, first.id);
  assert.equal(renamed.full_name, 'upstream/renamed');
  assert.equal((await repositories.list(OWNER)).length, 1);
});

test('enabling a watch starts it now and clears the previous scan state', async () => {
  const row = await repositories.add(OWNER, { repositoryId: REPO_ID, fullName: REPO_NAME });
  await db('contributor_review_repositories').where({ id: row.id }).update({
    watch_activated_at: OLD, checkpoint: OLD, page_validators: '{"page":{"etag":"x","count":0}}', last_error: 'old',
    last_error_at: OLD, backoff_until: BACKOFF, consecutive_failures: 4,
  });

  const startedMs = Date.now();
  const enabled = await repositories.setWatch(OWNER, row.id, true);
  const endedMs = Date.now();
  assert.ok(enabled && isEnabled(enabled.watch_enabled));
  const activatedMs = Date.parse(String(enabled.watch_activated_at));
  assert.ok(activatedMs >= startedMs && activatedMs <= endedMs, 'activation is the time the watch was turned on');
  assert.equal(enabled.checkpoint, enabled.watch_activated_at);
  assert.equal(enabled.page_validators, null);
  assert.equal(enabled.last_error, null);
  assert.equal(enabled.last_error_at, null);
  assert.equal(enabled.backoff_until, null);
  assert.equal(enabled.consecutive_failures, 0);

  assert.equal((await repositories.setWatch(OWNER, row.id, true))?.watch_activated_at, enabled.watch_activated_at, 'enabling again keeps the start');
  await db('contributor_review_repositories').where({ id: row.id }).update({ last_error: 'kept' });
  const disabled = await repositories.setWatch(OWNER, row.id, false);
  assert.equal(isEnabled(disabled?.watch_enabled), false);
  assert.equal(disabled?.last_error, 'kept', 'disabling keeps the scan history');
  assert.equal(await repositories.setWatch('2002', row.id, true), null);
});

test('recordScanCompleted ignores a scan that raced a watch restart', async () => {
  const scanned = await watching();
  await db('contributor_review_repositories').where({ id: scanned.id }).update({ watch_activated_at: RESTARTED, checkpoint: RESTARTED });

  await repositories.recordScanCompleted(scanned, { checkpoint: LATER, pageValidators: null, notBefore: null });
  const current = await read(scanned.id);
  assert.equal(current.checkpoint, RESTARTED);
  assert.equal(current.last_scan_completed_at, null);

  await db('contributor_review_repositories').where({ id: scanned.id }).update({ last_error: 'old', consecutive_failures: 2 });
  await repositories.recordScanCompleted(current, { checkpoint: LATER, pageValidators: '{}', notBefore: BACKOFF });
  const completed = await read(scanned.id);
  assert.equal(completed.checkpoint, LATER);
  assert.equal(completed.page_validators, '{}');
  assert.equal(completed.backoff_until, BACKOFF);
  assert.equal(completed.last_error, null);
  assert.equal(completed.consecutive_failures, 0);
  assert.ok(completed.last_scan_completed_at);

  await repositories.setWatch(OWNER, scanned.id, false);
  await repositories.recordScanCompleted(completed, { checkpoint: BACKOFF, pageValidators: null, notBefore: null });
  assert.equal((await read(scanned.id)).checkpoint, LATER, 'a disabled watch keeps its checkpoint');
});

test('recordScanFailed keeps the checkpoint, counts failures, and bounds the message', async () => {
  const row = await watching();
  await repositories.recordScanFailed(row, 'GitHub did not answer.', LATER);
  await repositories.recordScanFailed(row, 'e'.repeat(1500), BACKOFF);
  const failed = await read(row.id);
  assert.equal(failed.checkpoint, row.checkpoint);
  assert.equal(failed.consecutive_failures, 2, 'counted in SQL, not from the caller’s copy of the row');
  assert.equal(failed.last_error?.length, 1000);
  assert.equal(failed.backoff_until, BACKOFF);
  assert.ok(failed.last_error_at);
});

test('recordRejection keeps the ten newest refusals, one per comment', async () => {
  const row = await watching();
  for (let id = 1; id <= 12; id += 1) await repositories.recordRejection(row.id, rejection(String(id)));
  assert.deepEqual(rejectionsOf(await read(row.id)).map(entry => entry.commentId), ['12', '11', '10', '9', '8', '7', '6', '5', '4', '3']);

  await repositories.recordRejection(row.id, rejection('5', 'EDITED_BY_ANOTHER_ACCOUNT'));
  const latest = rejectionsOf(await read(row.id));
  assert.deepEqual(latest.map(entry => entry.commentId), ['5', '12', '11', '10', '9', '8', '7', '6', '4', '3']);
  assert.equal(latest[0]?.code, 'EDITED_BY_ANOTHER_ACCOUNT');
});
