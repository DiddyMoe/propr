import type { Request, Response } from 'express';
import { z } from 'zod';
import { logger } from '@propr/core';
import { githubFailure } from '../contributorReviews/admission.js';
import { ContributorCredentialStore } from '../contributorReviews/credentialStore.js';
import { ContributorGitHub, GitHubRequestError } from '../contributorReviews/githubClient.js';
import { type ContributorReviewEnqueue, enqueueStoredRequest } from '../contributorReviews/queue.js';
import { ContributorReviewRecords, reviewNotFound } from '../contributorReviews/records.js';
import { ContributorRepositoryStore, normalizeFullName, projectRepository, readPublicRepository } from '../contributorReviews/repositories.js';
import { confinableReviewerChoices, enabledReviewers, type ReviewerRoute } from '../contributorReviews/reviewers.js';
import { CONTRIBUTOR_REVIEW_FORMATS, CONTRIBUTOR_REVIEW_STATES, ContributorReviewError } from '../contributorReviews/types.js';
import { projectRequest, projectRequestDetail } from '../contributorReviews/views.js';

export interface ContributorReviewRouteDeps {
  credentials?: ContributorCredentialStore;
  repositories?: ContributorRepositoryStore;
  records?: ContributorReviewRecords;
  enqueue?: ContributorReviewEnqueue;
  reviewers?: {
    resolve(requested: string): Promise<ReviewerRoute>;
    list(): Promise<ReviewerRoute[]>;
  };
  fetchImpl?: typeof fetch;
}

