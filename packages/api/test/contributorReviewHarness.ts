import knex, { type Knex } from 'knex';
import { up as contributorReviewsMigration } from '../../core/src/db/migrations/20261206000000_add_contributor_reviews.js';
import { up as instanceMembersMigration } from '../../core/src/db/migrations/20260730000000_create_instance_members.js';
import { encryptToken } from '../githubUserGrantCrypto.js';
import { CONTRIBUTOR_CREDENTIAL_CONTEXT } from '../contributorReviews/credentialStore.js';
import type { NewContributorRequest } from '../contributorReviews/records.js';
import type { ContributorAccountRow } from '../contributorReviews/types.js';

/** Shared fixture for the contributor-review store, watch, and admission tests. */

export const OWNER = '1001';
export const OWNER_LOGIN = 'contrib-tester';
export const REPO_ID = '555';
export const REPO_NAME = 'upstream/project';
export const TOKEN = `ghp_${'a1B2'.repeat(9)}`;
export const HEAD_SHA = 'a'.repeat(40);
export const BASE_SHA = 'b'.repeat(40);
/** Passed to the credential store instead of process.env. */
export const ENV: NodeJS.ProcessEnv = { PROPR_CREDENTIAL_ENCRYPTION_KEY: 'contributor-review-test-key' };

/** In-memory SQLite with the contributor-review tables and instance roles. */
export async function createContributorDatabase(): Promise<Knex> {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await instanceMembersMigration(database);
  await contributorReviewsMigration(database);
  return database;
}

/** An enabled account whose active credential belongs to OWNER at revision 3. */
export async function seedAccount(database: Knex, overrides: Partial<ContributorAccountRow> = {}): Promise<void> {
  const now = new Date().toISOString();
  await database('contributor_review_accounts').insert({
    owner_id: OWNER,
    enabled: true,
    default_model: null,
    default_format: 'inline',
    credential_github_user_id: OWNER,
    credential_login: OWNER_LOGIN,
    credential_token_encrypted: encryptToken(TOKEN, ENV, CONTRIBUTOR_CREDENTIAL_CONTEXT),
    credential_scopes: 'public_repo',
    credential_revision: 3,
    credential_status: 'active',
    created_at: now,
    updated_at: now,
    ...overrides,
  });
}

let requestCounter = 0;

/** A frozen request as admission would store it; override what a test cares about. */
export function newRequest(overrides: Partial<NewContributorRequest> = {}): NewContributorRequest {
  requestCounter += 1;
  return {
    id: `00000000-0000-4000-8000-${String(requestCounter).padStart(12, '0')}`,
    owner_id: OWNER,
    source: 'mcp',
    source_key: `mcp:key-${requestCounter}`,
    input_hash: null,
    mcp_operation_id: null,
    source_comment_id: null,
    source_comment_node_id: null,
    source_comment_url: null,
    source_comment_created_at: null,
    credential_github_user_id: OWNER,
    credential_revision: 3,
    repository_id: REPO_ID,
    repository: REPO_NAME,
    pull_number: 7,
    pull_id: '9007',
    pr_author_id: OWNER,
    head_sha: HEAD_SHA,
    base_sha: BASE_SHA,
    base_ref: 'main',
    head_repository: 'contrib-tester/project',
    agent_alias: 'claude',
    model: 'opus',
    model_requested: 'opus',
    format: 'inline',
    instruction: null,
    publish: true,
    ...overrides,
  };
}

export interface FetchCall {
  method: string;
  url: string;
  headers: Headers;
  body: unknown;
  init: RequestInit | undefined;
}

/**
 * A fetch double that records every call and answers through `handler`. A
 * handler that returns undefined answers 599, so an unexpected request fails
 * the test's assertions instead of reaching the network.
 */
export function fakeFetch(handler: (call: FetchCall) => Response | undefined | Promise<Response | undefined>): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call: FetchCall = {
      method: init?.method ?? 'GET',
      url: input instanceof Request ? input.url : String(input),
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : null,
      init,
    };
    calls.push(call);
    return (await handler(call)) ?? new Response('unexpected request', { status: 599 });
  };
  return { fetchImpl, calls };
}

export function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}
