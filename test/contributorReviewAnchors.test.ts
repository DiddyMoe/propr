/**
 * Contributor-review anchors: which finding locations may become native
 * review comments, computed from the PR-files API's patches alone.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAnchorMap, resolveAnchor, type PullRequestFileEntry } from '../src/jobs/contributorReview/anchors.js';
import type { FindingLocation } from '../src/jobs/reviewOutputParser.js';

// src/a.ts, hunk 0: old 10-13, new 10-14; hunk 1: old 40-42, new 41-43.
//   old 10 = new 10 context, old 11 deleted, new 11-12 added, old 12-13 = new 13-14 context;
//   old 40 = new 41 context, old 41 deleted, new 42 added, old 42 = new 43 context.
const MODIFIED_PATCH = [
    '@@ -10,4 +10,5 @@ function a() {',
    ' context10',
    '-deleted11',
    '+added11',
    '+added12',
    ' context12',
    ' context13',
    '@@ -40,3 +41,3 @@',
    ' context40',
    '-deleted41',
    '+added42',
    ' context42',
    '',
].join('\n');

const FILES: PullRequestFileEntry[] = [
    { filename: 'src/a.ts', status: 'modified', patch: MODIFIED_PATCH, additions: 3, deletions: 2, changes: 5 },
    { filename: 'src/new.ts', previous_filename: 'src/old.ts', status: 'renamed', patch: '@@ -5,2 +5,2 @@\n keep5\n-old6\n+new6' },
    { filename: 'src/moved.ts', previous_filename: 'src/orig.ts', status: 'renamed' },
    { filename: 'src/gone.ts', status: 'removed', patch: '@@ -1,2 +0,0 @@\n-one\n-two' },
    { filename: 'src/added.ts', status: 'added', patch: '@@ -0,0 +1,2 @@\n+x\n+y' },
    { filename: 'assets/logo.png', status: 'modified' },
    { filename: 'src/eof.ts', status: 'modified', patch: '@@ -1,2 +1,3 @@\n first\n-last\n\\ No newline at end of file\n+last\n+appended\n\\ No newline at end of file' },
    { filename: 'src/blank.ts', status: 'modified', patch: '@@ -1,3 +1,3 @@\n a\n\n-c\n+C' },
];
const MAP = buildAnchorMap(FILES);

const at = (path: string, side: 'LEFT' | 'RIGHT', line: number, startLine?: number): FindingLocation =>
    ({ path, side, line, ...(startLine !== undefined && { startLine }) });
const reason = (location: FindingLocation) => {
    const resolution = resolveAnchor(MAP, location);
    return resolution.ok ? 'ok' : resolution.reason;
};

describe('contributor review anchors', () => {
    test('added, deleted, and context lines anchor on their own side only', () => {
        assert.deepEqual(resolveAnchor(MAP, at('src/a.ts', 'RIGHT', 11)), { ok: true, comment: { path: 'src/a.ts', line: 11, side: 'RIGHT' } });
        assert.deepEqual(resolveAnchor(MAP, at('src/a.ts', 'LEFT', 11)), { ok: true, comment: { path: 'src/a.ts', line: 11, side: 'LEFT' } });
        // A context line has an old and a new number; each side takes its own.
        assert.equal(reason(at('src/a.ts', 'LEFT', 12)), 'ok');
        assert.equal(reason(at('src/a.ts', 'RIGHT', 14)), 'ok');
        assert.equal(reason(at('src/a.ts', 'LEFT', 14)), 'line_not_in_diff');
        assert.equal(reason(at('src/a.ts', 'RIGHT', 41)), 'ok');
        assert.equal(reason(at('src/a.ts', 'LEFT', 43)), 'line_not_in_diff');
        // Lines between hunks and past the last hunk are not in the diff; the trailing newline adds nothing.
        assert.equal(reason(at('src/a.ts', 'RIGHT', 20)), 'line_not_in_diff');
        assert.equal(reason(at('src/a.ts', 'RIGHT', 44)), 'line_not_in_diff');
        assert.equal(reason(at('src/a.ts', 'RIGHT', 9)), 'line_not_in_diff');
    });

    test('a range anchors only on one side within one hunk', () => {
        assert.deepEqual(resolveAnchor(MAP, at('src/a.ts', 'RIGHT', 14, 10)), {
            ok: true, comment: { path: 'src/a.ts', line: 14, side: 'RIGHT', start_line: 10, start_side: 'RIGHT' },
        });
        assert.deepEqual(resolveAnchor(MAP, at('src/a.ts', 'LEFT', 13, 11)), {
            ok: true, comment: { path: 'src/a.ts', line: 13, side: 'LEFT', start_line: 11, start_side: 'LEFT' },
        });
        assert.equal(reason(at('src/a.ts', 'RIGHT', 42, 12)), 'range_crosses_hunks');
        assert.equal(reason(at('src/a.ts', 'LEFT', 41, 10)), 'range_crosses_hunks');
        // Old line 11 was deleted but new line 14 exists only on the RIGHT: the range mixes sides.
        assert.equal(reason(at('src/a.ts', 'LEFT', 14, 11)), 'range_side_mismatch');
        assert.equal(reason(at('src/a.ts', 'RIGHT', 30, 12)), 'line_not_in_diff');
        assert.equal(reason(at('src/a.ts', 'RIGHT', 10, 12)), 'invalid_range');
        assert.equal(reason(at('src/a.ts', 'RIGHT', 0)), 'invalid_range');
        assert.equal(reason(at('src/a.ts', 'RIGHT', 11.5)), 'invalid_range');
    });

    test('a renamed file anchors under its new path; LEFT lines may name the previous path', () => {
        assert.equal(MAP.files.get('src/new.ts')?.previousPath, 'src/old.ts');
        assert.deepEqual(resolveAnchor(MAP, at('src/old.ts', 'LEFT', 6)), { ok: true, comment: { path: 'src/new.ts', line: 6, side: 'LEFT' } });
        assert.equal(reason(at('src/new.ts', 'LEFT', 6)), 'ok');
        assert.equal(reason(at('src/new.ts', 'RIGHT', 6)), 'ok');
        assert.equal(reason(at('src/old.ts', 'RIGHT', 6)), 'path_not_changed');
        // A rename without content changes has no patch and anchors nothing.
        assert.equal(reason(at('src/moved.ts', 'RIGHT', 1)), 'missing_patch');
        assert.equal(reason(at('src/orig.ts', 'LEFT', 1)), 'missing_patch');
    });

    test('a removed file anchors its deleted LEFT lines only; an added file only RIGHT lines', () => {
        assert.equal(reason(at('src/gone.ts', 'LEFT', 2)), 'ok');
        assert.equal(reason(at('src/gone.ts', 'LEFT', 2, 1)), 'ok');
        assert.equal(reason(at('src/gone.ts', 'RIGHT', 1)), 'line_not_in_diff');
        assert.equal(reason(at('src/added.ts', 'RIGHT', 2, 1)), 'ok');
        assert.equal(reason(at('src/added.ts', 'LEFT', 1)), 'line_not_in_diff');
    });

    test('a file without a patch, a path outside the diff, and a basename-only path never anchor', () => {
        assert.equal(MAP.files.get('assets/logo.png')?.unanchoredReason, 'missing_patch');
        assert.equal(reason(at('assets/logo.png', 'RIGHT', 1)), 'missing_patch');
        assert.equal(reason(at('src/other.ts', 'RIGHT', 11)), 'path_not_changed');
        assert.equal(reason(at('a.ts', 'RIGHT', 11)), 'path_not_changed');
        assert.equal(reason(at('lib/a.ts', 'RIGHT', 11)), 'path_not_changed');
        assert.equal(reason(at('SRC/a.ts', 'RIGHT', 11)), 'path_not_changed');
        assert.equal(reason(at('old.ts', 'LEFT', 6)), 'path_not_changed');
    });

    test('"No newline at end of file" markers and blank context lines do not shift line numbers', () => {
        assert.equal(reason(at('src/eof.ts', 'RIGHT', 2)), 'ok');
        assert.equal(reason(at('src/eof.ts', 'RIGHT', 3)), 'ok');
        assert.equal(reason(at('src/eof.ts', 'RIGHT', 4)), 'line_not_in_diff');
        assert.equal(reason(at('src/eof.ts', 'LEFT', 2)), 'ok');
        assert.equal(reason(at('src/eof.ts', 'LEFT', 3)), 'line_not_in_diff');
        // A context line whose leading space was lost still counts on both sides.
        assert.equal(reason(at('src/blank.ts', 'LEFT', 3)), 'ok');
        assert.equal(reason(at('src/blank.ts', 'RIGHT', 3)), 'ok');
        assert.equal(reason(at('src/blank.ts', 'RIGHT', 2)), 'ok');
        assert.equal(reason(at('src/blank.ts', 'RIGHT', 4)), 'line_not_in_diff');
    });

    test('the first entry for a path wins', () => {
        const map = buildAnchorMap([
            { filename: 'src/a.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' },
            { filename: 'src/a.ts', status: 'modified' },
        ]);
        assert.equal(resolveAnchor(map, at('src/a.ts', 'RIGHT', 1)).ok, true);
    });
});
