import { z } from 'zod';
import { CONTRIBUTOR_REVIEW_FORMATS, CONTRIBUTOR_REVIEW_STATES } from '../contributorReviews/types.js';
import { component, querySet } from './schemas.js';
import type { RouteDoc } from './types.js';

const isoDateTime = z.string().meta({ format: 'date-time' });
const nullableIso = isoDateTime.nullable();
const TAGS = ['Contributor reviews'];

export const ContributorReviewAccount = component('ContributorReviewAccount', z.object({
  enabled: z.boolean().describe('Whether ProPR accepts contributor review requests for this account.'),
  defaultModel: z.string().nullable().describe('Default reviewer as `agent:model`; used when a request names no model.'),
  defaultFormat: z.enum(CONTRIBUTOR_REVIEW_FORMATS),
  credential: z.object({
    status: z.enum(['missing', 'active', 'expired', 'invalid', 'revoked', 'disconnected']),
    reason: z.string().nullable().describe('Why the credential is not active, for example `rejected_by_github` or `identity_changed`.'),
    githubUserId: z.string().nullable(),
    login: z.string().nullable().describe('The GitHub account reviews are published as.'),
    scopes: z.array(z.string()),
    broaderThanNeeded: z.boolean().describe('The token carries scopes beyond `public_repo`.'),
    expiresAt: nullableIso,
    verifiedAt: nullableIso,
    revision: z.number().int(),
  }).describe('The contributor credential. The token itself is never returned.'),
}), 'The caller\'s contributor review account: defaults and credential health.');

const AccountResponse = component('ContributorReviewAccountResponse', z.object({ account: ContributorReviewAccount }), 'The caller\'s contributor review account.');

export const ContributorReviewAccountUpdate = component('ContributorReviewAccountUpdate', z.object({
  enabled: z.boolean().optional(),
  defaultModel: z.string().max(200).nullable().optional().describe('An enabled Claude Code, Codex or Antigravity model, as `agent:model` or a unique model name; null or empty clears it. Resolved and stored as `agent:model`.'),
  defaultFormat: z.enum(CONTRIBUTOR_REVIEW_FORMATS).optional(),
}).strict(), 'Change contributor review defaults. Omitted fields keep their value.');

export const ContributorCredentialConnect = component('ContributorCredentialConnect', z.object({
  token: z.string().min(1).max(255).describe('A classic personal access token (`ghp_…`) with the `public_repo` scope, belonging to the signed-in GitHub account.'),
}).strict(), 'Connect or rotate the contributor credential.');

const ReviewerChoice = z.object({
  agentAlias: z.string(),
  model: z.string(),
  agentType: z.string(),
  value: z.string().describe('`agent:model`, the value to store as `defaultModel` or pass as `model`.'),
});

export const ContributorReviewerList = component('ContributorReviewerList', z.object({
  reviewers: z.array(ReviewerChoice),
}), 'Enabled models that can run a contributor review: Claude Code, Codex and Antigravity agents only.');

const CommandRejection = z.object({
  commentId: z.string(),
  commentUrl: z.string().nullable(),
  pullNumber: z.number().int().nullable(),
  code: z.string(),
  message: z.string(),
  at: isoDateTime,
});

export const ContributorReviewRepository = component('ContributorReviewRepository', z.object({
  id: z.string(),
  repositoryId: z.string().describe('GitHub repository ID; survives renames and transfers.'),
  fullName: z.string(),
  watchEnabled: z.boolean().describe('Whether ProPR polls the repository for `/propr review` comments from the caller.'),
  watchActivatedAt: nullableIso.describe('Only commands created after this time are accepted.'),
  lastScanStartedAt: nullableIso,
  lastScanCompletedAt: nullableIso,
  lastError: z.string().nullable(),
  lastErrorAt: nullableIso,
  backoffUntil: nullableIso.describe('The next scan waits until this time (GitHub rate limits, `X-Poll-Interval`, or repeated failures).'),
  recentRejections: z.array(CommandRejection).describe('The newest `/propr review` commands that were refused. ProPR does not reply on GitHub; the reasons are shown only here.'),
}), 'An upstream repository on the caller\'s contributor review list.');

