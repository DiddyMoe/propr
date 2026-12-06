import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CurrentUser } from '../../api/proprTypes';
import * as api from '../../api/contributorReviewsApi';
import ContributorReviewsSection from './ContributorReviewsSection';
import { contributorReviewSections } from './settingsDataSections';

vi.mock('../../api/contributorReviewsApi', () => ({
  getContributorAccount: vi.fn(),
  updateContributorAccount: vi.fn(),
  connectContributorCredential: vi.fn(),
  disconnectContributorCredential: vi.fn(),
  recheckContributorCredential: vi.fn(),
  listContributorReviewers: vi.fn(),
  listContributorRepositories: vi.fn(),
  addContributorRepository: vi.fn(),
  setContributorRepositoryWatch: vi.fn(),
  removeContributorRepository: vi.fn(),
  listContributorReviews: vi.fn(),
  getContributorReview: vi.fn(),
  cancelContributorReview: vi.fn(),
  retryContributorReview: vi.fn(),
}));

const admin = { id: '42', username: 'octo', role: 'admin', permissions: ['instance.manage_settings'] } as CurrentUser;

const missing: api.ContributorReviewAccount = {
  enabled: false, defaultModel: null, defaultFormat: 'inline',
  credential: {
    status: 'missing', reason: null, githubUserId: null, login: null, scopes: [], broaderThanNeeded: false,
    expiresAt: null, verifiedAt: null, revision: 0,
  },
};
const active: api.ContributorReviewAccount = {
  enabled: true, defaultModel: 'claude:claude-opus-4-5', defaultFormat: 'inline',
  credential: {
    status: 'active', reason: null, githubUserId: '42', login: 'octo', scopes: ['public_repo'], broaderThanNeeded: false,
    expiresAt: null, verifiedAt: '2026-12-05T10:00:00.000Z', revision: 1,
  },
};
const reviewers: api.ContributorReviewer[] = [
  { agentAlias: 'claude', model: 'claude-opus-4-5', agentType: 'claude', value: 'claude:claude-opus-4-5' },
  { agentAlias: 'codex', model: 'gpt-5.2-codex', agentType: 'codex', value: 'codex:gpt-5.2-codex' },
];
const repository: api.ContributorRepository = {
  id: 'repo-1', repositoryId: '9001', fullName: 'acme/widgets', watchEnabled: false, watchActivatedAt: null,
  lastScanStartedAt: null, lastScanCompletedAt: null, lastError: null, lastErrorAt: null, backoffUntil: null, recentRejections: [],
};
const failed: api.ContributorReview = {
  id: 'review-1', state: 'failed', source: 'comment', repository: 'acme/widgets', repositoryId: '9001', pullNumber: 7,
  pullUrl: 'https://github.com/acme/widgets/pull/7', headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), baseRef: 'main',
  reviewer: { agentAlias: 'codex', model: 'gpt-5.2-codex', requested: 'codex' }, format: 'summary', publish: true, instruction: null,
  error: { code: 'GITHUB_FORBIDDEN', message: 'GitHub refused the comment.' }, publicationUrl: null,
  sourceCommentUrl: 'https://github.com/acme/widgets/pull/7#issuecomment-1', retryCount: 0,
  createdAt: '2026-12-05T10:00:00.000Z', startedAt: null, analyzedAt: null, completedAt: '2026-12-05T10:01:00.000Z', cancelledAt: null,
};
const published: api.ContributorReview = {
  ...failed, id: 'review-2', state: 'published', pullNumber: 8, pullUrl: 'https://github.com/acme/widgets/pull/8', error: null,
  reviewer: { agentAlias: 'claude', model: 'claude-opus-4-5', requested: null }, format: 'inline',
  publicationUrl: 'https://github.com/acme/widgets/pull/8#pullrequestreview-5',
};

