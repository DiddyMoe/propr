import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { getContributorReview, type ContributorReview, type ContributorReviewDetail } from '../../api/contributorReviewsApi';
import { CodeChip } from '../../components/ui/CodeChip';
import { RelativeTime } from '../../components/ui/RelativeTime';
import { RepositoryChip } from '../../components/ui/RepositoryChip';
import {
  CANCELLABLE_STATES, FORMAT_LABELS, LINK_BUTTON, RETRYABLE_STATES, reviewerLabel, SECONDARY_BUTTON, STATE_PRESENTATION,
} from './contributorReviewPresentation';

interface StoredFinding { id: string; title: string; minimumCorrection: string; location?: { path: string; line: number } }
interface StoredAnalysis { overall: string; findings: StoredFinding[] }
interface StoredCoverage { omitted: string[]; diffTruncated: boolean; fileListCapped: boolean }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => typeof value === 'string' ? value : '';
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** The stored result is model output kept as JSON; read only the fields this view shows, and only when they have the expected types. */
function readAnalysis(value: unknown): StoredAnalysis | null {
  if (!isRecord(value)) return null;
  const findings = (Array.isArray(value.findings) ? value.findings : []).filter(isRecord).map(finding => {
    const location = isRecord(finding.location) && typeof finding.location.path === 'string' && typeof finding.location.line === 'number'
      ? { path: finding.location.path, line: finding.location.line } : undefined;
    return { id: text(finding.id), title: text(finding.title), minimumCorrection: text(finding.minimumCorrection), ...(location ? { location } : {}) };
  });
  return { overall: text(value.overall), findings };
}

function readCoverage(value: unknown): StoredCoverage | null {
  if (!isRecord(value)) return null;
  return {
    omitted: [...strings(value.missingPatchFiles), ...strings(value.ioGuardOmittedFiles), ...strings(value.budgetOmittedFiles)],
    diffTruncated: value.diffTruncated === true,
    fileListCapped: value.fileListCapped === true,
  };
}

function ReviewDetail({ id }: { id: string }) {
  const [detail, setDetail] = useState<ContributorReviewDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getContributorReview(id)
      .then(value => { if (active) setDetail(value); })
      .catch((reason: Error) => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, [id]);

  if (error) return <p role="alert" className="mt-2 text-[12px] text-red-600">{error}</p>;
  if (!detail) return <p className="mt-2 text-[12px] text-slate-500">Loading result…</p>;
  const analysis = readAnalysis(detail.analysis);
  const coverage = readCoverage(detail.coverage);

  return (
    <div className="mt-2 border-l-2 border-slate-200 pl-3 text-[12px] leading-5 text-slate-700" aria-label="Review result">
      {!analysis && <p className="text-slate-500">No stored result yet.</p>}
      {analysis && (
        <>
          <p className="text-[11px] font-bold uppercase tracking-widest text-slate-500">Reviewer output · untrusted model text</p>
          {analysis.overall && <p className="mt-1 whitespace-pre-wrap">{analysis.overall}</p>}
          {analysis.findings.length > 0 ? (
            <ol className="mt-2 space-y-2">
              {analysis.findings.map(finding => (
                <li key={finding.id}>
                  <p className="font-medium text-slate-900"><span className="font-mono">{finding.id}</span> {finding.title}</p>
                  {finding.location && <CodeChip>{finding.location.path}:{finding.location.line}</CodeChip>}
                  {finding.minimumCorrection && <p className="mt-0.5 whitespace-pre-wrap text-slate-600">{finding.minimumCorrection}</p>}
                </li>
              ))}
            </ol>
          ) : <p className="mt-2 text-slate-500">No blocking findings.</p>}
        </>
      )}
      {coverage && (coverage.omitted.length > 0 || coverage.diffTruncated || coverage.fileListCapped) && (
        <p className="mt-2 text-amber-700">
          Partial review: {coverage.omitted.length > 0 ? `${coverage.omitted.length} file${coverage.omitted.length === 1 ? '' : 's'} not shown to the reviewer` : 'the diff was shortened'}
          {coverage.fileListCapped ? '; GitHub listed only the first 3,000 files' : ''}.
        </p>
      )}
    </div>
  );
}