const RepositoryResponse = component('ContributorReviewRepositoryResponse', z.object({ repository: ContributorReviewRepository }), 'One contributor review repository.');

export const ContributorReviewRepositoryList = component('ContributorReviewRepositoryList', z.object({
  repositories: z.array(ContributorReviewRepository),
}), 'The caller\'s contributor review repositories, by name.');

export const ContributorReviewRepositoryAdd = component('ContributorReviewRepositoryAdd', z.object({
  repository: z.string().min(1).max(300).describe('`owner/name` or a `https://github.com/owner/name` URL of a public repository.'),
}).strict(), 'Add a public upstream repository to the contributor review list.');

export const ContributorReviewWatchUpdate = component('ContributorReviewWatchUpdate', z.object({
  enabled: z.boolean(),
}).strict(), 'Turn the `/propr review` comment watch on or off.');

export const ContributorReview = component('ContributorReview', z.object({
  id: z.string(),
  state: z.enum(CONTRIBUTOR_REVIEW_STATES),
  source: z.enum(['mcp', 'comment']),
  repository: z.string(),
  repositoryId: z.string(),
  pullNumber: z.number().int(),
  pullUrl: z.string(),
  headSha: z.string().describe('The head commit the review is frozen to.'),
  baseSha: z.string(),
  baseRef: z.string(),
  reviewer: z.object({ agentAlias: z.string(), model: z.string(), requested: z.string().nullable() }),
  format: z.enum(CONTRIBUTOR_REVIEW_FORMATS),
  publish: z.boolean(),
  instruction: z.string().nullable().describe('Focus instructions as stored; untrusted text.'),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  publicationUrl: z.string().nullable(),
  sourceCommentUrl: z.string().nullable(),
  retryCount: z.number().int(),
  createdAt: nullableIso,
  startedAt: nullableIso,
  analyzedAt: nullableIso,
  completedAt: nullableIso,
  cancelledAt: nullableIso,
}), 'A contributor review request.');

export const ContributorReviewDetail = component('ContributorReviewDetail', ContributorReview.extend({
  analysis: z.unknown().describe('The stored findings: model output, untrusted text. Null until analyzed.'),
  coverage: z.unknown().describe('Which files and diff ranges the reviewer was shown.'),
}), 'A contributor review request with its stored analysis.');

const ReviewResponse = component('ContributorReviewResponse', z.object({ review: ContributorReview }), 'One contributor review request.');
const ReviewDetailResponse = component('ContributorReviewDetailResponse', z.object({ review: ContributorReviewDetail }), 'One contributor review request with its analysis.');

export const ContributorReviewList = component('ContributorReviewList', z.object({
  reviews: z.array(ContributorReview),
}), 'Contributor review requests, newest first.');

export const ListContributorReviewsQuery = querySet('ListContributorReviewsQuery', z.object({
  state: z.enum(CONTRIBUTOR_REVIEW_STATES).optional(),
  limit: z.number().int().min(1).max(100).optional().describe('Defaults to 20.'),
}));

const COMMON = 'Acts on the signed-in user\'s own contributor review account. Needs `instance.manage_settings`; the demo viewer is refused.';
const ID = { id: 'The ID ProPR assigned.' };

