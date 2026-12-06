/**
 * Fakes shared by the contributor-review job and publication tests: an
 * in-memory SQLite records store, a stateful GitHub REST fake bound to one
 * pull request, a request-row factory, and a review the parser accepts.
 */
import knex, { type Knex } from 'knex';
import type { Logger } from 'pino';
import { up } from '../../packages/core/src/db/migrations/20261206000000_add_contributor_reviews.js';
import { ContributorGitHub } from '../../packages/api/contributorReviews/githubClient.js';
import type { VerifiedTarget } from '../../packages/api/contributorReviews/admission.js';
import type { ContributorReviewRecords, NewContributorRequest } from '../../packages/api/contributorReviews/records.js';
import type { ContributorRequestRow } from '../../packages/api/contributorReviews/types.js';

export const OWNER = '4242';
export const PUBLISHER_ID = 4242;
export const REPOSITORY = 'acme/widgets';
export const PULL = 7;
export const HEAD = '0123456789abcdef0123456789abcdef01234567';
export const BASE = 'fedcba9876543210fedcba9876543210fedcba98';
export const MOVED_HEAD = '1111111111111111111111111111111111111111';
export const CREDENTIAL_REVISION = 3;

/** Added lines 11 and 12 on the RIGHT side; line 99 is outside every hunk. */
export const PATCH_A = '@@ -10,4 +10,5 @@\n c10\n-d11\n+a11\n+a12\n c12\n c13';

export interface FakeFile {
    filename: string;
    status: string;
    patch?: string;
    additions?: number;
    deletions?: number;
    changes?: number;
}

export const DEFAULT_FILES: FakeFile[] = [{ filename: 'src/a.ts', status: 'modified', patch: PATCH_A, additions: 2, deletions: 1, changes: 3 }];

/** A review the shared parser accepts: F1 anchors to an added line, F2 names a line outside the diff. */
export const REVIEW_TEXT = [
    '## Overall Evaluation',
    'The change is close; one blocker remains.',
    '',
    '## Actionable Findings',
    '### F1: Guard the empty list',
    '- **category:** correctness',
    '- **violatedRequirement:** The new branch must handle an empty list.',
    '- **evidence:** src/a.ts:11 — the added line indexes the list without a length check.',
    '- **introducedByPR:** true — the PR added this line.',
    '- **requiredForMerge:** true',
    '- **minimumCorrection:** Return early when the list is empty.',
    '- **location:** RIGHT `src/a.ts`:11',
    '',
    '### F2: Keep the old default',
    '- **category:** correctness',
    '- **violatedRequirement:** Callers rely on the previous default.',
    '- **evidence:** src/a.ts:99 — the default value changed.',
    '- **introducedByPR:** true — the PR changed the default.',
    '- **requiredForMerge:** true',
    '- **minimumCorrection:** Restore the previous default.',
    '- **location:** RIGHT `src/a.ts`:99',
    '',
    '## Suggestions and Follow-ups',
    '### S1: Cover the empty list',
    'Add a test for an empty input.',
    '',
    '## Score',
    'Score: 6/10',
].join('\n');

export const silentLogger = {
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
    child() { return silentLogger; },
} as unknown as Logger;

export async function createDatabase(): Promise<Knex> {
    const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await up(database);
    return database;
}

let sequence = 0;

