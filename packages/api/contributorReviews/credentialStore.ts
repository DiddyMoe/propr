import type { Knex } from 'knex';
import { db } from '@propr/core';
import { decryptToken, encryptToken } from '../githubUserGrantCrypto.js';
import { ContributorGitHub, GitHubRequestError, isRecord } from './githubClient.js';
import {
  CONTRIBUTOR_REVIEW_FORMATS,
  type ContributorAccountRow,
  type ContributorReviewFormat,
  ContributorReviewError,
  type CredentialStatus,
  isEnabled,
  nowIso,
  toIso,
  toMillis,
} from './types.js';

/** Envelope context for contributor tokens; they never decrypt as sign-in grants. */
export const CONTRIBUTOR_CREDENTIAL_CONTEXT = 'propr:contributor-credential:v1';
const ACCOUNTS = 'contributor_review_accounts';
const REQUESTS = 'contributor_review_requests';
/** Classic personal access tokens only: `public_repo` is a classic scope. */
const CLASSIC_PAT = /^ghp_[A-Za-z0-9_]{20,250}$/;
const PUBLISH_SCOPES = ['public_repo', 'repo'];
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** States whose work stops when the credential is disconnected or revoked. */
const BLOCKED_ON_DISCONNECT = ['queued', 'running', 'analyzed', 'interrupted'];

export interface VerifiedContributorToken {
  githubUserId: string;
  login: string;
  scopes: string[];
  expiresAt: string | null;
}

export interface ContributorCredential {
  token: string;
  githubUserId: string;
  login: string;
  revision: number;
}

export interface ContributorAccountView {
  enabled: boolean;
  defaultModel: string | null;
  defaultFormat: ContributorReviewFormat;
  credential: {
    status: CredentialStatus;
    reason: string | null;
    githubUserId: string | null;
    login: string | null;
    scopes: string[];
    /** True when the token carries scopes beyond `public_repo`. */
    broaderThanNeeded: boolean;
    expiresAt: string | null;
    verifiedAt: string | null;
    revision: number;
  };
}

export interface ContributorSettingsPatch {
  enabled?: boolean;
  defaultModel?: string | null;
  defaultFormat?: ContributorReviewFormat;
}

/** GitHub's `github-authentication-token-expiration` header, e.g. `2027-01-31 00:00:00 UTC`. */
function parseTokenExpiration(value: string | null): string | null {
  if (!value) return null;
  const normalized = value.trim().replace(/ UTC$/, 'Z').replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T').replace(/ ([+-]\d{4})$/, '$1');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function parseScopes(header: string | null): string[] {
  if (!header) return [];
  return [...new Set(header.split(',').map(scope => scope.trim()).filter(Boolean))].sort();
}

/**
 * Verifies a classic PAT with `GET /user`. GitHub reports the token's scopes and
 * expiry in response headers; a token without `public_repo` (or `repo`) cannot
 * publish reviews and is rejected here instead of failing at publication.
 */
export async function verifyContributorToken(token: string, fetchImpl: typeof fetch = fetch): Promise<VerifiedContributorToken> {
  const normalized = token.trim();
  if (!CLASSIC_PAT.test(normalized)) {
    throw new ContributorReviewError('UNSUPPORTED_TOKEN', 'Use a classic personal access token (it starts with ghp_) with the public_repo scope.', 400);
  }
  let result;
  try {
    result = await new ContributorGitHub(normalized, fetchImpl).get('/user');
  } catch (error) {
    if (error instanceof GitHubRequestError && error.status === 401) {
      throw new ContributorReviewError('INVALID_TOKEN', 'GitHub rejected the token. Check that it is current and was copied in full.', 400, { cause: error });
    }
    throw new ContributorReviewError('GITHUB_UNAVAILABLE', 'GitHub could not verify the token right now. Try again shortly.', 502, { cause: error });
  }
  const profile = result.body;
  if (!isRecord(profile) || typeof profile.id !== 'number' || !Number.isSafeInteger(profile.id) || typeof profile.login !== 'string' || !LOGIN.test(profile.login)) {
    throw new ContributorReviewError('GITHUB_UNAVAILABLE', 'GitHub returned an unexpected profile for the token.', 502);
  }
  const scopes = parseScopes(result.headers.get('x-oauth-scopes'));
  if (!scopes.some(scope => PUBLISH_SCOPES.includes(scope))) {
    throw new ContributorReviewError('INSUFFICIENT_SCOPE', 'The token needs the public_repo scope to publish reviews.', 400);
  }
  return {
    githubUserId: String(profile.id),
    login: profile.login,
    scopes,
    expiresAt: parseTokenExpiration(result.headers.get('github-authentication-token-expiration')),
  };
}

