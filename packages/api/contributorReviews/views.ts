import { type ContributorRequestRow, type ContributorReviewFormat, type ContributorReviewState, isEnabled, toIso } from './types.js';

/** A contributor review request as the owner sees it in MCP, REST, and Settings. */
export interface ContributorReviewView {
  id: string;
  state: ContributorReviewState;
  source: 'mcp' | 'comment';
  repository: string;
  repositoryId: string;
  pullNumber: number;
  pullUrl: string;
  headSha: string;
  baseSha: string;
  baseRef: string;
  reviewer: { agentAlias: string; model: string; requested: string | null };
  format: ContributorReviewFormat;
  publish: boolean;
  instruction: string | null;
  error: { code: string; message: string } | null;
  publicationUrl: string | null;
  sourceCommentUrl: string | null;
  retryCount: number;
  createdAt: string | null;
  startedAt: string | null;
  analyzedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
}

/**
 * The stored result: the model's findings (untrusted text) and what part of the
 * pull request the reviewer was shown.
 */
export interface ContributorReviewDetail extends ContributorReviewView {
  analysis: unknown;
  coverage: unknown;
}

function parseStored(value: string | null): unknown {
  return value ? JSON.parse(value) : null;
}

export function projectRequest(row: ContributorRequestRow): ContributorReviewView {
  return {
    id: row.id,
    state: row.state,
    source: row.source,
    repository: row.repository,
    repositoryId: row.repository_id,
    pullNumber: row.pull_number,
    pullUrl: `https://github.com/${row.repository}/pull/${row.pull_number}`,
    headSha: row.head_sha,
    baseSha: row.base_sha,
    baseRef: row.base_ref,
    reviewer: { agentAlias: row.agent_alias, model: row.model, requested: row.model_requested },
    format: row.format,
    publish: isEnabled(row.publish),
    instruction: row.instruction,
    error: row.error_code ? { code: row.error_code, message: row.error_message ?? '' } : null,
    publicationUrl: row.publication_url,
    sourceCommentUrl: row.source_comment_url,
    retryCount: row.retry_count,
    createdAt: toIso(row.created_at),
    startedAt: toIso(row.started_at),
    analyzedAt: toIso(row.analyzed_at),
    completedAt: toIso(row.completed_at),
    cancelledAt: toIso(row.cancelled_at),
  };
}

export function projectRequestDetail(row: ContributorRequestRow): ContributorReviewDetail {
  return { ...projectRequest(row), analysis: parseStored(row.analysis_json), coverage: parseStored(row.coverage_json) };
}

/** Link to the request in Settings, where the owner reads status and the stored result. */
export function contributorReviewStatusPath(id: string): string {
  return `/settings?tab=integrations&contributorReview=${encodeURIComponent(id)}`;
}
