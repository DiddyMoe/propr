/**
 * The public pull-request snapshot a contributor review analyzes, read only
 * through the contributor's credential from the allowlisted upstream
 * repository. Source content comes from the accepted head commit, which GitHub
 * serves from the upstream repository for fork pull requests too.
 */

import { createHash } from 'node:crypto';
import { type ContributorGitHub, GitHubRequestError, isRecord, repoPath } from '../../../packages/api/contributorReviews/githubClient.js';
import { ContributorReviewError } from '../../../packages/api/contributorReviews/types.js';
import { formatFileContents, selectContentFiles } from '../prFileUtils.js';
import type { PullRequestFileEntry } from './anchors.js';

/** GitHub's pull-request files endpoint returns at most 3,000 files, even with pagination. */
export const MAX_LISTED_FILES = 3000;
const FILES_PER_PAGE = 100;
const MAX_CONTENT_FILE_BYTES = 50_000;

export interface PullSnapshot {
    title: string;
    body: string;
    /** GitHub's `changed_files`, which counts files the list cap leaves out. */
    changedFiles: number;
    files: PullRequestFileEntry[];
    /** Full head content of up to ten changed files, formatted for the prompt. */
    fileContents: string;
}

interface PullHead {
    headSha: string;
    title: string;
    body: string;
    changedFiles: number;
}

async function readPullHead(github: ContributorGitHub, repository: string, pullNumber: number): Promise<PullHead> {
    const { body } = await github.get(`${repoPath(repository)}/pulls/${pullNumber}`);
    if (!isRecord(body) || !isRecord(body.head) || typeof body.head.sha !== 'string') {
        throw new Error('GitHub returned a pull request without a head commit');
    }
    return {
        headSha: body.head.sha,
        title: typeof body.title === 'string' ? body.title : '',
        body: typeof body.body === 'string' ? body.body : '',
        changedFiles: typeof body.changed_files === 'number' ? body.changed_files : 0,
    };
}

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

function parseFileEntry(value: unknown): PullRequestFileEntry | null {
    if (!isRecord(value) || typeof value.filename !== 'string' || typeof value.status !== 'string') return null;
    return {
        filename: value.filename,
        status: value.status,
        ...(typeof value.previous_filename === 'string' && { previous_filename: value.previous_filename }),
        ...(typeof value.patch === 'string' && { patch: value.patch }),
        additions: count(value.additions),
        deletions: count(value.deletions),
        changes: count(value.changes),
    };
}

/** Every changed file GitHub lists for the pull request, up to its 3,000-file cap. */
export async function listPullFiles(github: ContributorGitHub, repository: string, pullNumber: number): Promise<PullRequestFileEntry[]> {
    const files: PullRequestFileEntry[] = [];
    for (let page = 1; files.length < MAX_LISTED_FILES; page += 1) {
        const { body } = await github.get(`${repoPath(repository)}/pulls/${pullNumber}/files?per_page=${FILES_PER_PAGE}&page=${page}`);
        if (!Array.isArray(body)) throw new Error('GitHub returned an unexpected pull request file list');
        for (const entry of body) {
            const file = parseFileEntry(entry);
            if (file) files.push(file);
        }
        if (body.length < FILES_PER_PAGE) break;
    }
    return files;
}

function contentPath(filename: string): string {
    return filename.split('/').map(encodeURIComponent).join('/');
}

/** Head content of a few changed files; a file GitHub will not serve as text is left out, as in ordinary reviews. */
async function readFileContents(github: ContributorGitHub, repository: string, headSha: string, files: PullRequestFileEntry[]): Promise<string> {
    const contents = new Map<string, string>();
    for (const file of selectContentFiles(files)) {
        const result = await github.get(`${repoPath(repository)}/contents/${contentPath(file.filename)}?ref=${headSha}`, { accept: [404] })
            .catch((error: unknown) => {
                if (error instanceof GitHubRequestError && error.status < 500 && error.status !== 401 && error.status !== 429) return null;
                throw error;
            });
        const data = result?.status === 200 ? result.body : null;
        if (!isRecord(data) || typeof data.content !== 'string' || data.encoding !== 'base64') continue;
        if (count(data.size) > MAX_CONTENT_FILE_BYTES) continue;
        contents.set(file.filename, Buffer.from(data.content, 'base64').toString('utf-8'));
    }
    return formatFileContents(contents);
}

/**
 * Reads the pull request at the accepted head. The file list is addressed by
 * pull-request number, so the head is read again afterwards: a push while
 * reading makes the request stale instead of mixing two revisions.
 */
export async function readPullSnapshot(
    github: ContributorGitHub,
    target: { repository: string; pullNumber: number; headSha: string },
): Promise<PullSnapshot> {
    const before = await readPullHead(github, target.repository, target.pullNumber);
    assertHead(before.headSha, target.headSha);
    const files = await listPullFiles(github, target.repository, target.pullNumber);
    const fileContents = await readFileContents(github, target.repository, target.headSha, files);
    const after = await readPullHead(github, target.repository, target.pullNumber);
    assertHead(after.headSha, target.headSha);
    return { title: after.title, body: after.body, changedFiles: Math.max(after.changedFiles, files.length), files, fileContents };
}

function assertHead(current: string, accepted: string): void {
    if (current === accepted) return;
    throw new ContributorReviewError('HEAD_MOVED', `The pull request moved from ${accepted.slice(0, 12)} to ${current.slice(0, 12)} while ProPR read it. Request a new review for the new head.`, 409, { stale: true });
}

/** Identifies the exact patch the reviewer saw, so publication anchors only to an identical diff. */
export function patchDigest(patch: string): string {
    return createHash('sha256').update(patch).digest('hex');
}
