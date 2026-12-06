/**
 * Contributor reviews: ProPR reviews the connected contributor's own open pull
 * requests on allowlisted public upstream repositories and publishes the result
 * as that contributor, through a dedicated credential.
 */

export const CONTRIBUTOR_REVIEW_FORMATS = ['inline', 'summary'] as const;
export type ContributorReviewFormat = typeof CONTRIBUTOR_REVIEW_FORMATS[number];

/** Bound on focus instructions from either request interface. */
export const MAX_INSTRUCTION_CHARS = 2000;

export const CONTRIBUTOR_REVIEW_STATES = [
  'queued',
  'running',
  'analyzed',
  'publishing',
  'published',
  'preview_complete',
  'stale',
  'interrupted',
  'failed',
  'cancelled',
  'publication_uncertain',
] as const;
export type ContributorReviewState = typeof CONTRIBUTOR_REVIEW_STATES[number];

export type CredentialStatus = 'missing' | 'active' | 'expired' | 'invalid' | 'revoked' | 'disconnected';

export interface ContributorAccountRow {
  owner_id: string;
  enabled: number | boolean;
  default_model: string | null;
  default_format: string;
  credential_github_user_id: string | null;
  credential_login: string | null;
  credential_token_encrypted: string | null;
  credential_scopes: string | null;
  credential_revision: number;
  credential_status: CredentialStatus;
  credential_status_reason: string | null;
  credential_expires_at: string | number | null;
  credential_verified_at: string | number | null;
  created_at: string | number;
  updated_at: string | number;
}

export interface ContributorRepositoryRow {
  id: string;
  owner_id: string;
  repository_id: string;
  full_name: string;
  watch_enabled: number | boolean;
  watch_activated_at: string | number | null;
  checkpoint: string | number | null;
  page_validators: string | null;
  last_scan_started_at: string | number | null;
  last_scan_completed_at: string | number | null;
  last_error: string | null;
  last_error_at: string | number | null;
  backoff_until: string | number | null;
  consecutive_failures: number;
  /** JSON array of the latest refused commands, newest first; see ContributorCommandRejection. */
  recent_rejections: string | null;
  created_at: string | number;
  updated_at: string | number;
}

export interface ContributorRequestRow {
  id: string;
  owner_id: string;
  source: 'mcp' | 'comment';
  source_key: string;
  input_hash: string | null;
  mcp_operation_id: string | null;
  source_comment_id: string | null;
  source_comment_node_id: string | null;
  source_comment_url: string | null;
  source_comment_created_at: string | number | null;
  credential_github_user_id: string;
  credential_revision: number;
  repository_id: string;
  repository: string;
  pull_number: number;
  pull_id: string;
  pr_author_id: string;
  head_sha: string;
  base_sha: string;
  /** Base branch at acceptance; retargeting the PR changes the reviewed diff. */
  base_ref: string;
  head_repository: string | null;
  agent_alias: string;
  model: string;
  model_requested: string | null;
  format: ContributorReviewFormat;
  instruction: string | null;
  publish: number | boolean;
  state: ContributorReviewState;
  error_code: string | null;
  error_message: string | null;
  claim_token: string | null;
  claimed_at: string | number | null;
  analysis_attempts: number;
  /** Explicit owner retries; part of the queue job ID so each retry is a new job. */
  retry_count: number;
  analysis_json: string | null;
  coverage_json: string | null;
  publication_url: string | null;
  enqueued_at: string | number | null;
  started_at: string | number | null;
  analyzed_at: string | number | null;
  completed_at: string | number | null;
  cancelled_at: string | number | null;
  created_at: string | number;
  updated_at: string | number;
}

export type PublicationState = 'pending' | 'published' | 'failed' | 'uncertain';

export interface ContributorPublicationRow {
  id: string;
  request_id: string;
  attempt: number;
  format: ContributorReviewFormat;
  publisher_github_user_id: string;
  commit_id: string;
  marker: string;
  payload_json: string;
  payload_hash: string;
  state: PublicationState;
  github_id: string | null;
  github_url: string | null;
  inline_comment_ids: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string | number;
  updated_at: string | number;
}

/**
 * A request-level failure with an actionable message. Messages are written by
 * ProPR, never copied from GitHub or model output, so callers may show them.
 */
export class ContributorReviewError extends Error {
  /** The target changed after acceptance (new head, closed, retargeted); the request ends `stale`, not `failed`. */
  public readonly stale: boolean;

  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    options: { cause?: unknown; stale?: boolean } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'ContributorReviewError';
    this.stale = options.stale ?? false;
  }
}

export function isEnabled(value: number | boolean | null | undefined): boolean {
  return value === true || value === 1;
}

/**
 * SQLite returns timestamps as written: epoch milliseconds, ISO strings from this
 * module, or `CURRENT_TIMESTAMP` defaults (`YYYY-MM-DD HH:MM:SS`, UTC without a
 * zone, which `Date` would otherwise read as local time).
 */
export function toIso(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  let date: Date;
  if (typeof value === 'number' || /^\d+$/.test(value)) date = new Date(Number(value));
  else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) date = new Date(`${value.replace(' ', 'T')}Z`);
  else date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export const nowIso = (): string => new Date().toISOString();

export function toMillis(value: string | number | null | undefined): number | null {
  const iso = toIso(value);
  return iso === null ? null : Date.parse(iso);
}
