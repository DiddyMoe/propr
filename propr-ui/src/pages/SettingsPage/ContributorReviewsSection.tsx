import { useCallback, useEffect, useRef, useState, type FormEvent, type SetStateAction } from 'react';
import { useSearchParams } from 'react-router-dom';
import { GitPullRequestArrow } from 'lucide-react';
import {
  addContributorRepository, cancelContributorReview, connectContributorCredential, disconnectContributorCredential, getContributorAccount,
  listContributorRepositories, listContributorReviewers, listContributorReviews, recheckContributorCredential, removeContributorRepository,
  retryContributorReview, setContributorRepositoryWatch, updateContributorAccount,
  type ContributorRepository, type ContributorReview, type ContributorReviewAccount, type ContributorReviewer, type ContributorReviewFormat,
} from '../../api/contributorReviewsApi';
import { SettingsCheckboxField, SettingsField, SettingsSection, SettingsStatus } from './SettingsLayout';
import { SETTINGS_CONTROL } from './settingsStyles';
import ContributorCredentialPanel from './ContributorCredentialPanel';
import ContributorRepositoriesPanel from './ContributorRepositoriesPanel';
import ContributorReviewHistory from './ContributorReviewHistory';
import { ACTIVE_STATES, credentialHeader, FORMAT_LABELS, PRIMARY_BUTTON, reviewerLabel, storedReviewerLabel } from './contributorReviewPresentation';

/** How often the request list refreshes while a review is queued, running, or publishing. */
const ACTIVE_REFRESH_MS = 5_000;

const message = (error: unknown): string => error instanceof Error ? error.message : 'The request failed.';

interface DefaultsDraft { enabled: boolean; model: string; format: ContributorReviewFormat }

const draftFrom = (account: ContributorReviewAccount): DefaultsDraft => ({
  enabled: account.enabled, model: account.defaultModel ?? '', format: account.defaultFormat,
});

function DefaultsForm({ account, reviewers, saving, onSave }: {
  account: ContributorReviewAccount;
  reviewers: ContributorReviewer[];
  saving: boolean;
  onSave(draft: DefaultsDraft): Promise<void>;
}) {
  const [draft, setDraft] = useState<DefaultsDraft>(() => draftFrom(account));
  // A saved or reloaded account replaces the draft during render, so no edit made before an effect runs is lost.
  const [draftAccount, setDraftAccount] = useState(account);
  if (draftAccount !== account) {
    setDraftAccount(account);
    setDraft(draftFrom(account));
  }
  const storedMissing = account.defaultModel !== null && !reviewers.some(reviewer => reviewer.value === account.defaultModel);
  const changed = draft.enabled !== account.enabled || draft.model !== (account.defaultModel ?? '') || draft.format !== account.defaultFormat;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void onSave(draft);
  };

  return (
    <form onSubmit={submit} className="mb-6 max-w-2xl">
      <SettingsCheckboxField
        id="contributor-review-enabled"
        label="Accept contributor review requests"
        helperText="While this is off, new requests are refused, watched repositories are not scanned, and queued requests fail at their next check."
        checked={draft.enabled}
        disabled={saving}
        onChange={event => setDraft(current => ({ ...current, enabled: event.target.checked }))}
      />
      <div className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
        <SettingsField
          label="Default reviewer"
          htmlFor="contributor-review-model"
          helperText={reviewers.length === 0 ? 'Enable a Claude Code, Codex, or Antigravity agent to choose a reviewer.' : 'Used when a request names no model.'}
        >
          <select
            id="contributor-review-model"
            className={SETTINGS_CONTROL}
            value={draft.model}
            disabled={saving}
            onChange={event => setDraft(current => ({ ...current, model: event.target.value }))}
          >
            <option value="">None: each request must name a model</option>
            {storedMissing && account.defaultModel && <option value={account.defaultModel}>{storedReviewerLabel(account.defaultModel)} (unavailable)</option>}
            {reviewers.map(reviewer => <option key={reviewer.value} value={reviewer.value}>{reviewerLabel(reviewer.agentAlias, reviewer.model)}</option>)}
          </select>
        </SettingsField>
        <SettingsField label="Default format" htmlFor="contributor-review-format" helperText="A request may choose the other format.">
          <select
            id="contributor-review-format"
            className={SETTINGS_CONTROL}
            value={draft.format}
            disabled={saving}
            onChange={event => setDraft(current => ({ ...current, format: event.target.value === 'summary' ? 'summary' : 'inline' }))}
          >
            <option value="inline">{FORMAT_LABELS.inline}</option>
            <option value="summary">{FORMAT_LABELS.summary}</option>
          </select>
        </SettingsField>
      </div>
      <button type="submit" disabled={saving || !changed} className={PRIMARY_BUTTON}>{saving ? 'Saving…' : 'Save'}</button>
    </form>
  );
}