function ReviewRow({ review, busy, expanded, onToggle, onCancel, onRetry }: {
  review: ContributorReview;
  busy: boolean;
  expanded: boolean;
  onToggle(id: string): void;
  onCancel(review: ContributorReview): void;
  onRetry(review: ContributorReview): void;
}) {
  const state = STATE_PRESENTATION[review.state];
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className={`rounded-sm border px-1.5 py-0.5 text-[11px] font-medium ${state.className}`}>{state.label}</span>
        <a href={review.pullUrl} target="_blank" rel="noreferrer" className="inline-flex items-baseline gap-1">
          <RepositoryChip repository={review.repository} />
          <span className="font-mono text-[12px] text-slate-700">#{review.pullNumber}</span>
        </a>
        <span className="text-[12px] text-slate-600">{reviewerLabel(review.reviewer.agentAlias, review.reviewer.model)}</span>
        <span className="text-[12px] text-slate-500">{review.publish ? FORMAT_LABELS[review.format] : 'Preview only'}</span>
        <RelativeTime value={review.createdAt} className="text-[12px] text-slate-400" />
      </div>
      {review.error && <p className="mt-1 text-[12px] leading-5 text-red-600">{review.error.message}</p>}
      <div className="mt-1 flex flex-wrap items-center gap-3">
        {review.publicationUrl && <a href={review.publicationUrl} target="_blank" rel="noreferrer" className={LINK_BUTTON}>Open on GitHub</a>}
        {review.sourceCommentUrl && <a href={review.sourceCommentUrl} target="_blank" rel="noreferrer" className={LINK_BUTTON}>Request comment</a>}
        <button type="button" className={LINK_BUTTON} onClick={() => onToggle(review.id)} aria-expanded={expanded}>{expanded ? 'Hide result' : 'Result'}</button>
        {CANCELLABLE_STATES.has(review.state) && <button type="button" className={LINK_BUTTON} disabled={busy} onClick={() => onCancel(review)}>Cancel</button>}
        {RETRYABLE_STATES.has(review.state) && <button type="button" className={LINK_BUTTON} disabled={busy} onClick={() => onRetry(review)}>Retry</button>}
      </div>
      {expanded && <ReviewDetail id={review.id} />}
    </li>
  );
}

interface ContributorReviewHistoryProps {
  reviews: ContributorReview[];
  /** Keys of the actions still running; each disables only its own controls. */
  busyKeys: ReadonlySet<string>;
  /** The request a status link points at (`?contributorReview=`), opened on arrival. */
  focusId: string | null;
  onRefresh(): void;
  onCancel(review: ContributorReview): void;
  onRetry(review: ContributorReview): void;
}

/** Recent requests from MCP and from `/propr review` comments, newest first. */
export default function ContributorReviewHistory({ reviews, busyKeys, focusId, onRefresh, onCancel, onRetry }: ContributorReviewHistoryProps) {
  const [expanded, setExpanded] = useState<string | null>(focusId);
  const toggle = (id: string) => setExpanded(current => current === id ? null : id);

  return (
    <div className="max-w-3xl">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium text-slate-900">Requests</p>
        <button type="button" onClick={onRefresh} className={SECONDARY_BUTTON}><RefreshCw size={13} />Refresh</button>
      </div>
      {reviews.length > 0 ? (
        <ul className="mt-2 divide-y divide-slate-100 border-y border-slate-200" aria-label="Contributor review requests">
          {reviews.map(review => (
            <ReviewRow key={review.id} review={review} busy={busyKeys.has(review.id)} expanded={expanded === review.id} onToggle={toggle} onCancel={onCancel} onRetry={onRetry} />
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-[12px] text-slate-500">No requests yet. Ask through MCP (<code className="font-mono">review_external_pull_request</code>) or comment <code className="font-mono">/propr review</code> on your pull request in a watched repository.</p>
      )}
    </div>
  );
}
