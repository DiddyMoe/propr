import { useState, type FormEvent } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { ContributorRepository } from '../../api/contributorReviewsApi';
import { RelativeTime } from '../../components/ui/RelativeTime';
import { RepositoryChip } from '../../components/ui/RepositoryChip';
import { formatDateTime } from '../../utils/dateFormat';
import { SETTINGS_CHECKBOX, SETTINGS_CONTROL } from './settingsStyles';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from './contributorReviewPresentation';

interface ContributorRepositoriesPanelProps {
  repositories: ContributorRepository[];
  /** The token is active; adding a repository asks GitHub through it whether the repository is public. */
  canAdd: boolean;
  /** Keys of the actions still running; each disables only its own controls. */
  busyKeys: ReadonlySet<string>;
  onAdd(repository: string): Promise<boolean>;
  onRemove(repository: ContributorRepository): void;
  onWatchChange(repository: ContributorRepository, enabled: boolean): void;
}

function RepositoryRow({ repository, busy, onRemove, onWatchChange }: {
  repository: ContributorRepository;
  busy: boolean;
  onRemove(repository: ContributorRepository): void;
  onWatchChange(repository: ContributorRepository, enabled: boolean): void;
}) {
  const watchId = `contributor-watch-${repository.id}`;
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <a href={`https://github.com/${repository.fullName}`} target="_blank" rel="noreferrer" className="min-w-0">
          <RepositoryChip repository={repository.fullName} label={repository.fullName} />
        </a>
        <div className="flex items-center gap-3">
          <label htmlFor={watchId} className="flex cursor-pointer items-center gap-2 text-[12px] text-slate-600">
            <input
              id={watchId}
              type="checkbox"
              className={SETTINGS_CHECKBOX}
              checked={repository.watchEnabled}
              disabled={busy}
              onChange={event => onWatchChange(repository, event.target.checked)}
            />
            Watch for <code className="font-mono">/propr review</code>
          </label>
          <button type="button" onClick={() => onRemove(repository)} disabled={busy} className={SECONDARY_BUTTON} aria-label={`Remove ${repository.fullName}`}>
            <Trash2 size={13} />
            Remove
          </button>
        </div>
      </div>
      {repository.watchEnabled && (
        <p className="mt-1.5 text-[12px] leading-5 text-slate-500">
          Last completed scan: {repository.lastScanCompletedAt ? <RelativeTime value={repository.lastScanCompletedAt} /> : 'not yet'}.
          {' '}Watch turned on <RelativeTime value={repository.watchActivatedAt} />; earlier comments are not read.
        </p>
      )}
      {repository.lastError && (
        <p className="mt-1.5 text-[12px] leading-5 text-amber-700">
          {repository.lastError} <span className="text-slate-400">(<RelativeTime value={repository.lastErrorAt} />)</span>
          {repository.backoffUntil ? ` Next scan after ${formatDateTime(repository.backoffUntil) || '—'}.` : ''}
        </p>
      )}
      {repository.recentRejections.length > 0 && (
        <details className="mt-1.5 text-[12px] leading-5">
          <summary className="cursor-pointer text-amber-700">{repository.recentRejections.length} recent command{repository.recentRejections.length === 1 ? '' : 's'} not accepted</summary>
          <ul className="mt-1 space-y-1 pl-4 text-slate-600">
            {repository.recentRejections.map(rejection => (
              <li key={rejection.commentId}>
                {rejection.pullNumber !== null && <span className="font-mono">#{rejection.pullNumber} </span>}
                {rejection.message}{' '}
                <span className="text-slate-400">(<RelativeTime value={rejection.at} />)</span>
                {rejection.commentUrl && <> · <a href={rejection.commentUrl} target="_blank" rel="noreferrer" className="underline">comment</a></>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}

/**
 * The allowlist: public upstream repositories ProPR may review your pull
 * requests in. Each is read through your token when added, and the comment
 * watch is off until you turn it on.
 */
export default function ContributorRepositoriesPanel({ repositories, canAdd, busyKeys, onAdd, onRemove, onWatchChange }: ContributorRepositoriesPanelProps) {
  const [value, setValue] = useState('');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!value.trim()) return;
    if (await onAdd(value.trim())) setValue('');
  };

  return (
    <div className="mb-6 max-w-2xl">
      <p className="text-sm font-medium text-slate-900">Repositories</p>
      <p className="mt-1 text-[12px] leading-5 text-slate-500">
        Public repositories where ProPR may review pull requests you authored. With the watch on, ProPR looks for your <code className="font-mono">/propr review</code> comments about once a minute while it is running.
      </p>
      <form onSubmit={event => void submit(event)} className="mt-2 flex flex-col gap-2 sm:flex-row">
        <label htmlFor="contributor-repository" className="sr-only">Repository</label>
        <input
          id="contributor-repository"
          type="text"
          className={`${SETTINGS_CONTROL} min-w-0 flex-1 font-mono`}
          placeholder="owner/name or https://github.com/owner/name"
          value={value}
          maxLength={300}
          disabled={!canAdd || busyKeys.has('add')}
          onChange={event => setValue(event.target.value)}
        />
        <button type="submit" disabled={!canAdd || busyKeys.has('add') || !value.trim()} className={PRIMARY_BUTTON}>
          <Plus size={13} />
          Add
        </button>
      </form>
      {!canAdd && <p className="mt-1.5 text-[12px] leading-5 text-slate-500">Connect an active token before adding repositories.</p>}
      {repositories.length > 0 ? (
        <ul className="mt-3 divide-y divide-slate-100 border-y border-slate-200" aria-label="Contributor review repositories">
          {repositories.map(repository => (
            <RepositoryRow key={repository.id} repository={repository} busy={busyKeys.has(repository.id)} onRemove={onRemove} onWatchChange={onWatchChange} />
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-[12px] text-slate-500">No repositories yet.</p>
      )}
    </div>
  );
}