/**
 * Settings → Integrations → Contributor reviews: review your own pull requests
 * on allowlisted public repositories and publish the result as you, through
 * your own classic token. Administrators only, matching the API gate.
 */
export default function ContributorReviewsSection() {
  const [searchParams] = useSearchParams();
  const focusId = searchParams.get('contributorReview');
  const [account, setAccount] = useState<ContributorReviewAccount | null>(null);
  const [reviewers, setReviewers] = useState<ContributorReviewer[]>([]);
  const [repositories, setRepositories] = useState<ContributorRepository[]>([]);
  const [reviews, setReviews] = useState<ContributorReview[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  /** The running actions: `credential`, `defaults`, `add`, or the id of the repository or request each acts on. */
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  /** Counts replacements of the request list, so a refresh that a later write overtook cannot roll it back. */
  const reviewsVersion = useRef(0);

  const replaceReviews = useCallback((update: SetStateAction<ContributorReview[]>) => {
    reviewsVersion.current += 1;
    setReviews(update);
  }, []);

  const refreshReviews = useCallback(async () => {
    const version = reviewsVersion.current;
    try {
      const next = await listContributorReviews();
      if (version !== reviewsVersion.current) return;
      replaceReviews(next);
      setRefreshError(null);
    } catch (error) {
      setRefreshError(message(error));
    }
  }, [replaceReviews]);

  const load = useCallback(async () => {
    try {
      const [nextAccount, nextReviewers, nextRepositories, nextReviews] = await Promise.all([
        getContributorAccount(), listContributorReviewers(), listContributorRepositories(), listContributorReviews(),
      ]);
      setAccount(nextAccount);
      setReviewers(nextReviewers);
      setRepositories(nextRepositories);
      replaceReviews(nextReviews);
      setLoadError(null);
    } catch (error) {
      setLoadError(message(error));
    }
  }, [replaceReviews]);

  useEffect(() => { void load(); }, [load]);

  const active = reviews.some(review => ACTIVE_STATES.has(review.state));
  useEffect(() => {
    if (!active) return undefined;
    const timer = window.setInterval(() => { void refreshReviews(); }, ACTIVE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [active, refreshReviews]);

  const run = async (key: string, action: () => Promise<void>): Promise<boolean> => {
    setActionError(null);
    setBusy(current => new Set(current).add(key));
    try {
      await action();
      return true;
    } catch (error) {
      setActionError(message(error));
      return false;
    } finally {
      setBusy(current => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  const credentialAction = (action: () => Promise<ContributorReviewAccount>) => run('credential', async () => {
    setAccount(await action());
    // A credential change can stop pending work, and an accepted token can unpause scans.
    const [nextRepositories, nextReviews] = await Promise.all([listContributorRepositories(), listContributorReviews()]);
    setRepositories(nextRepositories);
    replaceReviews(nextReviews);
  });

  const saveDefaults = async (draft: DefaultsDraft) => {
    if (!account) return;
    await run('defaults', async () => {
      const storedModel = account.defaultModel ?? '';
      setAccount(await updateContributorAccount({
        ...(draft.enabled !== account.enabled ? { enabled: draft.enabled } : {}),
        // Send the reviewer only when it changed, so a stored choice that is now unavailable does not block other edits.
        ...(draft.model !== storedModel ? { defaultModel: draft.model || null } : {}),
        ...(draft.format !== account.defaultFormat ? { defaultFormat: draft.format } : {}),
      }));
    });
  };

  const addRepository = (repository: string) => run('add', async () => {
    const added = await addContributorRepository(repository);
    setRepositories(current => [...current.filter(item => item.id !== added.id), added].sort((a, b) => a.fullName.localeCompare(b.fullName)));
  });

  const setWatch = (repository: ContributorRepository, enabled: boolean) => void run(repository.id, async () => {
    const updated = await setContributorRepositoryWatch(repository.id, enabled);
    setRepositories(current => current.map(item => item.id === updated.id ? updated : item));
  });

  const removeRepository = (repository: ContributorRepository) => {
    if (!window.confirm(`Remove ${repository.fullName}? ProPR stops watching it, refuses new requests there, and fails its unpublished requests at their next check.`)) return;
    void run(repository.id, async () => {
      await removeContributorRepository(repository.id);
      setRepositories(current => current.filter(item => item.id !== repository.id));
    });
  };

  const reviewAction = (review: ContributorReview, action: (id: string) => Promise<ContributorReview>) => run(review.id, async () => {
    const updated = await action(review.id);
    replaceReviews(current => current.map(item => item.id === updated.id ? updated : item));
  });

  const header = credentialHeader(account, loadError);
  const canAdd = account?.credential.status === 'active';

  return (
    <SettingsSection
      title="Contributor reviews"
      icon={<GitPullRequestArrow size={14} />}
      status={<SettingsStatus tone={header.tone}>{header.label}</SettingsStatus>}
      description={
        <>
          Review pull requests you authored on public repositories you do not maintain, and publish the result as you: a review with inline comments or one summary comment.
          Ask through MCP or comment <code className="font-mono">/propr review</code> on the pull request. The reviewer reads only the pull request ProPR supplies: no checkout of the repository and no GitHub credential.
        </>
      }
    >
      {loadError && !account && (
        <div role="alert" className="max-w-2xl text-[12px] leading-5 text-red-600">
          {loadError}{' '}
          <button type="button" onClick={() => void load()} className="font-medium underline">Try again</button>
        </div>
      )}
      {actionError && <p role="alert" className="mb-4 max-w-2xl text-[12px] leading-5 text-red-600">{actionError}</p>}
      {refreshError && <p role="alert" className="mb-4 max-w-2xl text-[12px] leading-5 text-red-600">The request list did not refresh: {refreshError}</p>}
      {account && (
        <>
          <ContributorCredentialPanel
            account={account}
            busy={busy.has('credential')}
            onConnect={token => credentialAction(() => connectContributorCredential(token))}
            onRecheck={() => void credentialAction(recheckContributorCredential)}
            onDisconnect={() => {
              if (window.confirm('Disconnect the contributor token? Requests that have not started publishing fail, and watched repositories pause until you connect a token again.')) {
                void credentialAction(disconnectContributorCredential);
              }
            }}
          />
          <DefaultsForm account={account} reviewers={reviewers} saving={busy.has('defaults')} onSave={saveDefaults} />
          <ContributorRepositoriesPanel
            repositories={repositories}
            canAdd={canAdd}
            busyKeys={busy}
            onAdd={addRepository}
            onRemove={removeRepository}
            onWatchChange={setWatch}
          />
          <ContributorReviewHistory
            reviews={reviews}
            busyKeys={busy}
            focusId={focusId}
            onRefresh={() => void refreshReviews()}
            onCancel={review => void reviewAction(review, cancelContributorReview)}
            onRetry={review => void reviewAction(review, retryContributorReview)}
          />
        </>
      )}
    </SettingsSection>
  );
}
