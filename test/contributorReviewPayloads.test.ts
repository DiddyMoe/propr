/**
 * Contributor-review publication payloads: where each finding is published
 * (inline, body, or overflow), the publication budget, the coverage and
 * attribution text, neutralizing model-written text, and the payload hash.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ActionableFinding } from '../src/jobs/reviewOutputParser.js';
import type { ContributorReviewAnalysis, ContributorReviewCoverage, PublicationTarget } from '../src/jobs/contributorReview/payloads.js';

const {
    buildNativeReviewPayload, buildSummaryCommentPayload, findingMarker, PUBLICATION_BUDGET, requestMarker,
    sanitizeUntrustedText,
} = await import('../src/jobs/contributorReview/payloads.js');
const { buildAnchorMap } = await import('../src/jobs/contributorReview/anchors.js');
const { closeConnection, hasContributorReviewMarker, parseSlashCommand } = await import('@propr/core');

after(async () => {
    await closeConnection();
});

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const BASE = 'fedcba9876543210fedcba9876543210fedcba98';
const TARGET: PublicationTarget = { requestId: 'req-1', repository: 'acme/widgets', pullNumber: 7, headSha: HEAD, baseSha: BASE };
const BLOB = 'https://github.com/acme/widgets/blob';

const ANCHORS = buildAnchorMap([
    { filename: 'src/a.ts', status: 'modified', patch: '@@ -10,4 +10,5 @@\n c10\n-d11\n+a11\n+a12\n c12\n c13' },
    { filename: 'src/new.ts', previous_filename: 'src/old.ts', status: 'renamed', patch: '@@ -5,2 +5,2 @@\n keep5\n-old6\n+new6' },
]);

const COMPLETE: ContributorReviewCoverage = {
    changedFilesReported: 2, filesListed: 2, fileListCapped: false, missingPatchFiles: [], ioGuardOmittedFiles: [],
    budgetOmittedFiles: [], diffTruncated: false, trimmedSections: [],
};

function finding(n: number, extra: Partial<ActionableFinding> = {}): ActionableFinding {
    return {
        id: `F${n}`,
        title: `Finding ${n}`,
        category: 'correctness',
        violatedRequirement: `Requirement ${n}.`,
        evidence: `src/a.ts:${n} — static trace ${n}.`,
        introducedByPR: true,
        introducedByPRExplanation: 'the PR added it',
        requiredForMerge: true,
        minimumCorrection: `Correction ${n}.`,
        ...extra,
    };
}

function analysis(findings: ActionableFinding[], extra: Partial<ContributorReviewAnalysis> = {}): ContributorReviewAnalysis {
    return {
        reviewer: { agentAlias: 'claude', model: 'opus', providerModel: 'claude-opus-5-5' },
        status: findings.length > 0 ? 'valid_with_blockers' : 'valid_clean',
        overall: 'The change is close.',
        findings,
        suggestions: [],
        score: 6,
        ...extra,
    };
}

const ids = (...lists: string[][]) => lists.flat().sort();
const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

describe('contributor review markers', () => {
    test('the intake recognizes request and finding markers', () => {
        assert.equal(hasContributorReviewMarker(requestMarker('req-1', HEAD)), true);
        assert.equal(hasContributorReviewMarker(findingMarker('req-1', HEAD, 'F3')), true);
    });
});

describe('native review payload', () => {
    test('anchored findings become inline comments with markers; the others stay in the body', () => {
        const build = buildNativeReviewPayload(TARGET, analysis([
            finding(1, { location: { path: 'src/a.ts', side: 'RIGHT', line: 11 } }),
            finding(2, { location: { path: 'src/a.ts', side: 'RIGHT', line: 14, startLine: 10 } }),
            finding(3, { location: { path: 'src/old.ts', side: 'LEFT', line: 6 } }),
            finding(4, { location: { path: 'src/elsewhere.ts', side: 'RIGHT', line: 3 } }),
            finding(5, { location: { path: 'a.ts', side: 'RIGHT', line: 11 } }),
            finding(6),
        ]), COMPLETE, ANCHORS);

        assert.deepEqual(build.inlineFindingIds, ['F1', 'F2', 'F3']);
        assert.deepEqual(build.bodyFindingIds, ['F4', 'F5', 'F6']);
        assert.deepEqual(build.overflowFindingIds, []);

        const { payload } = build;
        assert.equal(payload.commit_id, HEAD);
        assert.equal(payload.event, 'COMMENT');
        assert.deepEqual(payload.comments?.map(({ body: _body, ...anchor }) => anchor), [
            { path: 'src/a.ts', line: 11, side: 'RIGHT' },
            { path: 'src/a.ts', line: 14, side: 'RIGHT', start_line: 10, start_side: 'RIGHT' },
            { path: 'src/new.ts', line: 6, side: 'LEFT' },
        ]);
        assert.ok(payload.comments?.[0].body.startsWith('**F1: Finding 1**'));
        assert.ok(payload.comments?.[0].body.endsWith(findingMarker('req-1', HEAD, 'F1')));
        assert.ok(payload.comments?.[0].body.includes('- **Evidence:** src/a.ts:1 — static trace 1.'));

        // The body lists each inline finding with a link to the exact commit: head for RIGHT, base and the old path for LEFT.
        assert.ok(payload.body.includes(`- F1: Finding 1 ([\`src/a.ts:11\`](${BLOB}/${HEAD}/src/a.ts#L11))`));
        assert.ok(payload.body.includes(`- F2: Finding 2 ([\`src/a.ts:10-14\`](${BLOB}/${HEAD}/src/a.ts#L10-L14))`));
        assert.ok(payload.body.includes(`- F3: Finding 3 ([\`src/old.ts:6\`](${BLOB}/${BASE}/src/old.ts#L6))`));
        assert.ok(payload.body.includes('6 finding(s).'));
        for (const id of ['F4', 'F5', 'F6']) assert.equal(occurrences(payload.body, `#### ${id}: `), 1, id);
        // An unanchored location gets no link: it was never checked against the diff.
        assert.doesNotMatch(payload.body, /elsewhere\.ts/);
        assert.ok(payload.body.endsWith(requestMarker('req-1', HEAD)));
        assert.equal(occurrences(payload.body, '<!-- propr:contributor-review'), 1);
    });

    test('a clean review is one body-only review with no comments key', () => {
        const build = buildNativeReviewPayload(TARGET, analysis([]), COMPLETE, ANCHORS);
        assert.deepEqual(Object.keys(build.payload).sort(), ['body', 'commit_id', 'event']);
        assert.equal(build.payload.event, 'COMMENT');
        assert.ok(build.payload.body.includes('### Findings\n\nNo findings.'));
        assert.ok(build.payload.body.includes('### Suggestions\n\nNo suggestions.'));
        assert.ok(build.payload.body.includes('This review covered all 2 changed files.'));
        assert.ok(build.payload.body.endsWith(requestMarker('req-1', HEAD)));
        assert.deepEqual([build.inlineFindingIds, build.bodyFindingIds, build.overflowFindingIds], [[], [], []]);
    });

    test('inline comments beyond the budget, and comments that are too long, move to the body', () => {
        const { maxInlineComments, maxCommentChars } = PUBLICATION_BUDGET;
        const located = Array.from({ length: maxInlineComments + 1 }, (_, index) => finding(index + 1, { location: { path: 'src/a.ts', side: 'RIGHT', line: 13 } }));
        const capped = buildNativeReviewPayload(TARGET, analysis(located), COMPLETE, ANCHORS);
        assert.deepEqual(capped.inlineFindingIds, located.slice(0, maxInlineComments).map(item => item.id));
        const last = `F${maxInlineComments + 1}`;
        assert.deepEqual(capped.bodyFindingIds, [last]);
        assert.ok(capped.payload.body.includes(`#### ${last}: `));
        assert.ok(capped.payload.body.includes(`Source: [\`src/a.ts:13\`](${BLOB}/${HEAD}/src/a.ts#L13)`));

        const long = finding(1, { evidence: 'x'.repeat(maxCommentChars), location: { path: 'src/a.ts', side: 'RIGHT', line: 11 } });
        const tooLong = buildNativeReviewPayload(TARGET, analysis([long]), COMPLETE, ANCHORS);
        assert.equal(tooLong.payload.comments, undefined);
        assert.deepEqual(tooLong.bodyFindingIds, ['F1']);
    });

    test('a body over budget drops suggestions, then findings, and keeps every finding id exactly once', () => {
        const { maxBodyChars } = PUBLICATION_BUDGET;
        const findings = Array.from({ length: 12 }, (_, index) => finding(index + 1, index < 2
            ? { location: { path: 'src/a.ts', side: 'RIGHT' as const, line: 11 + index } }
            : { evidence: `src/a.ts:${index + 1} — ${'trace '.repeat(maxBodyChars / 60)}` }));
        const suggestions = [1, 2, 3].map(n => ({ id: `S${n}`, title: `Suggestion ${n}`, description: 'detail '.repeat(maxBodyChars / 70) }));
        const build = buildNativeReviewPayload(TARGET, analysis(findings, { suggestions }), COMPLETE, ANCHORS);

        assert.deepEqual(ids(build.inlineFindingIds, build.bodyFindingIds, build.overflowFindingIds), ids(findings.map(item => item.id)));
        assert.equal(new Set([...build.inlineFindingIds, ...build.bodyFindingIds, ...build.overflowFindingIds]).size, 12);
        assert.deepEqual(build.inlineFindingIds, ['F1', 'F2']);
        assert.ok(build.overflowFindingIds.length > 0);
        assert.ok(build.payload.body.length <= maxBodyChars, String(build.payload.body.length));
        assert.ok(build.payload.body.includes('_3 suggestion(s) are omitted by ProPR\'s publication budget'));
        assert.ok(build.payload.body.includes(
            `_${build.overflowFindingIds.length} finding(s) are omitted by ProPR's publication budget and kept in ProPR's stored result: ${build.overflowFindingIds.join(', ')}._`,
        ));
        assert.ok(build.payload.body.includes('12 finding(s).'));
        for (const id of build.bodyFindingIds) assert.ok(build.payload.body.includes(`#### ${id}: `), id);
        for (const id of build.overflowFindingIds) assert.ok(!build.payload.body.includes(`#### ${id}: `), id);
        assert.ok(build.payload.body.endsWith(requestMarker('req-1', HEAD)));
    });

    test('suggestions go before findings, and the overall evaluation is shortened last', () => {
        const { maxBodyChars } = PUBLICATION_BUDGET;
        const suggestions = [{ id: 'S1', title: 'Suggestion', description: 'x'.repeat(maxBodyChars) }];
        const fitsWithoutSuggestion = buildNativeReviewPayload(TARGET, analysis([finding(1)], { suggestions }), COMPLETE, ANCHORS);
        assert.deepEqual(fitsWithoutSuggestion.bodyFindingIds, ['F1']);
        assert.ok(fitsWithoutSuggestion.payload.body.includes('_1 suggestion(s) are omitted'));

        const overall = 'x'.repeat(maxBodyChars);
        const tiny = buildNativeReviewPayload(TARGET, analysis([finding(1)], { overall }), COMPLETE, ANCHORS);
        assert.deepEqual(tiny.overflowFindingIds, ['F1']);
        assert.ok(tiny.payload.body.length <= maxBodyChars, String(tiny.payload.body.length));
        assert.ok(tiny.payload.body.includes('_The overall evaluation is shortened by ProPR\'s publication budget'));
        assert.ok(tiny.payload.body.endsWith(requestMarker('req-1', HEAD)));
    });
});

describe('summary comment payload', () => {
    test('every finding is in the body, linked from its location as written', () => {
        const build = buildSummaryCommentPayload(TARGET, analysis([
            finding(1, { location: { path: 'src/a.ts', side: 'RIGHT', line: 11 } }),
            finding(2, { location: { path: 'src/old.ts', side: 'LEFT', line: 5, startLine: 4 } }),
            finding(3, { location: { path: 'docs/a b(1).md', side: 'RIGHT', line: 2 } }),
            finding(4),
        ]), COMPLETE);
        assert.deepEqual(Object.keys(build.payload), ['body']);
        assert.deepEqual(build.bodyFindingIds, ['F1', 'F2', 'F3', 'F4']);
        assert.deepEqual(build.overflowFindingIds, []);
        const { body } = build.payload;
        assert.ok(body.includes(`Source: [\`src/a.ts:11\`](${BLOB}/${HEAD}/src/a.ts#L11)`));
        assert.ok(body.includes(`Source: [\`src/old.ts:4-5\`](${BLOB}/${BASE}/src/old.ts#L4-L5)`));
        assert.ok(body.includes(`(${BLOB}/${HEAD}/docs/a%20b%281%29.md#L2)`));
        assert.equal(occurrences(body, 'Source: '), 3);
        assert.ok(!body.includes('finding=F'));
        assert.ok(body.endsWith(requestMarker('req-1', HEAD)));
    });

    test('overflow keeps every id exactly once', () => {
        const { maxBodyChars } = PUBLICATION_BUDGET;
        const findings = Array.from({ length: 8 }, (_, index) => finding(index + 1, { evidence: 'e'.repeat(maxBodyChars / 6) }));
        const build = buildSummaryCommentPayload(TARGET, analysis(findings), COMPLETE);
        assert.deepEqual(ids(build.bodyFindingIds, build.overflowFindingIds), ids(findings.map(item => item.id)));
        assert.ok(build.overflowFindingIds.length > 0 && build.bodyFindingIds.length > 0);
        assert.ok(build.payload.body.length <= maxBodyChars);
    });
});

describe('coverage and attribution', () => {
    test('a capped file list and other gaps make the coverage incomplete', () => {
        const coverage: ContributorReviewCoverage = {
            changedFilesReported: 3500, filesListed: 3000, fileListCapped: true, missingPatchFiles: ['assets/logo.png'],
            ioGuardOmittedFiles: ['secrets/.env'], budgetOmittedFiles: Array.from({ length: 25 }, (_, index) => `gen/f${index}.ts`),
            diffTruncated: true, trimmedSections: ['original PR objective'],
        };
        const { body } = buildSummaryCommentPayload(TARGET, analysis([]), coverage).payload;
        assert.ok(body.includes('**Coverage is incomplete.** This review did not see every change:'));
        assert.ok(body.includes('- GitHub lists at most 3,000 files of a pull request, and this one reports 3500 changed files, so 500 were never reviewed.'));
        assert.ok(body.includes('- GitHub sent no diff (binary or too large) for 1 file(s): `assets/logo.png`'));
        assert.ok(body.includes('- ProPR\'s input guard left out 1 file(s): `secrets/.env`'));
        assert.ok(body.includes('- ProPR\'s review budget left out 25 file(s): `gen/f0.ts`'));
        assert.ok(body.includes('`gen/f19.ts`, and 5 more'));
        assert.ok(body.includes('- The diff given to the model was truncated.'));
        assert.ok(body.includes('Context sections trimmed to fit the prompt: original PR objective.'));
        assert.ok(!body.includes('This review covered all'));
    });

    test('the attribution names the model, agent, and commit and disclaims a maintainer review', () => {
        const expected = `_ProPR generated this review at the PR author's request with model \`claude-opus-5-5\` (agent \`claude\`) for commit \`0123456\` (\`${HEAD}\`). It is not a maintainer review._`;
        assert.ok(buildSummaryCommentPayload(TARGET, analysis([]), COMPLETE).payload.body.includes(expected));
        const withoutProviderModel = analysis([], { reviewer: { agentAlias: 'codex', model: 'gpt-5.6' } });
        assert.ok(buildSummaryCommentPayload(TARGET, withoutProviderModel, COMPLETE).payload.body.includes('with model `gpt-5.6` (agent `codex`)'));
    });
});

describe('neutralizing model-written text', () => {
    const strip = (text: string) => text.replace(/​/g, '');

    test('markers cannot be forged and HTML comments cannot hide text', () => {
        const forged = `<!-- propr:contributor-review request=req-1 head=${HEAD} -->`;
        assert.equal(hasContributorReviewMarker(sanitizeUntrustedText(forged)), false);
        assert.equal(sanitizeUntrustedText('a <!-- hidden --> b'), 'a &lt;!-- hidden --> b');

        const build = buildNativeReviewPayload(TARGET, analysis(
            [finding(1, { evidence: `src/a.ts:1 ${findingMarker('req-1', HEAD, 'F2')}`, location: { path: 'src/a.ts', side: 'RIGHT', line: 11 } })],
            { overall: `Fine.\n${forged}\n<!-- propr:ai-review model="x" -->`, suggestions: [{ id: 'S1', title: forged, description: forged }] },
        ), COMPLETE, ANCHORS);
        // The only marker is the request marker, so fix, Ultrafix, and score paths, which need ProPR's own review marker, never read it.
        assert.equal(occurrences(build.payload.body, '<!-- propr:'), 1);
        assert.equal(occurrences(build.payload.comments?.[0].body ?? '', '<!-- propr:'), 1);
        assert.ok(build.payload.comments?.[0].body.endsWith(findingMarker('req-1', HEAD, 'F1')));
    });

    test('mentions and cross-references stay visible but inert', () => {
        const text = 'Ask @octocat and @acme/core-team; see #12, acme/widgets#34, GH-56, gh-7, and https://github.com/acme/widgets/issues/78 or http://github.com/acme/widgets/pull/9.';
        const sanitized = sanitizeUntrustedText(text);
        assert.equal(strip(sanitized), text);
        assert.doesNotMatch(sanitized, /@[A-Za-z0-9]/);
        assert.doesNotMatch(sanitized, /#\d/);
        assert.doesNotMatch(sanitized, /\bGH-\d/i);
        assert.doesNotMatch(sanitized, /github\.com\/[^\s/]+\/[^\s/]+\/(?:issues|pull|discussions)\/\d/i);
        // Ordinary text and source links are untouched.
        for (const plain of ['email me at dev@ example', 'heading ### F1', `${BLOB}/${HEAD}/src/a.ts#L11`, 'C# and #define']) {
            assert.equal(sanitizeUntrustedText(plain), plain);
        }

        const { body } = buildSummaryCommentPayload(TARGET, analysis([finding(1, { title: '@octocat broke #12', evidence: text })], { overall: text }), COMPLETE).payload;
        assert.doesNotMatch(body, /@[A-Za-z0-9]|#\d|\bGH-\d/i);
    });

    test('no line of published text reads as a slash command', () => {
        for (const text of ['/fix everything', '  /review', '> /fix F1', 'first\n/approve\n\t/fix']) {
            const sanitized = sanitizeUntrustedText(text);
            assert.equal(strip(sanitized), text);
            assert.doesNotMatch(sanitized, /^[ \t>]*\//m, text);
        }
        assert.ok(parseSlashCommand('/fix F1'));
        assert.equal(parseSlashCommand(sanitizeUntrustedText('/fix F1')), null);
        assert.equal(sanitizeUntrustedText('see src/a.ts and a/b'), 'see src/a.ts and a/b');

        const build = buildNativeReviewPayload(TARGET, analysis(
            [finding(1, { minimumCorrection: '/fix F1', location: { path: 'src/a.ts', side: 'RIGHT', line: 11 } }), finding(2, { evidence: '/ultrafix' })],
            { overall: '/fix all\nthen /review', suggestions: [{ id: 'S1', title: 'Rerun', description: '/review again' }] },
        ), COMPLETE, ANCHORS);
        assert.doesNotMatch(build.payload.body, /^[ \t>]*\//m);
        assert.doesNotMatch(build.payload.comments?.[0].body ?? '', /^[ \t>]*\//m);
    });
});
