import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, test } from 'node:test';
import type { Knex } from 'knex';
import { closeConnection } from '@propr/core';
import { ContributorReviewRecords } from '../contributorReviews/records.js';
import type { ContributorRequestRow } from '../contributorReviews/types.js';
import { createContributorDatabase, HEAD_SHA, newRequest, OWNER } from './contributorReviewHarness.js';

after(async () => closeConnection());

const EARLIER = '2026-12-06T09:00:00.000Z';
const OLD = '2026-12-06T10:00:00.000Z';
const CUTOFF = '2026-12-06T11:00:00.000Z';
const RECENT = '2026-12-06T11:30:00.000Z';

let db: Knex;
let records: ContributorReviewRecords;

beforeEach(async () => {
  db = await createContributorDatabase();
  records = new ContributorReviewRecords(db);
});

afterEach(async () => db.destroy());

/** Inserts a request, then forces the columns a test starts from. */
async function stored(columns: Partial<ContributorRequestRow> = {}, request = newRequest()): Promise<ContributorRequestRow> {
  await records.insert(request);
  if (Object.keys(columns).length > 0) await db('contributor_review_requests').where({ id: request.id }).update(columns);
  const row = await records.get(request.id);
  assert.ok(row);
  return row;
}

test('insert is unique per owner and source key and reports a replay', async () => {
  const first = await records.insert(newRequest({ source_key: 'mcp:same' }));
  assert.equal(first.created, true);
  assert.equal(first.row.state, 'queued');

  const replay = await records.insert(newRequest({ source_key: 'mcp:same', model: 'sonnet' }));
  assert.equal(replay.created, false);
  assert.equal(replay.row.id, first.row.id);
  assert.equal(replay.row.model, 'opus', 'the first request is kept as stored');

  const otherOwner = await records.insert(newRequest({ owner_id: '2002', source_key: 'mcp:same' }));
  assert.equal(otherOwner.created, true);
  assert.equal((await db('contributor_review_requests').select('id')).length, 2);
});

test('listUnqueued returns queued and analyzed requests never queued before the cutoff', async () => {
  const queued = await stored({ created_at: OLD, updated_at: OLD });
  const analyzed = await stored({ state: 'analyzed', created_at: EARLIER, updated_at: OLD });
  await stored({ state: 'running', updated_at: OLD });
  await stored({ state: 'failed', updated_at: OLD });
  await stored({ enqueued_at: OLD, updated_at: OLD });
  await stored({ updated_at: RECENT });

  assert.deepEqual((await records.listUnqueued(CUTOFF)).map(row => row.id), [analyzed.id, queued.id]);

  await records.markEnqueued(queued.id);
  assert.deepEqual((await records.listUnqueued(CUTOFF)).map(row => row.id), [analyzed.id], 'an enqueued request is never listed again');
});

test('claimAnalysis lets exactly one caller run the model', async () => {
  const row = await stored();
  const tokens = await Promise.all([records.claimAnalysis(row.id), records.claimAnalysis(row.id)]);
  const winners = tokens.filter((token): token is string => token !== null);
  assert.equal(winners.length, 1);

  const claimed = await records.get(row.id);
  assert.equal(claimed?.state, 'running');
  assert.equal(claimed?.claim_token, winners[0]);
  assert.equal(claimed?.analysis_attempts, 1);
  assert.equal(await records.claimAnalysis(row.id), null);
});

test('completeAnalysis needs the claim token and ends a preview but not a publish request', async () => {
  const publish = await stored();
  const token = await records.claimAnalysis(publish.id);
  assert.ok(token);
  assert.equal(await records.completeAnalysis(publish.id, 'another-token', '{}', '{}'), null);
  assert.equal((await records.get(publish.id))?.state, 'running');

  assert.equal(await records.completeAnalysis(publish.id, token, '{"findings":[]}', '{"files":1}'), 'analyzed');
  const analyzed = await records.get(publish.id);
  assert.equal(analyzed?.analysis_json, '{"findings":[]}');
  assert.equal(analyzed?.claim_token, null);
  assert.equal(analyzed?.completed_at, null);
  assert.equal(await records.completeAnalysis(publish.id, token, '{}', '{}'), null, 'a duplicate delivery cannot overwrite it');

  const preview = await stored({}, newRequest({ publish: false }));
  const previewToken = await records.claimAnalysis(preview.id);
  assert.ok(previewToken);
  assert.equal(await records.completeAnalysis(preview.id, previewToken, '{}', '{}'), 'preview_complete');
  assert.ok((await records.get(preview.id))?.completed_at);
});