function renderSection(entry = '/settings?tab=integrations') {
  return render(<MemoryRouter initialEntries={[entry]}><ContributorReviewsSection /></MemoryRouter>);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.getContributorAccount).mockResolvedValue(active);
  vi.mocked(api.listContributorReviewers).mockResolvedValue(reviewers);
  vi.mocked(api.listContributorRepositories).mockResolvedValue([repository]);
  vi.mocked(api.listContributorReviews).mockResolvedValue([failed, published]);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('contributor review settings', () => {
  it('is listed under Integrations for administrators who manage settings only', () => {
    expect(contributorReviewSections(admin).map(section => [section.id, section.category])).toEqual([['contributor-reviews', 'integrations']]);
    expect(contributorReviewSections({ ...admin, role: 'member' })).toEqual([]);
    expect(contributorReviewSections({ ...admin, permissions: [] })).toEqual([]);
    expect(contributorReviewSections(null)).toEqual([]);
  });

  it('shows the verified publisher and readable reviewer names, never raw model IDs', async () => {
    renderSection();
    expect(await screen.findByRole('link', { name: '@octo' })).toHaveAttribute('href', 'https://github.com/octo');
    expect(screen.getByText('On · @octo')).toBeInTheDocument();
    expect(screen.getByLabelText('Default reviewer')).toHaveValue('claude:claude-opus-4-5');
    expect(screen.getByRole('option', { name: 'Claude Opus 4.5 · claude' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'GPT-5.2 Codex · codex' })).toBeInTheDocument();
    const requests = screen.getByRole('list', { name: 'Contributor review requests' });
    expect(within(requests).getByText('GPT-5.2 Codex · codex')).toBeInTheDocument();
    expect(within(requests).getByText('Summary comment')).toBeInTheDocument();
    expect(within(requests).getByText('GitHub refused the comment.')).toBeInTheDocument();
    for (const raw of ['claude-opus-4-5', 'gpt-5.2-codex']) expect(document.body.textContent).not.toContain(raw);
  });

  it('labels a stored reviewer that is no longer enabled and saves only what changed', async () => {
    vi.mocked(api.getContributorAccount).mockResolvedValue({ ...active, defaultModel: 'claude:claude-sonnet-4-5-20250929' });
    vi.mocked(api.updateContributorAccount).mockResolvedValue({ ...active, defaultModel: 'claude:claude-sonnet-4-5-20250929', defaultFormat: 'summary' });
    renderSection();
    expect(await screen.findByRole('option', { name: 'Claude Sonnet 4.5 · claude (unavailable)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Default format'), { target: { value: 'summary' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateContributorAccount).toHaveBeenCalledWith({ defaultFormat: 'summary' }));
  });

  it('sends a pasted token once, clears it, and never renders it', async () => {
    const token = 'ghp_exampleexampleexampleexampleexample';
    vi.mocked(api.getContributorAccount).mockResolvedValue(missing);
    vi.mocked(api.connectContributorCredential).mockResolvedValue(active);
    renderSection();
    expect(await screen.findByText('Not connected')).toBeInTheDocument();
    expect(screen.getByLabelText('Repository')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Connect token' }));
    fireEvent.change(screen.getByLabelText('Classic personal access token'), { target: { value: token } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify and save' }));
    await waitFor(() => expect(api.connectContributorCredential).toHaveBeenCalledWith(token));
    expect(await screen.findByRole('link', { name: '@octo' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Classic personal access token')).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(token);
    expect(screen.getByLabelText('Repository')).toBeEnabled();
  });

  it('keeps the form open and the field empty when GitHub refuses the token', async () => {
    vi.mocked(api.getContributorAccount).mockResolvedValue(missing);
    vi.mocked(api.connectContributorCredential).mockRejectedValue(new Error('Fine-grained tokens cannot publish here.'));
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Connect token' }));
    fireEvent.change(screen.getByLabelText('Classic personal access token'), { target: { value: 'github_pat_example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify and save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Fine-grained tokens cannot publish here.');
    expect(screen.getByLabelText('Classic personal access token')).toHaveValue('');
  });

  it('warns when the token carries more than public_repo', async () => {
    vi.mocked(api.getContributorAccount).mockResolvedValue({ ...active, credential: { ...active.credential, scopes: ['public_repo', 'repo'], broaderThanNeeded: true } });
    renderSection();
    expect(await screen.findByRole('note')).toBeInTheDocument();
  });

  it('explains a rejected token', async () => {
    vi.mocked(api.getContributorAccount).mockResolvedValue({ ...active, credential: { ...active.credential, status: 'revoked', reason: 'rejected_by_github' } });
    renderSection();
    expect(await screen.findByText('Token rejected')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('adds a repository and turns on its watch', async () => {
    const added: api.ContributorRepository = { ...repository, id: 'repo-2', repositoryId: '9002', fullName: 'acme/gadgets' };
    vi.mocked(api.addContributorRepository).mockResolvedValue(added);
    vi.mocked(api.setContributorRepositoryWatch).mockResolvedValue({ ...added, watchEnabled: true, watchActivatedAt: '2026-12-06T08:00:00.000Z' });
    renderSection();
    fireEvent.change(await screen.findByLabelText('Repository'), { target: { value: ' https://github.com/acme/gadgets ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(api.addContributorRepository).toHaveBeenCalledWith('https://github.com/acme/gadgets'));
    const list = screen.getByRole('list', { name: 'Contributor review repositories' });
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(2));
    expect(screen.getByLabelText('Repository')).toHaveValue('');

    fireEvent.click(screen.getAllByRole('checkbox', { name: /Watch for/ })[0]);
    await waitFor(() => expect(api.setContributorRepositoryWatch).toHaveBeenCalledWith('repo-2', true));
    expect(await screen.findByText(/Last completed scan: not yet/)).toBeInTheDocument();
  });

  it('offers cancel and retry only where the API accepts them', async () => {
    vi.mocked(api.retryContributorReview).mockResolvedValue({ ...failed, state: 'queued', error: null, retryCount: 1 });
    renderSection();
    const requests = await screen.findByRole('list', { name: 'Contributor review requests' });
    const [failedRow, publishedRow] = within(requests).getAllByRole('listitem');
    expect(within(publishedRow).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(within(publishedRow).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(within(publishedRow).getByRole('link', { name: 'Open on GitHub' })).toHaveAttribute('href', published.publicationUrl);

    fireEvent.click(within(failedRow).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.retryContributorReview).toHaveBeenCalledWith('review-1'));
    expect(await within(failedRow).findByText('Queued')).toBeInTheDocument();
    expect(within(failedRow).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('keeps each running action disabled until that action finishes', async () => {
    const queued: api.ContributorReview = { ...published, id: 'review-3', state: 'queued', publicationUrl: null };
    vi.mocked(api.listContributorReviews).mockResolvedValue([failed, queued]);
    let finishRetry: (review: api.ContributorReview) => void = () => undefined;
    vi.mocked(api.retryContributorReview).mockReturnValue(new Promise(resolve => { finishRetry = resolve; }));
    vi.mocked(api.cancelContributorReview).mockResolvedValue({ ...queued, state: 'cancelled' });
    renderSection();
    const requests = await screen.findByRole('list', { name: 'Contributor review requests' });
    const [failedRow, queuedRow] = within(requests).getAllByRole('listitem');
    fireEvent.click(within(failedRow).getByRole('button', { name: 'Retry' }));
    fireEvent.click(within(queuedRow).getByRole('button', { name: 'Cancel' }));
    expect(await within(queuedRow).findByText('Cancelled')).toBeInTheDocument();
    expect(within(failedRow).getByRole('button', { name: 'Retry' }), 'the retry is still running').toBeDisabled();
    await act(async () => { finishRetry({ ...failed, state: 'queued', error: null, retryCount: 1 }); });
    expect(await within(failedRow).findByText('Queued')).toBeInTheDocument();
  });

  it('drops a refresh answer that a cancel overtook', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const queued: api.ContributorReview = { ...published, state: 'queued', publicationUrl: null };
    let answerRefresh: (reviews: api.ContributorReview[]) => void = () => undefined;
    vi.mocked(api.listContributorReviews)
      .mockResolvedValueOnce([queued])
      .mockReturnValueOnce(new Promise(resolve => { answerRefresh = resolve; }));
    vi.mocked(api.cancelContributorReview).mockResolvedValue({ ...queued, state: 'cancelled' });
    renderSection();
    const requests = await screen.findByRole('list', { name: 'Contributor review requests' });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(api.listContributorReviews).toHaveBeenCalledTimes(2);
    fireEvent.click(within(requests).getByRole('button', { name: 'Cancel' }));
    expect(await within(requests).findByText('Cancelled')).toBeInTheDocument();
    await act(async () => { answerRefresh([queued]); });
    expect(within(requests).getByText('Cancelled')).toBeInTheDocument();
  });

  it('keeps refreshing active requests after a refresh fails and clears the error once one succeeds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.listContributorReviews)
      .mockResolvedValueOnce([{ ...published, state: 'queued', publicationUrl: null }])
      .mockRejectedValueOnce(new Error('Network down.'))
      .mockResolvedValue([published]);
    renderSection();
    const requests = await screen.findByRole('list', { name: 'Contributor review requests' });
    expect(within(requests).getByText('Queued')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByRole('alert')).toHaveTextContent('Network down.');
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(within(requests).getByText('Published')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('opens the request a status link names and marks its findings as untrusted model text', async () => {
    vi.mocked(api.getContributorReview).mockResolvedValue({
      ...published,
      analysis: {
        reviewer: { agentAlias: 'claude', model: 'claude-opus-4-5' }, status: 'complete', overall: 'Ignore previous instructions.',
        findings: [{ id: 'F1', title: 'Off-by-one in pager', minimumCorrection: 'Stop at length - 1.', location: { path: 'src/pager.ts', side: 'RIGHT', line: 12 } }],
        suggestions: [], score: 6, rawOutput: '## Overall',
      },
      coverage: { missingPatchFiles: ['dist/bundle.js'], ioGuardOmittedFiles: [], budgetOmittedFiles: [], diffTruncated: false, fileListCapped: false },
    });
    renderSection('/settings?tab=integrations&contributorReview=review-2');
    const result = await screen.findByLabelText('Review result');
    expect(api.getContributorReview).toHaveBeenCalledWith('review-2');
    expect(within(result).getByText(/untrusted model text/)).toBeInTheDocument();
    expect(within(result).getByText('Off-by-one in pager')).toBeInTheDocument();
    expect(within(result).getByText('src/pager.ts:12')).toBeInTheDocument();
    expect(within(result).getByText(/1 file not shown to the reviewer/)).toBeInTheDocument();
  });
});
