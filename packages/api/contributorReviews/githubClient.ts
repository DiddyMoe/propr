/**
 * GitHub access bound to one contributor credential. Every contributor-review
 * read and write goes through this client so no path can fall back to an App
 * installation token or another account. Errors carry GitHub's status and
 * pacing headers, never the token or GitHub's response text.
 */

const GITHUB_API = 'https://api.github.com';
const TIMEOUT_MS = 20_000;

export interface GitHubResult {
  status: number;
  headers: Headers;
  /** Parsed JSON body; `null` for 204, 304, and empty bodies. */
  body: unknown;
}

export class GitHubRequestError extends Error {
  /** Milliseconds to wait before retrying, from Retry-After or the rate-limit reset. */
  readonly retryAfterMs: number | null;

  constructor(
    readonly status: number,
    method: string,
    path: string,
    details: { retryAfterMs?: number | null; cause?: unknown } = {},
  ) {
    super(`GitHub ${method} ${path} failed (HTTP ${status})`, { cause: details.cause });
    this.name = 'GitHubRequestError';
    this.retryAfterMs = details.retryAfterMs ?? null;
  }

  /**
   * The request may have reached GitHub, so a write's effect is unknown: no
   * response, a server error, or a success whose body could not be read.
   */
  get ambiguous(): boolean {
    return this.status === 0 || this.status >= 500 || (this.status >= 200 && this.status < 300);
  }
}

export interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  /** Statuses returned as results instead of thrown (for example 304, 404). */
  accept?: number[];
}

/** Milliseconds until GitHub allows another request, or null when it gave no hint. */
export function retryDelayFromHeaders(headers: Headers, now = Date.now()): number | null {
  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  }
  if (headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(headers.get('x-ratelimit-reset'));
    if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - now);
  }
  return null;
}

export class ContributorGitHub {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async request(method: string, path: string, options: RequestOptions = {}): Promise<GitHubResult> {
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${this.token}`,
      'user-agent': 'ProPR',
      'x-github-api-version': '2022-11-28',
      ...options.headers,
    };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    let response: Response;
    try {
      response = await this.fetchImpl(`${GITHUB_API}${path}`, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new GitHubRequestError(0, method, pathOnly(path), { cause: error });
    }
    const accepted = response.ok || options.accept?.includes(response.status);
    if (!accepted) {
      await response.body?.cancel().catch(() => undefined);
      throw new GitHubRequestError(response.status, method, pathOnly(path), { retryAfterMs: retryDelayFromHeaders(response.headers) });
    }
    const text = response.status === 204 || response.status === 304 ? '' : await response.text();
    let body: unknown = null;
    if (text) {
      try { body = JSON.parse(text); }
      catch (error) { throw new GitHubRequestError(response.status, method, pathOnly(path), { cause: error }); }
    }
    return { status: response.status, headers: response.headers, body };
  }

  async get(path: string, options: Omit<RequestOptions, 'body'> = {}): Promise<GitHubResult> {
    return this.request('GET', path, options);
  }

  async post(path: string, body: unknown): Promise<GitHubResult> {
    return this.request('POST', path, { body });
  }

  /** GraphQL query; GraphQL-level errors throw like HTTP errors. */
  async graphql(query: string, variables: Record<string, unknown>): Promise<unknown> {
    const result = await this.request('POST', '/graphql', { body: { query, variables } });
    const body = result.body as { data?: unknown; errors?: unknown[] } | null;
    if (!body || (Array.isArray(body.errors) && body.errors.length > 0)) {
      throw new GitHubRequestError(result.status, 'POST', '/graphql');
    }
    return body.data;
  }
}

function pathOnly(path: string): string {
  const query = path.indexOf('?');
  return query === -1 ? path : path.slice(0, query);
}

/** `owner/repo` with both parts URL-encoded for a REST path. */
export function repoPath(fullName: string): string {
  const [owner, repo] = fullName.split('/');
  return `/repos/${encodeURIComponent(owner ?? '')}/${encodeURIComponent(repo ?? '')}`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