function projectAccount(row: ContributorAccountRow | null | undefined): ContributorAccountView {
  const scopes = row?.credential_scopes ? row.credential_scopes.split(',').filter(Boolean) : [];
  const format = CONTRIBUTOR_REVIEW_FORMATS.find(value => value === row?.default_format) ?? 'inline';
  return {
    enabled: isEnabled(row?.enabled),
    defaultModel: row?.default_model ?? null,
    defaultFormat: format,
    credential: {
      status: row?.credential_status ?? 'missing',
      reason: row?.credential_status_reason ?? null,
      githubUserId: row?.credential_github_user_id ?? null,
      login: row?.credential_login ?? null,
      scopes,
      broaderThanNeeded: scopes.some(scope => scope !== 'public_repo'),
      expiresAt: toIso(row?.credential_expires_at),
      verifiedAt: toIso(row?.credential_verified_at),
      revision: Number(row?.credential_revision ?? 0),
    },
  };
}

/**
 * The contributor's own GitHub credential, kept apart from sign-in grants so a
 * later browser login can never overwrite it and it never acts as the operator's
 * sign-in. Requests store only the verified account ID and the revision.
 */
export class ContributorCredentialStore {
  constructor(
    private readonly database: Knex = db,
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async getAccount(ownerId: string): Promise<ContributorAccountRow | null> {
    return (await this.database<ContributorAccountRow>(ACCOUNTS).where({ owner_id: ownerId }).first()) ?? null;
  }

  async view(ownerId: string): Promise<ContributorAccountView> {
    return projectAccount(await this.getAccount(ownerId));
  }

  async updateSettings(ownerId: string, patch: ContributorSettingsPatch): Promise<ContributorAccountView> {
    const changes: Record<string, unknown> = { updated_at: nowIso() };
    if (patch.enabled !== undefined) changes.enabled = patch.enabled;
    if (patch.defaultModel !== undefined) changes.default_model = patch.defaultModel?.trim() || null;
    if (patch.defaultFormat !== undefined) changes.default_format = patch.defaultFormat;
    await this.database(ACCOUNTS)
      .insert({ owner_id: ownerId, created_at: nowIso(), ...changes })
      .onConflict('owner_id')
      .merge(changes);
    return this.view(ownerId);
  }

  /**
   * Connects or rotates the credential. The token must belong to the ProPR user
   * connecting it: a different GitHub account is refused, never stored, so
   * pending work can never continue under another identity.
   */
  async connect(ownerId: string, token: string): Promise<ContributorAccountView> {
    const verified = await verifyContributorToken(token, this.fetchImpl);
    if (verified.githubUserId !== ownerId) {
      throw new ContributorReviewError('CREDENTIAL_IDENTITY_MISMATCH', `The token belongs to GitHub account ${verified.login}, not to the account you signed in with.`, 403);
    }
    const now = nowIso();
    const changes = {
      credential_github_user_id: verified.githubUserId,
      credential_login: verified.login,
      credential_token_encrypted: encryptToken(token.trim(), this.environment, CONTRIBUTOR_CREDENTIAL_CONTEXT),
      credential_scopes: verified.scopes.join(','),
      credential_status: 'active',
      credential_status_reason: null,
      credential_expires_at: verified.expiresAt,
      credential_verified_at: now,
      credential_revision: this.database.raw('credential_revision + 1'),
      updated_at: now,
    };
    await this.database(ACCOUNTS)
      .insert({ owner_id: ownerId, created_at: now, ...changes, credential_revision: 1 })
      .onConflict('owner_id')
      .merge(changes);
    return this.view(ownerId);
  }

  /** Removes the token and stops queued or unpublished work bound to it. */
  async disconnect(ownerId: string): Promise<ContributorAccountView> {
    await this.database.transaction(async trx => {
      const now = nowIso();
      await trx(ACCOUNTS).where({ owner_id: ownerId }).update({
        credential_token_encrypted: null,
        credential_status: 'disconnected',
        credential_status_reason: null,
        credential_revision: trx.raw('credential_revision + 1'),
        updated_at: now,
      });
      await this.blockPendingWork(trx, ownerId, 'CREDENTIAL_DISCONNECTED', 'The contributor credential was disconnected. Reconnect it, then retry the review.');
    });
    return this.view(ownerId);
  }

  /** Re-verifies the stored token with GitHub and records its current health. */
  async recheck(ownerId: string): Promise<ContributorAccountView> {
    const row = await this.getAccount(ownerId);
    if (!row?.credential_token_encrypted) return projectAccount(row);
    const token = await this.readToken(row, row.credential_token_encrypted);
    if (token === null) return this.view(ownerId);
    try {
      const verified = await verifyContributorToken(token, this.fetchImpl);
      if (verified.githubUserId !== ownerId) {
        await this.setStatus(ownerId, row.credential_revision, 'invalid', 'identity_changed');
      } else {
        await this.database(ACCOUNTS).where({ owner_id: ownerId, credential_revision: row.credential_revision }).update({
          credential_login: verified.login,
          credential_scopes: verified.scopes.join(','),
          credential_status: 'active',
          credential_status_reason: null,
          credential_expires_at: verified.expiresAt,
          credential_verified_at: nowIso(),
          updated_at: nowIso(),
        });
      }
    } catch (error) {
      if (!(error instanceof ContributorReviewError) || error.code === 'GITHUB_UNAVAILABLE') throw error;
      const status: CredentialStatus = error.code === 'INVALID_TOKEN' ? 'revoked' : 'invalid';
      await this.setStatus(ownerId, row.credential_revision, status, error.code.toLowerCase());
    }
    return this.view(ownerId);
  }

  /**
   * The active credential, bound to the expected GitHub account when given.
   * Throws CREDENTIAL_UNAVAILABLE otherwise; an expired token is marked so the
   * Settings page shows why.
   */
  async load(ownerId: string, expectedGitHubUserId?: string): Promise<ContributorCredential> {
    const row = await this.getAccount(ownerId);
    if (!row || row.credential_status !== 'active' || !row.credential_token_encrypted || !row.credential_github_user_id) {
      throw unavailable(row?.credential_status ?? 'missing');
    }
    const expiresAt = toMillis(row.credential_expires_at);
    if (expiresAt !== null && expiresAt <= Date.now()) {
      await this.setStatus(ownerId, row.credential_revision, 'expired', 'expired');
      throw unavailable('expired');
    }
    if (row.credential_github_user_id !== ownerId || (expectedGitHubUserId && row.credential_github_user_id !== expectedGitHubUserId)) {
      throw new ContributorReviewError('CREDENTIAL_IDENTITY_MISMATCH', 'The connected contributor credential belongs to a different GitHub account than this request.', 409);
    }
    const token = await this.readToken(row, row.credential_token_encrypted);
    if (token === null) {
      throw new ContributorReviewError(
        'CREDENTIAL_UNAVAILABLE',
        'ProPR cannot read the stored contributor token; the credential encryption key may have changed. Connect the token again in Settings → Contributor reviews.',
        409,
      );
    }
    return {
      token,
      githubUserId: row.credential_github_user_id,
      login: row.credential_login ?? '',
      revision: Number(row.credential_revision),
    };
  }

  /**
   * Records that GitHub rejected the token (HTTP 401) during work. Fenced by
   * revision so a token rotated meanwhile stays active.
   */
  async markRejected(ownerId: string, revision: number): Promise<void> {
    await this.database.transaction(async trx => {
      const changed = await trx(ACCOUNTS)
        .where({ owner_id: ownerId, credential_revision: revision, credential_status: 'active' })
        .update({ credential_status: 'revoked', credential_status_reason: 'rejected_by_github', updated_at: nowIso() });
      if (changed > 0) {
        await this.blockPendingWork(trx, ownerId, 'CREDENTIAL_REVOKED', 'GitHub rejected the contributor credential. Reconnect it, then retry the review.');
      }
    });
  }

  /**
   * Decrypts the stored token. One sealed under another key, after the operator
   * changed `PROPR_CREDENTIAL_ENCRYPTION_KEY`, cannot be read: it is marked
   * `unreadable` so Settings asks for a reconnect, and null is returned.
   */
  private async readToken(row: ContributorAccountRow, sealed: string): Promise<string | null> {
    try {
      return decryptToken(sealed, this.environment, CONTRIBUTOR_CREDENTIAL_CONTEXT);
    } catch {
      await this.setStatus(row.owner_id, row.credential_revision, 'invalid', 'unreadable');
      return null;
    }
  }

  private async setStatus(ownerId: string, revision: number, status: CredentialStatus, reason: string): Promise<void> {
    await this.database(ACCOUNTS)
      .where({ owner_id: ownerId, credential_revision: revision })
      .update({ credential_status: status, credential_status_reason: reason, updated_at: nowIso() });
  }

  /**
   * Fails work that has not started publishing. A running analysis loses its
   * claim and stops at its next conditional transition. Publishing and
   * uncertain publications keep their state for reconciliation.
   */
  private async blockPendingWork(trx: Knex.Transaction, ownerId: string, code: string, message: string): Promise<void> {
    const now = nowIso();
    await trx(REQUESTS).where({ owner_id: ownerId }).whereIn('state', BLOCKED_ON_DISCONNECT).update({
      state: 'failed', error_code: code, error_message: message, claim_token: null, completed_at: now, updated_at: now,
    });
  }
}

function unavailable(status: string): ContributorReviewError {
  const reason = status === 'missing' ? 'No contributor credential is connected.'
    : status === 'expired' ? 'The contributor credential has expired.'
    : status === 'disconnected' ? 'The contributor credential was disconnected.'
    : 'The contributor credential is not usable.';
  return new ContributorReviewError('CREDENTIAL_UNAVAILABLE', `${reason} Connect a classic token with public_repo in Settings → Contributor reviews.`, 409);
}
