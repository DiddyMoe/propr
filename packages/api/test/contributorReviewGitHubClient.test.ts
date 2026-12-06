import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import { ContributorGitHub, GitHubRequestError, retryDelayFromHeaders } from '../contributorReviews/githubClient.js';
import { fakeFetch, jsonResponse, TOKEN } from './contributorReviewHarness.js';

// The shared harness loads @propr/core, which opens its database connection.
after(async () => closeConnection());

const NOW = Date.parse('2026-12-06T12:00:00.000Z');

async function requestError(promise: Promise<unknown>): Promise<GitHubRequestError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof GitHubRequestError, String(error));
    return error;
  }
  assert.fail('expected a GitHubRequestError');
}

test('retryDelayFromHeaders reads Retry-After seconds or the rate-limit reset', () => {
  assert.equal(retryDelayFromHeaders(new Headers({ 'retry-after': '30' }), NOW), 30_000);
  assert.equal(retryDelayFromHeaders(new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 + 45) }), NOW), 45_000);
  assert.equal(retryDelayFromHeaders(new Headers({ 'x-ratelimit-remaining': '12', 'x-ratelimit-reset': String(NOW / 1000 + 45) }), NOW), null);
  assert.equal(retryDelayFromHeaders(new Headers({ 'retry-after': 'soon' }), NOW), null);
  assert.equal(retryDelayFromHeaders(new Headers(), NOW), null);
});

test('ambiguous covers no response, server errors, and unreadable successes, not client errors', () => {
  for (const status of [0, 200, 201, 500, 502, 503]) assert.equal(new GitHubRequestError(status, 'POST', '/x').ambiguous, true, String(status));
  for (const status of [304, 400, 401, 403, 404, 409, 422, 429]) assert.equal(new GitHubRequestError(status, 'POST', '/x').ambiguous, false, String(status));
});

test('requests carry the credential, refuse redirects, and set a timeout', async () => {
  const gh = fakeFetch(() => jsonResponse({ ok: true }));
  const result = await new ContributorGitHub(TOKEN, gh.fetchImpl).post('/repos/upstream/project/pulls/7/reviews', { event: 'COMMENT' });
  assert.deepEqual(result.body, { ok: true });
  const [call] = gh.calls;
  assert.equal(call?.url, 'https://api.github.com/repos/upstream/project/pulls/7/reviews');
  assert.equal(call?.method, 'POST');
  assert.equal(call?.init?.redirect, 'error');
  assert.ok(call?.init?.signal instanceof AbortSignal);
  assert.equal(call?.headers.get('authorization'), `Bearer ${TOKEN}`);
  assert.equal(call?.headers.get('content-type'), 'application/json');
  assert.deepEqual(call?.body, { event: 'COMMENT' });
});

test('a refused status throws with pacing, and accepted statuses return', async () => {
  const gh = fakeFetch(call => (call.url.endsWith('/missing')
    ? new Response('{"message":"Not Found"}', { status: 404 })
    : new Response(`rate limited for ${TOKEN}`, { status: 403, headers: { 'retry-after': '7' } })));
  const github = new ContributorGitHub(TOKEN, gh.fetchImpl);

  const missing = await github.get('/missing', { accept: [404] });
  assert.equal(missing.status, 404);

  const error = await requestError(github.get('/repos/upstream/project?per_page=1&access_token=leak'));
  assert.equal(error.status, 403);
  assert.equal(error.retryAfterMs, 7_000);
  assert.equal(error.ambiguous, false);
  assert.equal(error.message, 'GitHub GET /repos/upstream/project failed (HTTP 403)', 'no query string, token, or response text');
});

test('a success whose body is not JSON is an ambiguous failure', async () => {
  const gh = fakeFetch(() => new Response('<html>gateway</html>', { status: 201 }));
  const error = await requestError(new ContributorGitHub(TOKEN, gh.fetchImpl).post('/repos/upstream/project/issues/7/comments', { body: 'x' }));
  assert.equal(error.status, 201);
  assert.equal(error.ambiguous, true);
  assert.ok(!error.message.includes(TOKEN));
});

test('a network failure is status 0 and never names the token', async () => {
  const fetchImpl: typeof fetch = async () => { throw new TypeError(`connect ECONNREFUSED for ${TOKEN}`); };
  const error = await requestError(new ContributorGitHub(TOKEN, fetchImpl).get('/user'));
  assert.equal(error.status, 0);
  assert.equal(error.ambiguous, true);
  assert.equal(error.message, 'GitHub GET /user failed (HTTP 0)');
});

test('graphql returns data and throws on GraphQL errors or an empty body', async () => {
  const answers = [
    jsonResponse({ data: { node: { id: 'IC_1' } } }),
    jsonResponse({ data: null, errors: [{ message: `Could not resolve to a node for ${TOKEN}` }] }),
    new Response('', { status: 200 }),
  ];
  const gh = fakeFetch(() => answers.shift());
  const github = new ContributorGitHub(TOKEN, gh.fetchImpl);
  assert.deepEqual(await github.graphql('query { node }', { id: 'IC_1' }), { node: { id: 'IC_1' } });
  assert.deepEqual(gh.calls[0]?.body, { query: 'query { node }', variables: { id: 'IC_1' } });

  const errored = await requestError(github.graphql('query { node }', { id: 'IC_2' }));
  assert.equal(errored.message, 'GitHub POST /graphql failed (HTTP 200)');
  await requestError(github.graphql('query { node }', { id: 'IC_3' }));
});
