import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import knex from 'knex';
import type { RedisClientType } from 'redis';
import { closeConnection } from '@propr/core';
import { ContributorRepositoryStore } from '../contributorReviews/repositories.js';
import { McpOAuthProvider } from '../mcp/oauth.js';
import { McpPolicy, type McpPrincipal } from '../mcp/policy.js';
import { McpStore } from '../mcp/store.js';
import { createToolCatalog, executeTool, type ToolDeps } from '../mcp/tools.js';
import { HEAD_SHA, OWNER, OWNER_LOGIN, REPO_ID, REPO_NAME } from './contributorReviewHarness.js';

after(async () => closeConnection());

test('contributor reviews need the contribute scope and the allowlist, and grant nothing to other write tools', async () => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  try {
    await db.migrate.latest({ directory: fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url)) });
    await new ContributorRepositoryStore(db).add(OWNER, { repositoryId: REPO_ID, fullName: REPO_NAME });
    const config = { origin: 'https://instance.example', resource: 'https://instance.example/api/mcp', instanceId: 'consent-instance', encryptionKey: randomBytes(32) };
    const policy = new McpPolicy(new McpOAuthProvider(new McpStore(db, config.encryptionKey), config), config, undefined, new ContributorRepositoryStore(db));
    const deps: ToolDeps = { db, policy, redisClient: {} as RedisClientType, taskQueue: {} as never, runtimeBuildQueue: {} as never };
    const catalog = createToolCatalog(deps);
    // GitHub's answers by repository name: REPO_NAME was renamed, and upstream/other is a different repository.
    const ids: Record<string, string> = { 'upstream/renamed': REPO_ID, 'upstream/other': '999999' };
    const github = { request: async (_route: string, { owner, repo }: { owner: string; repo: string }) => {
      const id = ids[`${owner}/${repo}`];
      if (!id) throw new Error('Not Found');
      return { data: { id: Number(id) } };
    } };
    const call = (name: string, args: Record<string, unknown>, scopes: string[]) => {
      const tool = catalog.find(candidate => candidate.name === name);
      assert.ok(tool, name);
      const principal = {
        user: { id: OWNER, login: OWNER_LOGIN },
        authorization: { role: 'admin', source: 'local', permissions: ['instance.manage_settings'] },
        scopes,
        grant: { id: 'grant', ownerId: OWNER, scopes, repositories: [] },
        github,
      } as unknown as McpPrincipal;
      return executeTool(tool, args, principal, deps);
    };
    const review = (repository: string, idempotencyKey = 'consent-key-1') => ({ idempotencyKey, repository, pullRequest: 7, expectedHead: HEAD_SHA, publish: false });

    await assert.rejects(call('review_external_pull_request', review(REPO_NAME), ['read', 'execute', 'review']), { code: 'INSUFFICIENT_SCOPE' });
    await assert.rejects(call('review_external_pull_request', review('upstream/renamed'), ['read', 'execute', 'review']), { code: 'INSUFFICIENT_SCOPE' });
    await assert.rejects(call('review_external_pull_request', review('upstream/other'), ['contribute']), { code: 'REPOSITORY_FORBIDDEN' });
    await assert.rejects(call('review_external_pull_request', review('upstream/missing'), ['contribute']), { code: 'REPOSITORY_FORBIDDEN' });
    // Past the MCP gate, admission answers for the account, which has not turned the feature on.
    // A listed repository passes under its stored name and, through its GitHub ID, under a new one.
    for (const [repository, key] of [[REPO_NAME, 'consent-key-1'], ['upstream/renamed', 'consent-key-3']]) {
      const admitted = await call('review_external_pull_request', review(repository, key), ['contribute']) as unknown as { data: { result: { error: { code: string } } } };
      assert.equal(admitted.data.result.error.code, 'FEATURE_DISABLED');
    }

    const comment = { idempotencyKey: 'consent-key-2', repository: REPO_NAME, pullRequest: 7, message: 'Looks good.' };
    await assert.rejects(call('comment_on_pull_request', comment, ['contribute']), { code: 'INSUFFICIENT_SCOPE' });
    await assert.rejects(call('comment_on_pull_request', comment, ['contribute', 'execute']), { code: 'REPOSITORY_FORBIDDEN' });
  } finally {
    await db.destroy();
  }
});
