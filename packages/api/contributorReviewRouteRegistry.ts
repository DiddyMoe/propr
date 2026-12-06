import { withDemoViewerBoundary } from './demoViewerRoutes.js';
import { requireManageSettings } from './permissionGuards.js';
import type { RouteEntry } from './routeRegistry.js';
import type { createContributorReviewRoutes } from './routes/contributorReviewRoutes.js';

/**
 * Settings → Contributor reviews. Requesting contributor reviews is limited to
 * instance administrators, so every route needs `instance.manage_settings`, and
 * each acts only on the caller's own account. The demo viewer is refused: the
 * routes hold a real GitHub credential.
 */
export function createContributorReviewRouteEntries(routes: ReturnType<typeof createContributorReviewRoutes>): RouteEntry[] {
  return ([
    ['get', '/api/contributor-reviews/account', requireManageSettings, routes.getAccount],
    ['put', '/api/contributor-reviews/account', requireManageSettings, routes.updateAccount],
    ['put', '/api/contributor-reviews/credential', requireManageSettings, routes.connectCredential],
    ['delete', '/api/contributor-reviews/credential', requireManageSettings, routes.disconnectCredential],
    ['post', '/api/contributor-reviews/credential/recheck', requireManageSettings, routes.recheckCredential],
    ['get', '/api/contributor-reviews/reviewers', requireManageSettings, routes.listReviewers],
    ['get', '/api/contributor-reviews/repositories', requireManageSettings, routes.listRepositories],
    ['post', '/api/contributor-reviews/repositories', requireManageSettings, routes.addRepository],
    ['put', '/api/contributor-reviews/repositories/:id/watch', requireManageSettings, routes.setRepositoryWatch],
    ['delete', '/api/contributor-reviews/repositories/:id', requireManageSettings, routes.removeRepository],
    ['get', '/api/contributor-reviews/requests', requireManageSettings, routes.listRequests],
    ['get', '/api/contributor-reviews/requests/:id', requireManageSettings, routes.getRequest],
    ['post', '/api/contributor-reviews/requests/:id/cancel', requireManageSettings, routes.cancelRequest],
    ['post', '/api/contributor-reviews/requests/:id/retry', requireManageSettings, routes.retryRequest],
  ] satisfies RouteEntry[]).map(withDemoViewerBoundary);
}