const settingsBody = z.object({
  enabled: z.boolean().optional(),
  defaultModel: z.string().trim().max(200).nullable().optional(),
  defaultFormat: z.enum(CONTRIBUTOR_REVIEW_FORMATS).optional(),
}).strict();
// Classic PATs are 40 characters; the bound only stops oversized bodies before verification.
const credentialBody = z.object({ token: z.string().min(1).max(255) }).strict();
const repositoryBody = z.object({ repository: z.string().min(1).max(300) }).strict();
const watchBody = z.object({ enabled: z.boolean() }).strict();
const listQuery = z.object({
  state: z.enum(CONTRIBUTOR_REVIEW_STATES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

class RouteInputError extends Error {}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const field = issue?.path.join('.') || 'body';
  throw new RouteInputError(`${field}: ${issue?.message ?? 'invalid value'}`);
}

/**
 * Errors answer with the `ErrorEnvelope`. Contributor-review messages are
 * written by ProPR for the owner, so they pass through; GitHub failures and
 * unexpected errors get a fixed message.
 */
function sendError(res: Response, error: unknown): void {
  if (error instanceof RouteInputError) {
    res.status(400).json({ code: 'INVALID_INPUT', message: error.message });
    return;
  }
  if (error instanceof ContributorReviewError) {
    res.status(error.status).json({ code: error.code, message: error.message });
    return;
  }
  if (error instanceof GitHubRequestError) {
    res.status(503).json({ code: 'GITHUB_UNAVAILABLE', message: 'GitHub did not answer the contributor review request.', hint: 'Try again shortly.' });
    return;
  }
  logger.error({ err: error }, 'Contributor review route failed');
  res.status(500).json({ code: 'INTERNAL_ERROR', message: 'The contributor review request failed.' });
}

type OwnerHandler = (req: Request, res: Response, ownerId: string) => Promise<void>;

/** Every contributor review route acts on the signed-in user's own account, keyed by GitHub user ID. */
function ownerRoute(handler: OwnerHandler) {
  return async (req: Request, res: Response): Promise<void> => {
    const ownerId = req.user?.id ? String(req.user.id) : '';
    if (!ownerId) {
      res.status(401).json({ code: 'UNAUTHORIZED', message: 'Authentication required.' });
      return;
    }
    try {
      await handler(req, res, ownerId);
    } catch (error) {
      sendError(res, error);
    }
  };
}

function repositoryNotListed(): ContributorReviewError {
  return new ContributorReviewError('REPOSITORY_NOT_LISTED', 'That repository is not on your contributor review list.', 404);
}

/**
 * Settings → Contributor reviews: the signed-in administrator's contributor
 * credential, defaults, repository allowlist with its comment watch, and
 * request history. The token is accepted only by `PUT /credential` and is never
 * returned, logged, or echoed in an error.
 */
export function createContributorReviewRoutes(deps: ContributorReviewRouteDeps = {}) {
  const credentials = deps.credentials ?? new ContributorCredentialStore();
  const repositories = deps.repositories ?? new ContributorRepositoryStore();
  const records = deps.records ?? new ContributorReviewRecords();
  const reviewers = deps.reviewers ?? { resolve: (requested: string) => enabledReviewers.resolve(requested), list: confinableReviewerChoices };
  const fetchImpl = deps.fetchImpl ?? fetch;

  return {
    getAccount: ownerRoute(async (_req, res, ownerId) => {
      res.json({ account: await credentials.view(ownerId) });
    }),

    /** A default reviewer is resolved now, so a model that cannot run is refused here instead of at review time. */
    updateAccount: ownerRoute(async (req, res, ownerId) => {
      const body = parse(settingsBody, req.body);
      let defaultModel = body.defaultModel;
      if (defaultModel) {
        const route = await reviewers.resolve(defaultModel);
        defaultModel = `${route.agentAlias}:${route.model}`;
      }
      const patch = {
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(defaultModel !== undefined ? { defaultModel: defaultModel || null } : {}),
        ...(body.defaultFormat !== undefined ? { defaultFormat: body.defaultFormat } : {}),
      };
      res.json({ account: await credentials.updateSettings(ownerId, patch) });
    }),

    connectCredential: ownerRoute(async (req, res, ownerId) => {
      const { token } = parse(credentialBody, req.body);
      res.json({ account: await credentials.connect(ownerId, token) });
    }),

    disconnectCredential: ownerRoute(async (_req, res, ownerId) => {
      res.json({ account: await credentials.disconnect(ownerId) });
    }),

    recheckCredential: ownerRoute(async (_req, res, ownerId) => {
      res.json({ account: await credentials.recheck(ownerId) });
    }),

    listReviewers: ownerRoute(async (_req, res) => {
      const choices = await reviewers.list();
      res.json({ reviewers: choices.map(choice => ({ ...choice, value: `${choice.agentAlias}:${choice.model}` })) });
    }),

    listRepositories: ownerRoute(async (_req, res, ownerId) => {
      res.json({ repositories: (await repositories.list(ownerId)).map(projectRepository) });
    }),

    /** Reads the repository through the contributor credential, so only a public repository the token can see is listed. */
    addRepository: ownerRoute(async (req, res, ownerId) => {
      const fullName = normalizeFullName(parse(repositoryBody, req.body).repository);
      const credential = await credentials.load(ownerId);
      const repository = await readPublicRepository(new ContributorGitHub(credential.token, fetchImpl), { fullName })
        .catch((error: unknown) => githubFailure(error, credentials, credential, ownerId));
      res.status(201).json({ repository: projectRepository(await repositories.add(ownerId, repository)) });
    }),

    setRepositoryWatch: ownerRoute(async (req, res, ownerId) => {
      const { enabled } = parse(watchBody, req.body);
      const row = await repositories.setWatch(ownerId, String(req.params.id), enabled);
      if (!row) throw repositoryNotListed();
      res.json({ repository: projectRepository(row) });
    }),

    removeRepository: ownerRoute(async (req, res, ownerId) => {
      if (!await repositories.remove(ownerId, String(req.params.id))) throw repositoryNotListed();
      res.status(204).end();
    }),

    listRequests: ownerRoute(async (req, res, ownerId) => {
      const query = parse(listQuery, req.query);
      const rows = await records.listForOwner(ownerId, { limit: query.limit, ...(query.state ? { states: [query.state] } : {}) });
      res.json({ reviews: rows.map(projectRequest) });
    }),

    /** The stored findings are model output: untrusted text the page shows as data. */
    getRequest: ownerRoute(async (req, res, ownerId) => {
      const row = await records.getForOwner(ownerId, String(req.params.id));
      if (!row) throw reviewNotFound();
      res.json({ review: projectRequestDetail(row) });
    }),

    cancelRequest: ownerRoute(async (req, res, ownerId) => {
      res.json({ review: projectRequest(await records.cancel(ownerId, String(req.params.id))) });
    }),

    retryRequest: ownerRoute(async (req, res, ownerId) => {
      const row = await records.retry(ownerId, String(req.params.id));
      await enqueueStoredRequest(records, row, deps.enqueue);
      res.json({ review: projectRequest((await records.getForOwner(ownerId, row.id)) ?? row) });
    }),
  };
}
