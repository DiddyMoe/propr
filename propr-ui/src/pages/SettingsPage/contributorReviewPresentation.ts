import { formatModelName } from '../../utils/modelDisplay';
import type { ContributorReviewAccount, ContributorReviewState } from '../../api/contributorReviewsApi';
import type { SettingsStatusTone } from './SettingsLayout';

/** GitHub's classic token form, prefilled with the one scope contributor reviews need. */
export const CLASSIC_TOKEN_URL = 'https://github.com/settings/tokens/new?scopes=public_repo&description=ProPR%20contributor%20reviews';

/** A stored reviewer is `agent:model`; the page shows the model's readable name, never the raw ID. */
export function reviewerLabel(agentAlias: string, model: string): string {
  return `${formatModelName(model)} · ${agentAlias}`;
}

export function storedReviewerLabel(value: string): string {
  const separator = value.indexOf(':');
  return separator > 0 ? reviewerLabel(value.slice(0, separator), value.slice(separator + 1)) : formatModelName(value);
}

const CREDENTIAL_REASONS: Record<string, string> = {
  rejected_by_github: 'GitHub rejected the token during a review.',
  identity_changed: 'The token now belongs to a different GitHub account.',
  expired: 'The token passed its expiry date.',
  invalid_token: 'GitHub no longer accepts the token.',
  insufficient_scope: 'The token no longer carries the public_repo scope.',
  unsupported_token: 'The token is not a classic personal access token.',
  unreadable: 'ProPR cannot decrypt the stored token, most likely because the credential encryption key changed. Connect the token again.',
};

export function credentialReason(reason: string | null): string | null {
  if (!reason) return null;
  return CREDENTIAL_REASONS[reason] ?? 'The token failed its last check.';
}

export const TOKEN_STATUS_LABELS: Record<ContributorReviewAccount['credential']['status'], string> = {
  missing: 'Not connected',
  active: 'Active',
  expired: 'Expired',
  invalid: 'Rejected',
  revoked: 'Rejected',
  disconnected: 'Disconnected',
};

export function credentialHeader(account: ContributorReviewAccount | null, error: string | null): { tone: SettingsStatusTone; label: string } {
  if (!account) return error ? { tone: 'error', label: 'Unavailable' } : { tone: 'pending', label: 'Loading…' };
  const { credential } = account;
  if (credential.status === 'active') {
    return account.enabled ? { tone: 'ok', label: `On · @${credential.login ?? 'unknown'}` } : { tone: 'pending', label: `Off · @${credential.login ?? 'unknown'}` };
  }
  if (credential.status === 'missing') return { tone: 'pending', label: 'Not connected' };
  if (credential.status === 'disconnected') return { tone: 'pending', label: 'Disconnected' };
  return { tone: 'error', label: credential.status === 'expired' ? 'Token expired' : 'Token rejected' };
}

export const STATE_PRESENTATION: Record<ContributorReviewState, { label: string; className: string }> = {
  queued: { label: 'Queued', className: 'border-sky-200 bg-sky-50 text-sky-700' },
  running: { label: 'Reviewing', className: 'border-sky-200 bg-sky-50 text-sky-700' },
  analyzed: { label: 'Ready to publish', className: 'border-sky-200 bg-sky-50 text-sky-700' },
  publishing: { label: 'Publishing', className: 'border-sky-200 bg-sky-50 text-sky-700' },
  published: { label: 'Published', className: 'border-slate-200 bg-slate-50 text-slate-600' },
  preview_complete: { label: 'Preview ready', className: 'border-slate-200 bg-slate-50 text-slate-600' },
  stale: { label: 'Stale', className: 'border-amber-200 bg-amber-50 text-amber-800' },
  interrupted: { label: 'Interrupted', className: 'border-amber-200 bg-amber-50 text-amber-800' },
  publication_uncertain: { label: 'Publication uncertain', className: 'border-amber-200 bg-amber-50 text-amber-800' },
  failed: { label: 'Failed', className: 'border-red-200 bg-red-50 text-red-700' },
  cancelled: { label: 'Cancelled', className: 'border-slate-200 bg-slate-50 text-slate-500' },
};

/** Mirrors the API: these states accept cancel and retry; anything else is refused there too. */
export const CANCELLABLE_STATES: ReadonlySet<ContributorReviewState> = new Set(['queued', 'running', 'analyzed', 'interrupted', 'failed', 'publication_uncertain']);
export const RETRYABLE_STATES: ReadonlySet<ContributorReviewState> = new Set(['interrupted', 'failed', 'publication_uncertain']);
export const ACTIVE_STATES: ReadonlySet<ContributorReviewState> = new Set(['queued', 'running', 'analyzed', 'publishing']);

export const FORMAT_LABELS = { inline: 'Review with inline comments', summary: 'Summary comment' } as const;

export const PRIMARY_BUTTON = 'touch-hit inline-flex items-center justify-center gap-1.5 rounded bg-primary-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50';
export const SECONDARY_BUTTON = 'touch-hit inline-flex items-center gap-1.5 rounded border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50';
export const LINK_BUTTON = 'touch-hit text-xs font-medium text-slate-600 underline-offset-2 hover:text-slate-900 hover:underline disabled:cursor-not-allowed disabled:opacity-50';