/** A new request for pull request 7 by its author, with a unique ID and source key. */
export function newRequest(overrides: Partial<NewContributorRequest> = {}): NewContributorRequest {
    sequence += 1;
    return {
        id: `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
        owner_id: OWNER,
        source: 'mcp',
        source_key: `key-${sequence}`,
        input_hash: null,
        mcp_operation_id: null,
        source_comment_id: null,
        source_comment_node_id: null,
        source_comment_url: null,
        source_comment_created_at: null,
        credential_github_user_id: String(PUBLISHER_ID),
        credential_revision: CREDENTIAL_REVISION,
        repository_id: '900',
        repository: REPOSITORY,
        pull_number: PULL,
        pull_id: '9001',
        pr_author_id: String(PUBLISHER_ID),
        head_sha: HEAD,
        base_sha: BASE,
        base_ref: 'main',
        // A contributor without push access opens from a fork; every read and write still targets the upstream repository.
        head_repository: 'contributor/widgets',
        agent_alias: 'claude',
        model: 'opus',
        model_requested: null,
        format: 'inline',
        instruction: null,
        publish: true,
        ...overrides,
    };
}

export async function insertRequest(records: ContributorReviewRecords, overrides: Partial<NewContributorRequest> = {}): Promise<ContributorRequestRow> {
    const { row } = await records.insert(newRequest(overrides));
    return row;
}

/** What the fake does with the next POST: whether the write lands, and what GitHub answers. */
export interface PostOutcome {
    land: boolean;
    respond: 'created' | 'network-error' | 'unreadable' | number;
}

export interface RecordedCall {
    method: string;
    path: string;
    body: unknown;
}

type Landed = Record<string, unknown> & { id: number };

const json = (status: number, value: unknown): Response =>
    new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

/**
 * GitHub's REST API for one pull request, as the contributor sees it. POSTed
 * reviews and comments land and appear in later listings unless
 * `hiddenListingReads` hides them (GitHub's listing lag).
 */
export class FakeGitHub {
    readonly calls: RecordedCall[] = [];
    readonly reviews: Landed[] = [];
    readonly reviewComments = new Map<number, Landed[]>();
    readonly issueComments: Landed[] = [];
    /** The head the pull request reports; a list lets successive reads see a push. */
    heads: string[] = [HEAD];
    files: FakeFile[] = DEFAULT_FILES;
    title = 'Add the empty-list branch';
    description = 'Handles the new input shape.';
    /** Outcomes for successive POSTs; a POST with none queued is created normally. */
    postOutcomes: PostOutcome[] = [];
    /** Listing reads of reviews or comments that return an empty page. */
    hiddenListingReads = 0;
    /** Status for every GET whose path starts with the key, e.g. a 401 on the pull request read. */
    readonly getFailures = new Map<string, number>();
    private nextId = 5000;

    readonly fetch: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const method = init?.method ?? 'GET';
        const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        const path = `${url.pathname}${url.search}`;
        this.calls.push({ method, path, body });
        if (method === 'POST') return this.post(url.pathname, body);
        for (const [prefix, status] of this.getFailures) {
            if (url.pathname.startsWith(prefix)) return json(status, { message: 'refused' });
        }
        return this.get(url);
    };

    client(): ContributorGitHub {
        return new ContributorGitHub('ghp_fake_token_for_tests', this.fetch);
    }

    verified(): VerifiedTarget {
        return {
            credential: { token: 'ghp_fake_token_for_tests', githubUserId: String(PUBLISHER_ID), login: 'contributor', revision: CREDENTIAL_REVISION },
            github: this.client(),
            repository: REPOSITORY,
            route: null,
        } as VerifiedTarget;
    }

    posts(): RecordedCall[] {
        return this.calls.filter(call => call.method === 'POST');
    }

    private readonly base = `/repos/acme/widgets`;

    private get(url: URL): Response {
        const path = url.pathname;
        if (path === `${this.base}/pulls/${PULL}`) {
            const head = this.heads.length > 1 ? this.heads.shift()! : this.heads[0];
            return json(200, { number: PULL, head: { sha: head }, title: this.title, body: this.description, changed_files: this.files.length });
        }
        if (path === `${this.base}/pulls/${PULL}/files`) {
            return json(200, url.searchParams.get('page') === '1' ? this.files : []);
        }
        if (path.startsWith(`${this.base}/contents/`)) return json(404, { message: 'Not Found' });
        if (path === `${this.base}/pulls/${PULL}/reviews`) return json(200, this.listing(this.reviews));
        const reviewComments = path.match(/\/pulls\/\d+\/reviews\/(\d+)\/comments$/);
        if (reviewComments) return json(200, this.reviewComments.get(Number(reviewComments[1])) ?? []);
        if (path === `${this.base}/issues/${PULL}/comments`) return json(200, this.listing(this.issueComments));
        return json(404, { message: `unexpected GET ${path}` });
    }

    private listing(items: Landed[]): Landed[] {
        if (this.hiddenListingReads > 0) {
            this.hiddenListingReads -= 1;
            return [];
        }
        return items;
    }

    private post(path: string, body: unknown): Response {
        const outcome = this.postOutcomes.shift() ?? { land: true, respond: 'created' };
        const payload = body as { body: string; commit_id?: string; comments?: Array<{ path: string; line: number; side: string; body: string }> };
        let created: Landed | null = null;
        if (outcome.land) {
            const id = (this.nextId += 1);
            if (path === `${this.base}/pulls/${PULL}/reviews`) {
                created = {
                    id, user: { id: PUBLISHER_ID }, body: payload.body, commit_id: payload.commit_id, state: 'COMMENTED',
                    html_url: `https://github.com/acme/widgets/pull/${PULL}#pullrequestreview-${id}`,
                };
                this.reviews.push(created);
                this.reviewComments.set(id, (payload.comments ?? []).map(comment => ({
                    id: (this.nextId += 1), body: comment.body, path: comment.path, line: comment.line, side: comment.side,
                })));
            } else if (path === `${this.base}/issues/${PULL}/comments`) {
                created = { id, user: { id: PUBLISHER_ID }, body: payload.body, html_url: `https://github.com/acme/widgets/pull/${PULL}#issuecomment-${id}` };
                this.issueComments.push(created);
            } else {
                return json(404, { message: `unexpected POST ${path}` });
            }
        }
        if (outcome.respond === 'network-error') throw new TypeError('fetch failed');
        if (outcome.respond === 'unreadable') return new Response('<html>proxy page</html>', { status: 201 });
        if (outcome.respond === 'created') return created ? json(201, created) : json(500, { message: 'fake misconfigured' });
        return json(outcome.respond, { message: 'refused' });
    }
}