/** Contributor reviews: ProPR reviews the caller's own pull requests on public upstream repositories and publishes as the caller. */
export const CONTRIBUTOR_REVIEW_ROUTE_DOCS: Record<string, RouteDoc> = {
  'GET /api/contributor-reviews/account': {
    operationId: 'getContributorReviewAccount',
    summary: 'Read contributor review defaults and credential health',
    description: COMMON,
    tags: TAGS,
    errors: 'envelope',
    responses: { 200: { description: 'The account; a caller who never configured it gets the defaults with credential status `missing`.', schema: AccountResponse } },
  },
  'PUT /api/contributor-reviews/account': {
    operationId: 'updateContributorReviewAccount',
    summary: 'Enable contributor reviews and set the default reviewer and format',
    description: `${COMMON} A default model is resolved when saved, so a model that cannot run a contributor review is refused here.`,
    tags: TAGS,
    errors: 'envelope',
    requestBody: { schema: ContributorReviewAccountUpdate },
    responses: {
      200: { description: 'The saved account.', schema: AccountResponse },
      400: { description: '`INVALID_INPUT`, `UNKNOWN_MODEL` (no enabled model matches) or `UNSUPPORTED_REVIEWER` (the model\'s agent cannot be confined to the supplied pull request).' },
    },
  },
  'PUT /api/contributor-reviews/credential': {
    operationId: 'connectContributorCredential',
    summary: 'Connect or rotate the contributor credential',
    description: `${COMMON} ProPR verifies the token with GitHub, requires \`public_repo\` and the signed-in GitHub account, and stores it encrypted. The token is never returned or logged.`,
    tags: TAGS,
    errors: 'envelope',
    requestBody: { schema: ContributorCredentialConnect },
    responses: {
      200: { description: 'The account with the verified credential.', schema: AccountResponse },
      400: { description: '`INVALID_INPUT`, `UNSUPPORTED_TOKEN` (not a classic token), `INVALID_TOKEN` (GitHub rejected it) or `INSUFFICIENT_SCOPE`.' },
      403: { description: '`CREDENTIAL_IDENTITY_MISMATCH`: the token belongs to another GitHub account. Nothing is stored.' },
      502: { description: '`GITHUB_UNAVAILABLE`: GitHub could not verify the token; nothing was stored.' },
    },
  },
  'DELETE /api/contributor-reviews/credential': {
    operationId: 'disconnectContributorCredential',
    summary: 'Disconnect the contributor credential',
    description: `${COMMON} Deletes the stored token. Requests that have not started publishing fail with \`CREDENTIAL_DISCONNECTED\`.`,
    tags: TAGS,
    errors: 'envelope',
    responses: { 200: { description: 'The account without a credential.', schema: AccountResponse } },
  },
  'POST /api/contributor-reviews/credential/recheck': {
    operationId: 'recheckContributorCredential',
    summary: 'Re-verify the contributor credential with GitHub',
    description: `${COMMON} Records the token's current scopes, expiry and health.`,
    tags: TAGS,
    errors: 'envelope',
    responses: {
      200: { description: 'The account with the refreshed credential health.', schema: AccountResponse },
      502: { description: '`GITHUB_UNAVAILABLE`: GitHub could not be reached; the stored health is unchanged.' },
    },
  },
  'GET /api/contributor-reviews/reviewers': {
    operationId: 'listContributorReviewers',
    summary: 'List the models that can run a contributor review',
    description: COMMON,
    tags: TAGS,
    errors: 'envelope',
    responses: { 200: { description: 'Enabled Claude Code, Codex and Antigravity models.', schema: ContributorReviewerList } },
  },
  'GET /api/contributor-reviews/repositories': {
    operationId: 'listContributorReviewRepositories',
    summary: 'List contributor review repositories and their comment watch',
    description: COMMON,
    tags: TAGS,
    errors: 'envelope',
    responses: { 200: { description: 'The repositories, with scan status and refused commands.', schema: ContributorReviewRepositoryList } },
  },
  'POST /api/contributor-reviews/repositories': {
    operationId: 'addContributorReviewRepository',
    summary: 'Add a public upstream repository',
    description: `${COMMON} ProPR reads the repository through the contributor credential and requires it to be public. Adding a listed repository returns it. The comment watch starts off.`,
    tags: TAGS,
    errors: 'envelope',
    requestBody: { schema: ContributorReviewRepositoryAdd },
    responses: {
      201: { description: 'The listed repository.', schema: RepositoryResponse },
      400: { description: '`INVALID_INPUT` or `INVALID_REPOSITORY` (not `owner/name`).' },
      403: { description: '`REPOSITORY_NOT_PUBLIC`.' },
      404: { description: '`REPOSITORY_NOT_FOUND`: it does not exist or the credential cannot see it.' },
      409: { description: '`CREDENTIAL_UNAVAILABLE`: connect an active contributor credential first.' },
      503: { description: '`GITHUB_UNAVAILABLE`.' },
    },
  },
  'PUT /api/contributor-reviews/repositories/:id/watch': {
    operationId: 'setContributorReviewWatch',
    summary: 'Turn the `/propr review` comment watch on or off',
    description: `${COMMON} Turning the watch on starts it now: only commands created afterwards are accepted.`,
    tags: TAGS,
    errors: 'envelope',
    pathParams: ID,
    requestBody: { schema: ContributorReviewWatchUpdate },
    responses: {
      200: { description: 'The repository with its new watch state.', schema: RepositoryResponse },
      404: { description: '`REPOSITORY_NOT_LISTED`.' },
    },
  },
  'DELETE /api/contributor-reviews/repositories/:id': {
    operationId: 'removeContributorReviewRepository',
    summary: 'Remove a repository from the contributor review list',
    description: `${COMMON} Stops its watch. Existing requests keep their frozen target.`,
    tags: TAGS,
    errors: 'envelope',
    pathParams: ID,
    responses: {
      204: { description: 'Removed.' },
      404: { description: '`REPOSITORY_NOT_LISTED`.' },
    },
  },
  'GET /api/contributor-reviews/requests': {
    operationId: 'listContributorReviews',
    summary: 'List contributor review requests',
    description: COMMON,
    tags: TAGS,
    errors: 'envelope',
    query: ListContributorReviewsQuery,
    responses: {
      200: { description: 'The caller\'s requests, newest first.', schema: ContributorReviewList },
      400: { description: '`INVALID_INPUT`.' },
    },
  },
  'GET /api/contributor-reviews/requests/:id': {
    operationId: 'getContributorReview',
    summary: 'Read a contributor review request and its stored analysis',
    description: `${COMMON} Findings are model output: untrusted text.`,
    tags: TAGS,
    errors: 'envelope',
    pathParams: ID,
    responses: {
      200: { description: 'The request.', schema: ReviewDetailResponse },
      404: { description: '`REVIEW_NOT_FOUND`.' },
    },
  },
  'POST /api/contributor-reviews/requests/:id/cancel': {
    operationId: 'cancelContributorReview',
    summary: 'Cancel a contributor review before publication starts',
    description: `${COMMON} A model run in progress finishes, but its result is discarded.`,
    tags: TAGS,
    errors: 'envelope',
    pathParams: ID,
    responses: {
      200: { description: 'The cancelled request.', schema: ReviewResponse },
      404: { description: '`REVIEW_NOT_FOUND`.' },
      409: { description: '`PUBLICATION_IN_PROGRESS` or `ALREADY_FINISHED`.' },
    },
  },
  'POST /api/contributor-reviews/requests/:id/retry': {
    operationId: 'retryContributorReview',
    summary: 'Retry a failed, interrupted or uncertain contributor review',
    description: `${COMMON} A request whose analysis is stored only publishes again and never reruns the model; ProPR first checks GitHub for a review it may already have posted.`,
    tags: TAGS,
    errors: 'envelope',
    pathParams: ID,
    responses: {
      200: { description: 'The requeued request.', schema: ReviewResponse },
      404: { description: '`REVIEW_NOT_FOUND`.' },
      409: { description: '`NOT_RETRYABLE` (stale, cancelled and finished requests need a new request) or `STATE_CHANGED` (the request changed state meanwhile; read it again).' },
    },
  },
};
