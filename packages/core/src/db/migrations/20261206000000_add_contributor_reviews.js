/**
 * Contributor reviews: ProPR reviews the connected contributor's own open pull
 * requests on public upstream repositories and publishes as that contributor.
 *
 * - `contributor_review_accounts` holds one row per instance user: the feature
 *   switch, defaults, and the dedicated contributor credential. Token material is
 *   encrypted by the application before it reaches SQLite.
 * - `contributor_review_repositories` is the owner's allowlist of upstream
 *   repositories and the comment-command watch state for each.
 * - `contributor_review_requests` is one durable review request. Rows are kept as
 *   compact tombstones; `(owner_id, source_key)` deduplicates both MCP
 *   idempotency keys and accepted source comments.
 * - `contributor_review_publications` records each publication attempt so a lost
 *   GitHub response is reconciled instead of re-posted.
 */
export async function up(knex) {
  if (!(await knex.schema.hasTable('contributor_review_accounts'))) {
    await knex.schema.createTable('contributor_review_accounts', table => {
      table.text('owner_id').primary();
      table.boolean('enabled').notNullable().defaultTo(false);
      table.string('default_model', 255).nullable();
      table.string('default_format', 16).notNullable().defaultTo('inline');
      table.text('credential_github_user_id').nullable();
      table.string('credential_login', 255).nullable();
      table.text('credential_token_encrypted').nullable();
      table.text('credential_scopes').nullable();
      table.integer('credential_revision').notNullable().defaultTo(0);
      table.string('credential_status', 32).notNullable().defaultTo('missing');
      table.string('credential_status_reason', 255).nullable();
      table.timestamp('credential_expires_at').nullable();
      table.timestamp('credential_verified_at').nullable();
      table.timestamp('created_at').defaultTo(knex.fn.now()).notNullable();
      table.timestamp('updated_at').defaultTo(knex.fn.now()).notNullable();
    });
  }
  if (!(await knex.schema.hasTable('contributor_review_repositories'))) {
    await knex.schema.createTable('contributor_review_repositories', table => {
      table.uuid('id').primary();
      table.text('owner_id').notNullable();
      table.text('repository_id').notNullable();
      table.string('full_name', 255).notNullable();
      table.boolean('watch_enabled').notNullable().defaultTo(false);
      table.timestamp('watch_activated_at').nullable();
      table.timestamp('checkpoint').nullable();
      table.text('page_validators').nullable();
      table.timestamp('last_scan_started_at').nullable();
      table.timestamp('last_scan_completed_at').nullable();
      table.text('last_error').nullable();
      table.timestamp('last_error_at').nullable();
      table.timestamp('backoff_until').nullable();
      table.integer('consecutive_failures').notNullable().defaultTo(0);
      table.text('recent_rejections').nullable();
      table.timestamp('created_at').defaultTo(knex.fn.now()).notNullable();
      table.timestamp('updated_at').defaultTo(knex.fn.now()).notNullable();
      table.unique(['owner_id', 'repository_id']);
      table.index(['watch_enabled']);
    });
  }
  if (!(await knex.schema.hasTable('contributor_review_requests'))) {
    await knex.schema.createTable('contributor_review_requests', table => {
      table.uuid('id').primary();
      table.text('owner_id').notNullable();
      table.string('source', 16).notNullable();
      table.string('source_key', 255).notNullable();
      table.string('input_hash', 64).nullable();
      table.text('mcp_operation_id').nullable();
      table.text('source_comment_id').nullable();
      table.text('source_comment_node_id').nullable();
      table.text('source_comment_url').nullable();
      table.timestamp('source_comment_created_at').nullable();
      table.text('credential_github_user_id').notNullable();
      table.integer('credential_revision').notNullable();
      table.text('repository_id').notNullable();
      table.string('repository', 255).notNullable();
      table.integer('pull_number').notNullable();
      table.text('pull_id').notNullable();
      table.text('pr_author_id').notNullable();
      table.string('head_sha', 64).notNullable();
      table.string('base_sha', 64).notNullable();
      table.string('base_ref', 255).notNullable();
      table.string('head_repository', 255).nullable();
      table.string('agent_alias', 255).notNullable();
      table.string('model', 255).notNullable();
      table.string('model_requested', 255).nullable();
      table.string('format', 16).notNullable();
      table.text('instruction').nullable();
      table.boolean('publish').notNullable();
      table.string('state', 32).notNullable();
      table.string('error_code', 64).nullable();
      table.text('error_message').nullable();
      table.string('claim_token', 64).nullable();
      table.timestamp('claimed_at').nullable();
      table.integer('analysis_attempts').notNullable().defaultTo(0);
      table.integer('retry_count').notNullable().defaultTo(0);
      table.text('analysis_json').nullable();
      table.text('coverage_json').nullable();
      table.text('publication_url').nullable();
      table.timestamp('enqueued_at').nullable();
      table.timestamp('started_at').nullable();
      table.timestamp('analyzed_at').nullable();
      table.timestamp('completed_at').nullable();
      table.timestamp('cancelled_at').nullable();
      table.timestamp('created_at').defaultTo(knex.fn.now()).notNullable();
      table.timestamp('updated_at').defaultTo(knex.fn.now()).notNullable();
      table.unique(['owner_id', 'source_key']);
      table.index(['owner_id', 'created_at']);
      table.index(['state']);
    });
  }
  if (!(await knex.schema.hasTable('contributor_review_publications'))) {
    await knex.schema.createTable('contributor_review_publications', table => {
      table.uuid('id').primary();
      table.uuid('request_id').notNullable().references('id').inTable('contributor_review_requests').onDelete('CASCADE');
      table.integer('attempt').notNullable();
      table.string('format', 16).notNullable();
      table.text('publisher_github_user_id').notNullable();
      table.string('commit_id', 64).notNullable();
      table.text('marker').notNullable();
      table.text('payload_json').notNullable();
      table.string('payload_hash', 64).notNullable();
      table.string('state', 32).notNullable();
      table.text('github_id').nullable();
      table.text('github_url').nullable();
      table.text('inline_comment_ids').nullable();
      table.string('error_code', 64).nullable();
      table.text('error_message').nullable();
      table.timestamp('created_at').defaultTo(knex.fn.now()).notNullable();
      table.timestamp('updated_at').defaultTo(knex.fn.now()).notNullable();
      table.unique(['request_id', 'attempt']);
    });
  }
}

export async function down(knex) {
  await knex.schema.dropTableIfExists('contributor_review_publications');
  await knex.schema.dropTableIfExists('contributor_review_requests');
  await knex.schema.dropTableIfExists('contributor_review_repositories');
  await knex.schema.dropTableIfExists('contributor_review_accounts');
}
