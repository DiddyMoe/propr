import type { ProprApi } from '@propr/client';
import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';

export type ContributorReviewAccount = ProprApi.ContributorReviewAccount;
export type ContributorReviewer = ProprApi.ContributorReviewerList['reviewers'][number];
export type ContributorRepository = ProprApi.ContributorReviewRepository;
export type ContributorReview = ProprApi.ContributorReview;
export type ContributorReviewDetail = ProprApi.ContributorReviewDetail;
export type ContributorReviewState = ContributorReview['state'];
export type ContributorReviewFormat = ContributorReview['format'];

const BASE = `${API_BASE_URL}/api/contributor-reviews`;

async function read<T>(path: string): Promise<T> {
  const response = await apiFetch(`${BASE}${path}`, { credentials: 'include' });
  await handleApiResponse(response);
  return response.json() as Promise<T>;
}

/** Every write here is safe to replay: the auth middleware answers TOKEN_REFRESHED before any handler runs. */
async function write(method: 'PUT' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<Response> {
  const response = await apiFetch(`${BASE}${path}`, {
    method,
    credentials: 'include',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }, { replayMutationAfterTokenRefresh: true });
  await handleApiResponse(response);
  return response;
}

async function writeAccount(method: 'PUT' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<ContributorReviewAccount> {
  const { account } = await (await write(method, path, body)).json() as ProprApi.ContributorReviewAccountResponse;
  return account;
}

async function writeReview(path: string): Promise<ContributorReview> {
  const { review } = await (await write('POST', path)).json() as ProprApi.ContributorReviewResponse;
  return review;
}

export async function getContributorAccount(): Promise<ContributorReviewAccount> {
  return (await read<ProprApi.ContributorReviewAccountResponse>('/account')).account;
}

export function updateContributorAccount(update: ProprApi.ContributorReviewAccountUpdate): Promise<ContributorReviewAccount> {
  return writeAccount('PUT', '/account', update);
}

/** The token goes only to this request body; it is verified, stored encrypted, and never returned. */
export function connectContributorCredential(token: string): Promise<ContributorReviewAccount> {
  return writeAccount('PUT', '/credential', { token });
}

export function disconnectContributorCredential(): Promise<ContributorReviewAccount> {
  return writeAccount('DELETE', '/credential');
}

export function recheckContributorCredential(): Promise<ContributorReviewAccount> {
  return writeAccount('POST', '/credential/recheck');
}

export async function listContributorReviewers(): Promise<ContributorReviewer[]> {
  return (await read<ProprApi.ContributorReviewerList>('/reviewers')).reviewers;
}

export async function listContributorRepositories(): Promise<ContributorRepository[]> {
  return (await read<ProprApi.ContributorReviewRepositoryList>('/repositories')).repositories;
}

export async function addContributorRepository(repository: string): Promise<ContributorRepository> {
  const response = await write('POST', '/repositories', { repository });
  return (await response.json() as ProprApi.ContributorReviewRepositoryResponse).repository;
}

export async function setContributorRepositoryWatch(id: string, enabled: boolean): Promise<ContributorRepository> {
  const response = await write('PUT', `/repositories/${encodeURIComponent(id)}/watch`, { enabled });
  return (await response.json() as ProprApi.ContributorReviewRepositoryResponse).repository;
}

export async function removeContributorRepository(id: string): Promise<void> {
  await write('DELETE', `/repositories/${encodeURIComponent(id)}`);
}

export async function listContributorReviews(): Promise<ContributorReview[]> {
  return (await read<ProprApi.ContributorReviewList>('/requests?limit=50')).reviews;
}

export async function getContributorReview(id: string): Promise<ContributorReviewDetail> {
  return (await read<ProprApi.ContributorReviewDetailResponse>(`/requests/${encodeURIComponent(id)}`)).review;
}

export function cancelContributorReview(id: string): Promise<ContributorReview> {
  return writeReview(`/requests/${encodeURIComponent(id)}/cancel`);
}

export function retryContributorReview(id: string): Promise<ContributorReview> {
  return writeReview(`/requests/${encodeURIComponent(id)}/retry`);
}