test('endClaimed needs the claim token and bounds the stored message', async () => {
  const row = await stored();
  const token = await records.claimAnalysis(row.id);
  assert.ok(token);
  assert.equal(await records.endClaimed(row.id, 'another-token', { code: 'X', message: 'no' }), false);
  assert.equal((await records.get(row.id))?.state, 'running');

  assert.equal(await records.endClaimed(row.id, token, { code: 'AGENT_FAILED', message: 'm'.repeat(5000) }), true);
  const ended = await records.get(row.id);
  assert.equal(ended?.state, 'failed');
  assert.equal(ended?.error_code, 'AGENT_FAILED');
  assert.ok((ended?.error_message?.length ?? 0) < 5000);
  assert.equal(ended?.claim_token, null);
  assert.ok(ended?.completed_at);
  assert.equal(await records.endClaimed(row.id, token, { code: 'X', message: 'again' }), false);
});

test('expireClaims interrupts stale analyses and makes stale publications uncertain', async () => {
  const staleRun = await stored({ state: 'running', claim_token: 'run-1', claimed_at: OLD });
  const liveRun = await stored({ state: 'running', claim_token: 'run-2', claimed_at: RECENT });
  const publishing = await stored({ state: 'analyzed', analysis_json: '{}' });
  const publicationToken = await records.claimPublication(publishing.id);
  assert.ok(publicationToken);
  const attempt = await records.recordAttempt(publishing.id, publicationToken, {
    format: 'inline', publisherGitHubUserId: OWNER, commitId: HEAD_SHA, marker: 'marker', payloadJson: '{}', payloadHash: 'hash',
  });
  assert.ok(attempt);
  await db('contributor_review_requests').where({ id: publishing.id }).update({ claimed_at: OLD });

  assert.deepEqual(await records.expireClaims(CUTOFF, CUTOFF), { interrupted: 1, uncertain: 1 });

  const interrupted = await records.get(staleRun.id);
  assert.equal(interrupted?.state, 'interrupted');
  assert.equal(interrupted?.error_code, 'ANALYSIS_INTERRUPTED');
  assert.equal(interrupted?.claim_token, null);
  assert.equal((await records.get(liveRun.id))?.state, 'running');

  const uncertain = await records.get(publishing.id);
  assert.equal(uncertain?.state, 'publication_uncertain');
  assert.equal(uncertain?.claim_token, publicationToken, 'only reconciliation may resolve the attempt');
  assert.equal((await records.latestPublication(publishing.id))?.state, 'uncertain');
});

test('cancel stops unfinished work, repeats harmlessly, and refuses once publication started', async () => {
  const queued = await stored();
  const cancelled = await records.cancel(OWNER, queued.id);
  assert.equal(cancelled.state, 'cancelled');
  assert.ok(cancelled.cancelled_at);
  assert.equal((await records.cancel(OWNER, queued.id)).state, 'cancelled');

  await assert.rejects(records.cancel(OWNER, (await stored({ state: 'publishing' })).id), { code: 'PUBLICATION_IN_PROGRESS', status: 409 });
  await assert.rejects(records.cancel(OWNER, (await stored({ state: 'published' })).id), { code: 'ALREADY_FINISHED', status: 409 });
  await assert.rejects(records.cancel('2002', queued.id), { code: 'REVIEW_NOT_FOUND', status: 404 });
});

test('retry requeues analysis, or resumes at publication when the analysis is stored, without rerunning the model', async () => {
  const cases: Array<[Partial<ContributorRequestRow>, 'queued' | 'analyzed']> = [
    [{ state: 'interrupted', error_code: 'ANALYSIS_INTERRUPTED', enqueued_at: OLD }, 'queued'],
    [{ state: 'failed', analysis_json: '{}', error_code: 'PUBLISH_REFUSED', enqueued_at: OLD, completed_at: OLD }, 'analyzed'],
    [{ state: 'publication_uncertain', analysis_json: '{}', claim_token: 'publication-1' }, 'analyzed'],
  ];
  for (const [columns, expected] of cases) {
    const row = await stored(columns);
    const retried = await records.retry(OWNER, row.id);
    assert.equal(retried.state, expected, columns.state);
    assert.equal(retried.retry_count, 1);
    assert.equal(retried.enqueued_at, null, 'the recovery sweep queues it again');
    assert.equal(retried.claim_token, null);
    assert.equal(retried.error_code, null);
    if (expected === 'queued') {
      assert.ok(await records.claimAnalysis(row.id));
    } else {
      assert.equal(await records.claimAnalysis(row.id), null, 'no analysis claim is possible');
      assert.ok(await records.claimPublication(row.id));
    }
  }
});

test('retry refuses stale, cancelled, active, and other owners\' requests', async () => {
  for (const state of ['stale', 'cancelled', 'queued'] as const) {
    const row = await stored({ state });
    await assert.rejects(records.retry(OWNER, row.id), { code: 'NOT_RETRYABLE', status: 409 }, state);
  }
  await assert.rejects(records.retry('2002', (await stored({ state: 'failed' })).id), { code: 'REVIEW_NOT_FOUND', status: 404 });
});
