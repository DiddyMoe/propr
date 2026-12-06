import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import express, { type RequestHandler } from 'express';
import type { Knex } from 'knex';
import { closeConnection } from '@propr/core';
import { ContributorCredentialStore } from '../contributorReviews/credentialStore.js';
import { ContributorReviewRecords } from '../contributorReviews/records.js';
import { ContributorReviewError } from '../contributorReviews/types.js';
import { createContributorReviewRoutes } from '../routes/contributorReviewRoutes.js';
import { createContributorDatabase, ENV, fakeFetch, jsonResponse, newRequest, OWNER, OWNER_LOGIN, TOKEN } from './contributorReviewHarness.js';

const OTHER_OWNER = '5151';

let database: Knex;
let records: ContributorReviewRecords;
let server: ReturnType<express.Express['listen']>;
let origin: string;

before(async () => {
  database = await createContributorDatabase();
  records = new ContributorReviewRecords(database);
  const github = fakeFetch(call => (call.url === 'https://api.github.com/user'
    ? jsonResponse({ id: Number(OWNER), login: OWNER_LOGIN }, { headers: { 'x-oauth-scopes': 'public_repo' } })
    : undefined));
  const routes = createContributorReviewRoutes({
    credentials: new ContributorCredentialStore(database, ENV, github.fetchImpl),
    records,
    reviewers: {
      resolve: async requested => {
        if (requested !== 'opus') throw new ContributorReviewError('UNKNOWN_MODEL', 'Unknown model.', 400);
        return { agentAlias: 'claude', model: 'claude-opus-5-5', agentType: 'claude' };
      },
      list: async () => [],
    },
  });

  const app = express();
  app.use(express.json());
  const signIn: RequestHandler = (req, _res, next) => {
    req.user = { id: req.header('x-test-user') } as Express.User;
    next();
  };
  app.use(signIn);
  app.put('/account', routes.updateAccount);
  app.put('/credential', routes.connectCredential);
  app.get('/requests', routes.listRequests);
  app.get('/requests/:id', routes.getRequest);
  app.post('/requests/:id/cancel', routes.cancelRequest);
  app.post('/requests/:id/retry', routes.retryRequest);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await database.destroy();
  await closeConnection();
});

async function call(method: string, path: string, options: { user?: string; body?: unknown } = {}) {
  const response = await fetch(`${origin}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': options.user ?? OWNER },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  return { status: response.status, text, body: text ? JSON.parse(text) as Record<string, unknown> : null };
}

test('the token is accepted only by its owner and never comes back in a response', async () => {
  const connected = await call('PUT', '/credential', { body: { token: TOKEN } });
  assert.equal(connected.status, 200);
  assert.ok(!connected.text.includes(TOKEN));

  const mismatch = await call('PUT', '/credential', { user: OTHER_OWNER, body: { token: TOKEN } });
  assert.equal(mismatch.body?.code, 'CREDENTIAL_IDENTITY_MISMATCH');
  assert.ok(!mismatch.text.includes(TOKEN));

  const misplaced = await call('PUT', '/account', { body: { token: TOKEN } });
  assert.equal(misplaced.body?.code, 'INVALID_INPUT');
  assert.ok(!misplaced.text.includes(TOKEN));
});

test('a default reviewer is resolved when saved and an unknown model is refused', async () => {
  const saved = await call('PUT', '/account', { body: { defaultModel: 'opus' } });
  assert.equal((saved.body?.account as { defaultModel: string }).defaultModel, 'claude:claude-opus-5-5');

  const unknown = await call('PUT', '/account', { body: { defaultModel: 'gpt-1' } });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body?.code, 'UNKNOWN_MODEL');
});

test('review requests are visible to and changed by their owner only', async () => {
  const request = newRequest();
  await records.insert(request);

  for (const [method, path] of [['GET', `/requests/${request.id}`], ['POST', `/requests/${request.id}/cancel`], ['POST', `/requests/${request.id}/retry`]] as const) {
    const response = await call(method, path, { user: OTHER_OWNER });
    assert.equal(response.status, 404, `${method} ${path}`);
  }
  assert.deepEqual((await call('GET', '/requests', { user: OTHER_OWNER })).body, { reviews: [] });
  assert.deepEqual(((await call('GET', '/requests?state=queued')).body?.reviews as { id: string }[]).map(review => review.id), [request.id]);
  assert.equal((await records.get(request.id))?.state, 'queued');
});
