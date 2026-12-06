/**
 * Deterministic map of the lines a native GitHub review comment can anchor
 * to, built from the PR-files API's unified-diff patches. A model-supplied
 * finding location becomes an inline comment only when it names lines this
 * map holds; anything else stays in the review body.
 */

import type { FindingLocation } from '../reviewOutputParser.js';

/** One entry of GitHub's list-pull-request-files response, as received. */
export interface PullRequestFileEntry {
    filename: string;
    previous_filename?: string;
    status: string;
    /** The raw unified-diff patch; GitHub omits it for binary and very large files. */
    patch?: string;
    additions?: number;
    deletions?: number;
    changes?: number;
}

export type DiffSide = 'LEFT' | 'RIGHT';

/** Commentable lines of one changed file, each mapped to the index of the hunk that shows it. */
export interface FileAnchors {
    /** The canonical (new) path every review comment on this file uses. */
    path: string;
    previousPath?: string;
    status: string;
    /** Why the file has no anchors at all; absent when its patch was parsed. */
    unanchoredReason?: 'missing_patch';
    /** Old-file line numbers of deleted and context lines. */
    left: ReadonlyMap<number, number>;
    /** New-file line numbers of added and context lines; empty for a removed file. */
    right: ReadonlyMap<number, number>;
}

export interface AnchorMap {
    files: ReadonlyMap<string, FileAnchors>;
}

/** The anchor fields of a pull-request review comment; ProPR never uses the legacy `position`. */
export interface ReviewCommentAnchor {
    path: string;
    line: number;
    side: DiffSide;
    start_line?: number;
    start_side?: DiffSide;
}

export type AnchorRejectionReason =
    | 'path_not_changed'
    | 'missing_patch'
    | 'line_not_in_diff'
    | 'range_crosses_hunks'
    | 'range_side_mismatch'
    | 'invalid_range';

export type AnchorResolution =
    | { ok: true; comment: ReviewCommentAnchor }
    | { ok: false; reason: AnchorRejectionReason };

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parse one patch into its commentable lines. Hunk header counts bound each
 * hunk, so a trailing newline or a context line whose leading space was lost
 * cannot shift later line numbers, and `\ No newline at end of file` lines
 * are skipped.
 */
function parsePatch(patch: string): { left: Map<number, number>; right: Map<number, number> } {
    const left = new Map<number, number>();
    const right = new Map<number, number>();
    let hunk = -1;
    let oldLine = 0;
    let newLine = 0;
    let oldRemaining = 0;
    let newRemaining = 0;
    for (const line of patch.split('\n')) {
        const header = HUNK_HEADER_RE.exec(line);
        if (header) {
            hunk += 1;
            oldLine = Number(header[1]);
            oldRemaining = header[2] === undefined ? 1 : Number(header[2]);
            newLine = Number(header[3]);
            newRemaining = header[4] === undefined ? 1 : Number(header[4]);
            continue;
        }
        if (hunk < 0 || line.startsWith('\\')) continue;
        const marker = line === '' ? ' ' : line[0];
        if (marker === '+' && newRemaining > 0) {
            right.set(newLine++, hunk);
            newRemaining -= 1;
        } else if (marker === '-' && oldRemaining > 0) {
            left.set(oldLine++, hunk);
            oldRemaining -= 1;
        } else if (marker === ' ' && oldRemaining > 0 && newRemaining > 0) {
            left.set(oldLine++, hunk);
            right.set(newLine++, hunk);
            oldRemaining -= 1;
            newRemaining -= 1;
        }
    }
    return { left, right };
}

/**
 * Index the changed files by their canonical `filename`. A renamed file keeps
 * its `previous_filename` for LEFT lookups and base-commit links; a removed
 * file anchors only LEFT lines; a file without a patch has no anchors.
 */
export function buildAnchorMap(files: readonly PullRequestFileEntry[]): AnchorMap {
    const anchors = new Map<string, FileAnchors>();
    for (const file of files) {
        if (anchors.has(file.filename)) continue;
        const base = {
            path: file.filename,
            status: file.status,
            ...(file.previous_filename && { previousPath: file.previous_filename }),
        };
        if (typeof file.patch !== 'string') {
            anchors.set(file.filename, { ...base, unanchoredReason: 'missing_patch', left: new Map(), right: new Map() });
            continue;
        }
        const { left, right } = parsePatch(file.patch);
        anchors.set(file.filename, { ...base, left, right: file.status === 'removed' ? new Map() : right });
    }
    return { files: anchors };
}

/** The file a location names: its canonical path, or for LEFT lines the exact previous path of a rename. */
function findFile(map: AnchorMap, location: FindingLocation): FileAnchors | undefined {
    const direct = map.files.get(location.path);
    if (direct || location.side !== 'LEFT') return direct;
    for (const file of map.files.values()) {
        if (file.previousPath === location.path) return file;
    }
    return undefined;
}

/**
 * Resolve a finding location to a review-comment anchor. A single line must
 * be commentable on its side. A range is valid only when both ends are on the
 * same side within one hunk; hunk numbering on a side is contiguous, so every
 * line between them is then commentable too.
 */
export function resolveAnchor(map: AnchorMap, location: FindingLocation): AnchorResolution {
    const file = findFile(map, location);
    if (!file) return { ok: false, reason: 'path_not_changed' };
    if (file.unanchoredReason) return { ok: false, reason: file.unanchoredReason };
    const { line, side } = location;
    const start = location.startLine ?? line;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(line) || start < 1 || start > line) {
        return { ok: false, reason: 'invalid_range' };
    }
    const lines = side === 'LEFT' ? file.left : file.right;
    const otherSide = side === 'LEFT' ? file.right : file.left;
    const startHunk = lines.get(start);
    const endHunk = lines.get(line);
    if (startHunk === undefined || endHunk === undefined) {
        // One end of a range exists only on the other side: the range mixes deleted and added lines.
        const mixed = start < line && (startHunk !== undefined || endHunk !== undefined)
            && otherSide.has(startHunk === undefined ? start : line);
        return { ok: false, reason: mixed ? 'range_side_mismatch' : 'line_not_in_diff' };
    }
    if (startHunk !== endHunk) return { ok: false, reason: 'range_crosses_hunks' };
    return {
        ok: true,
        comment: {
            path: file.path,
            line,
            side,
            ...(start < line && { start_line: start, start_side: side }),
        },
    };
}
