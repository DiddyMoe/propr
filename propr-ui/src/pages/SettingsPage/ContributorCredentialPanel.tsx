import { useState, type FormEvent } from 'react';
import { KeyRound, LoaderCircle, RefreshCw, Unplug, X } from 'lucide-react';
import type { ContributorReviewAccount } from '../../api/contributorReviewsApi';
import { CodeChip } from '../../components/ui/CodeChip';
import { RelativeTime } from '../../components/ui/RelativeTime';
import { formatDateTime } from '../../utils/dateFormat';
import SecretInput from './SecretInput';
import { SETTINGS_CONTROL } from './settingsStyles';
import { CLASSIC_TOKEN_URL, credentialReason, PRIMARY_BUTTON, SECONDARY_BUTTON, TOKEN_STATUS_LABELS } from './contributorReviewPresentation';

interface ContributorCredentialPanelProps {
  account: ContributorReviewAccount;
  busy: boolean;
  /** Resolves true when the token was accepted, so the form closes; the field is cleared either way. */
  onConnect(token: string): Promise<boolean>;
  onRecheck(): void;
  onDisconnect(): void;
}

/**
 * The verified publisher and the health of the contributor token. The token is
 * typed into a masked field, sent once, and cleared from page state on submit;
 * nothing here ever displays it.
 */
export default function ContributorCredentialPanel({ account, busy, onConnect, onRecheck, onDisconnect }: ContributorCredentialPanelProps) {
  const [editing, setEditing] = useState(false);
  const [token, setToken] = useState('');
  const { credential } = account;
  const stored = credential.status !== 'missing' && credential.status !== 'disconnected';
  const reason = credential.status === 'active' ? null : credentialReason(credential.reason);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const submitted = token.trim();
    setToken('');
    if (!submitted) return;
    if (await onConnect(submitted)) setEditing(false);
  };

  return (
    <div className="mb-6 max-w-2xl">
      <p className="text-sm font-medium text-slate-900">Publisher</p>
      {credential.login ? (
        <dl className="mt-1.5 grid grid-cols-1 gap-x-6 gap-y-3 text-[12px] leading-5 sm:grid-cols-2">
          <div>
            <dt className="text-slate-500">Publishes as</dt>
            <dd className="mt-0.5 font-medium text-slate-900">
              <a href={`https://github.com/${encodeURIComponent(credential.login)}`} target="_blank" rel="noreferrer" className="hover:underline">@{credential.login}</a>
            </dd>
          </div>
          <div>
            <dt className="text-slate-500">Token</dt>
            <dd className={`mt-0.5 font-medium ${credential.status === 'active' ? 'text-slate-900' : 'text-red-600'}`}>
              {TOKEN_STATUS_LABELS[credential.status]}
              {credential.scopes.length > 0 && <span className="ml-2 inline-flex flex-wrap gap-1 align-middle">{credential.scopes.map(scope => <CodeChip key={scope}>{scope}</CodeChip>)}</span>}
            </dd>
          </div>
          <div><dt className="text-slate-500">Last verified</dt><dd className="mt-0.5 font-medium text-slate-900"><RelativeTime value={credential.verifiedAt} /></dd></div>
          <div><dt className="text-slate-500">Expires</dt><dd className="mt-0.5 font-medium text-slate-900">{formatDateTime(credential.expiresAt) || 'No expiry'}</dd></div>
        </dl>
      ) : (
        <p className="mt-1 text-[12px] leading-5 text-slate-500">
          No contributor token is connected. Reviews publish as you, so ProPR needs your own classic personal access token with only the <CodeChip>public_repo</CodeChip> scope.
        </p>
      )}
      {reason && <p role="alert" className="mt-2 text-[12px] leading-5 text-red-600">{reason} Replace the token to continue; requests waiting on it were stopped.</p>}
      {credential.status === 'active' && credential.broaderThanNeeded && (
        <p role="note" className="mt-2 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] leading-5 text-amber-800">
          This token carries more than <code className="font-mono">public_repo</code>. ProPR uses only public-repository access; replace it with a token limited to that scope.
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => { setEditing(value => !value); setToken(''); }}
          disabled={busy}
          className={editing || stored ? SECONDARY_BUTTON : PRIMARY_BUTTON}
        >
          {editing ? <X size={13} /> : <KeyRound size={13} />}
          {editing ? 'Cancel' : stored ? 'Replace token' : 'Connect token'}
        </button>
        {stored && (
          <button type="button" onClick={onRecheck} disabled={busy} className={SECONDARY_BUTTON}>
            <RefreshCw size={13} />
            Check again
          </button>
        )}
        {stored && (
          <button type="button" onClick={onDisconnect} disabled={busy} className={SECONDARY_BUTTON}>
            <Unplug size={13} />
            Disconnect
          </button>
        )}
        {busy && <LoaderCircle size={14} className="animate-spin text-slate-400" aria-label="Working" />}
      </div>

      {editing && (
        <form onSubmit={event => void submit(event)} className="mt-4 border-t border-slate-200 pt-4">
          <label htmlFor="contributor-review-token" className="block text-sm font-medium text-slate-900">Classic personal access token</label>
          <div className="mt-1.5 flex flex-col gap-2 sm:flex-row">
            <SecretInput
              id="contributor-review-token"
              label="Classic personal access token"
              value={token}
              onChange={setToken}
              maxLength={255}
              placeholder="ghp_…"
              className={`${SETTINGS_CONTROL} min-w-0 flex-1`}
            />
            <button type="submit" disabled={busy || !token.trim()} className={PRIMARY_BUTTON}>Verify and save</button>
          </div>
          <ol className="mt-3 list-decimal space-y-1 pl-4 text-[12px] leading-5 text-slate-500">
            <li>Sign in to GitHub as the account that authors your pull requests, the same account you use for ProPR.</li>
            <li>
              <a href={CLASSIC_TOKEN_URL} target="_blank" rel="noreferrer" className="font-medium text-slate-700 underline hover:text-slate-900">Create a classic token</a>{' '}
              with only <code className="font-mono">public_repo</code> checked, and choose an expiry.
            </li>
            <li>Paste it here. ProPR checks it with GitHub, refuses a token from another account, and stores it encrypted.</li>
          </ol>
          <p className="mt-2 text-[12px] leading-5 text-slate-500">
            The token is never shown again, never logged, and never given to a model. Fine-grained tokens cannot comment on repositories another account owns, so ProPR refuses them.
          </p>
        </form>
      )}
    </div>
  );
}
