/**
 * Publication payloads for a contributor review: one native GitHub review
 * (event `COMMENT`, inline comments where a finding anchors to the diff) or
 * one summary conversation comment. ProPR publishes them with the
 * contributor's own token, so every model-written string is neutralized by
 * `sanitizeUntrustedText` first, and every body carries a request marker that
 * reconciliation and the intake paths recognize.
 */

import { CONTRIBUTOR_REVIEW_MARKER_PREFIX } from '@propr/core';
import type { ActionableFinding, ReviewSuggestion } from '../reviewOutputParser.js';
import { formatRecordFields } from '../reviewRecordFields.js';
import { resolveAnchor, type AnchorMap, type ReviewCommentAnchor } from './anchors.js';

export interface ContributorReviewAnalysis {
    reviewer: { agentAlias: string; model: string; providerModel?: string };
    status: 'valid_with_blockers' | 'valid_clean';
    /** "Overall Evaluation" text from the model (untrusted). */
    overall: string;
    /** F# records, each with an optional location. */
    findings: ActionableFinding[];
    suggestions: ReviewSuggestion[];
    score: number | null;
}

export interface ContributorReviewCoverage {
    /** `changed_files` of the pull request. */
    changedFilesReported: number;
    /** Entries received from the files API. */
    filesListed: number;
    /** GitHub's 3,000-file list cap was reached. */
    fileListCapped: boolean;
    /** Files GitHub sent without a patch: binary, too large, or otherwise without a diff. */
    missingPatchFiles: string[];
    ioGuardOmittedFiles: string[];
    budgetOmittedFiles: string[];
    diffTruncated: boolean;
    trimmedSections: string[];
}

export interface PublicationTarget {
    requestId: string;
    repository: string;
    pullNumber: number;
    headSha: string;
    baseSha: string;
}

/**
 * ProPR's conservative publication budget, not a GitHub limit. It keeps a
 * review readable and leaves headroom below GitHub's own comment-size and
 * request limits; findings beyond it stay in ProPR's stored result.
 */
export const PUBLICATION_BUDGET = {
    maxInlineComments: 30,
    maxCommentChars: 8000,
    maxBodyChars: 60000,
} as const;

export interface NativeReviewComment extends ReviewCommentAnchor {
    body: string;
}

export interface NativeReviewPayload {
    commit_id: string;
    event: 'COMMENT';
    body: string;
    comments?: NativeReviewComment[];
}

export interface NativeReviewBuild {
    payload: NativeReviewPayload;
    inlineFindingIds: string[];
    bodyFindingIds: string[];
    overflowFindingIds: string[];
}

export interface SummaryCommentBuild {
    payload: { body: string };
    bodyFindingIds: string[];
    overflowFindingIds: string[];
}

export function requestMarker(requestId: string, headSha: string): string {
    return `${CONTRIBUTOR_REVIEW_MARKER_PREFIX} request=${requestId} head=${headSha} -->`;
}

export function findingMarker(requestId: string, headSha: string, findingId: string): string {
    return `${CONTRIBUTOR_REVIEW_MARKER_PREFIX} request=${requestId} head=${headSha} finding=${findingId} -->`;
}

const ZERO_WIDTH_SPACE = '​';

/**
 * Neutralize model-written text before ProPR publishes it as the contributor:
 * - `<!--` becomes `&lt;!--`, so the text cannot forge a `propr:` marker or
 *   hide content in an HTML comment;
 * - a zero-width space (U+200B) goes after the `@` of `@user` and
 *   `@org/team`, between `#` and the digits of `#123` and `owner/repo#123`,
 *   inside `GH-123`, and after `github.com` in issue, pull request, and
 *   discussion URLs, so GitHub creates no mention, notification, or
 *   cross-reference backlink;
 * - a zero-width space goes before a `/` that starts a line (after any
 *   indentation or `>`), so no line reads as a slash command such as `/fix`.
 * The rendered text looks unchanged. It applies inside code spans and blocks
 * too, so code copied from a published review can carry the invisible
 * character; that is the price of never pinging anyone.
 */
export function sanitizeUntrustedText(text: string): string {
    return text
        .replace(/<!--/g, '&lt;!--')
        .replace(/@(?=[A-Za-z0-9])/g, `@${ZERO_WIDTH_SPACE}`)
        .replace(/#(?=\d)/g, `#${ZERO_WIDTH_SPACE}`)
        .replace(/\b(GH)-(?=\d)/gi, `$1${ZERO_WIDTH_SPACE}-`)
        .replace(/(github\.com)\/(?=[^\s/]+\/[^\s/]+\/(?:issues|pull|discussions)\/\d)/gi, `$1${ZERO_WIDTH_SPACE}/`)
        .replace(/^([ \t>]*)\//gm, `$1${ZERO_WIDTH_SPACE}/`);
}

/** Sanitized single-line text, e.g. a title, cut to `max` characters. */
function inlineText(text: string, max = 200): string {
    const line = text.replace(/\s+/g, ' ').trim();
    return sanitizeUntrustedText(line.length > max ? `${line.slice(0, max - 1)}…` : line);
}

function codeSpan(text: string): string {
    const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length));
    const fence = '`'.repeat(longestRun + 1);
    const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
    return `${fence}${pad}${text}${pad}${fence}`;
}

const encodePath = (path: string): string => path.split('/')
    .map(segment => encodeURIComponent(segment).replace(/[()]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`))
    .join('/');

interface LinkTarget {
    path: string;
    previousPath?: string;
    side: 'LEFT' | 'RIGHT';
    line: number;
    startLine?: number;
}

/** A Markdown link to the exact commit: head for RIGHT lines, base (and the pre-rename path) for LEFT lines. */
function sourceLink(target: PublicationTarget, link: LinkTarget): string {
    const left = link.side === 'LEFT';
    const path = left ? link.previousPath ?? link.path : link.path;
    const lines = link.startLine === undefined ? `L${link.line}` : `L${link.startLine}-L${link.line}`;
    const url = `https://github.com/${target.repository}/blob/${left ? target.baseSha : target.headSha}/${encodePath(path)}#${lines}`;
    const label = `${path}:${link.startLine === undefined ? link.line : `${link.startLine}-${link.line}`}`;
    return `[${codeSpan(inlineText(label, 300))}](${url})`;
}

function findingFields(finding: ActionableFinding): string {
    return formatRecordFields([
        ['Category', finding.category],
        ['Required behavior', sanitizeUntrustedText(finding.violatedRequirement)],
        ['Evidence', sanitizeUntrustedText(finding.evidence)],
        ['Minimum correction', sanitizeUntrustedText(finding.minimumCorrection)],
    ]);
}

function inlineCommentBody(target: PublicationTarget, finding: ActionableFinding): string {
    return [
        `**${finding.id}: ${inlineText(finding.title, 500)}**`,
        findingFields(finding),
        findingMarker(target.requestId, target.headSha, finding.id),
    ].join('\n\n');
}

function bodyFinding(finding: ActionableFinding, link: string | undefined): string {
    return [
        `#### ${finding.id}: ${inlineText(finding.title, 500)}`,
        findingFields(finding),
        ...(link ? [`Source: ${link}`] : []),
    ].join('\n\n');
}

function suggestionBlock(suggestion: ReviewSuggestion): string {
    return [
        `**${suggestion.id}: ${inlineText(suggestion.title, 500)}**`,
        ...(suggestion.description.trim() ? [sanitizeUntrustedText(suggestion.description.trim())] : []),
    ].join('\n\n');
}

const MAX_LISTED_FILES = 20;

function fileList(paths: readonly string[]): string {
    const shown = paths.slice(0, MAX_LISTED_FILES).map(path => codeSpan(inlineText(path, 200)));
    const more = paths.length - shown.length;
    return `${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}`;
}

function coverageSection(coverage: ContributorReviewCoverage): string {
    const unlisted = Math.max(0, coverage.changedFilesReported - coverage.filesListed);
    const gaps = [
        ...(coverage.fileListCapped
            ? [`- GitHub lists at most 3,000 files of a pull request, and this one reports ${coverage.changedFilesReported} changed files${unlisted > 0 ? `, so ${unlisted} were never reviewed` : ''}.`]
            : unlisted > 0 ? [`- GitHub listed ${coverage.filesListed} of the ${coverage.changedFilesReported} changed files; the rest were never reviewed.`] : []),
        ...(coverage.missingPatchFiles.length > 0
            ? [`- GitHub sent no diff (binary or too large) for ${coverage.missingPatchFiles.length} file(s): ${fileList(coverage.missingPatchFiles)}`] : []),
        ...(coverage.ioGuardOmittedFiles.length > 0
            ? [`- ProPR's input guard left out ${coverage.ioGuardOmittedFiles.length} file(s): ${fileList(coverage.ioGuardOmittedFiles)}`] : []),
        ...(coverage.budgetOmittedFiles.length > 0
            ? [`- ProPR's review budget left out ${coverage.budgetOmittedFiles.length} file(s): ${fileList(coverage.budgetOmittedFiles)}`] : []),
        ...(coverage.diffTruncated ? ['- The diff given to the model was truncated.'] : []),
    ];
    const trimmed = coverage.trimmedSections.length > 0
        ? [`Context sections trimmed to fit the prompt: ${coverage.trimmedSections.map(section => inlineText(section, 100)).join(', ')}.`]
        : [];
    const summary = gaps.length > 0
        ? '**Coverage is incomplete.** This review did not see every change:'
        : `This review covered all ${coverage.changedFilesReported} changed files.`;
    return ['### Coverage', [summary, ...gaps].join('\n'), ...trimmed].join('\n\n');
}

function attribution(target: PublicationTarget, analysis: ContributorReviewAnalysis): string {
    const model = analysis.reviewer.providerModel ?? analysis.reviewer.model;
    return `_ProPR generated this review at the PR author's request with model ${codeSpan(inlineText(model))}`
        + ` (agent ${codeSpan(inlineText(analysis.reviewer.agentAlias))}) for commit ${codeSpan(target.headSha.slice(0, 7))}`
        + ` (${codeSpan(target.headSha)}). It is not a maintainer review._`;
}

interface BodyContent {
    target: PublicationTarget;
    analysis: ContributorReviewAnalysis;
    coverage: ContributorReviewCoverage;
    /** One summary line per finding published as an inline comment. */
    inlineLines: string[];
    /** Rendered findings in body order, with their ids. */
    bodyFindings: Array<{ id: string; text: string }>;
}

interface BodyCut {
    findings: number;
    suggestions: number;
    overallChars: number;
}

function renderBody(content: BodyContent, cut: BodyCut): string {
    const { target, analysis } = content;
    const overall = sanitizeUntrustedText(analysis.overall.trim());
    const overallText = cut.overallChars < overall.length
        ? `${overall.slice(0, cut.overallChars)}…\n\n_The overall evaluation is shortened by ProPR's publication budget; ProPR's stored result keeps it in full._`
        : overall;
    const shownFindings = content.bodyFindings.slice(0, cut.findings);
    const omittedFindings = content.bodyFindings.length - shownFindings.length;
    const findingCount = content.inlineLines.length + content.bodyFindings.length;
    const findings = findingCount === 0 ? ['No findings.'] : [
        `${findingCount} finding(s).`,
        ...(content.inlineLines.length > 0
            ? [`Published as inline comments on the changed lines:\n${content.inlineLines.join('\n')}`] : []),
        ...shownFindings.map(finding => finding.text),
        ...(omittedFindings > 0
            ? [`_${omittedFindings} finding(s) are omitted by ProPR's publication budget and kept in ProPR's stored result: ${content.bodyFindings.slice(cut.findings).map(finding => finding.id).join(', ')}._`]
            : []),
    ];
    const shownSuggestions = analysis.suggestions.slice(0, cut.suggestions);
    const omittedSuggestions = analysis.suggestions.length - shownSuggestions.length;
    const suggestions = analysis.suggestions.length === 0 ? ['No suggestions.'] : [
        ...shownSuggestions.map(suggestionBlock),
        ...(omittedSuggestions > 0
            ? [`_${omittedSuggestions} suggestion(s) are omitted by ProPR's publication budget and kept in ProPR's stored result._`] : []),
    ];
    return [
        `## ProPR review of ${codeSpan(target.headSha.slice(0, 7))}`,
        '### Overall evaluation',
        overallText || '_No overall evaluation._',
        '### Findings',
        ...findings,
        '### Suggestions',
        ...suggestions,
        coverageSection(content.coverage),
        '---',
        attribution(target, analysis),
        requestMarker(target.requestId, target.headSha),
    ].join('\n\n');
}

/**
 * Render the body within `maxBodyChars`, dropping whole trailing suggestions
 * first, then moving whole trailing findings to the overflow, and only then
 * shortening the overall evaluation. Every omission is stated in the body.
 * The remaining parts are bounded by construction (titles and file names are
 * cut, file lists are capped) and are not trimmed further.
 */
function fitBody(content: BodyContent, maxBodyChars: number): { body: string; shownFindings: number } {
    const cut: BodyCut = {
        findings: content.bodyFindings.length,
        suggestions: content.analysis.suggestions.length,
        overallChars: Number.POSITIVE_INFINITY,
    };
    let body = renderBody(content, cut);
    while (body.length > maxBodyChars && cut.suggestions > 0) {
        cut.suggestions -= 1;
        body = renderBody(content, cut);
    }
    while (body.length > maxBodyChars && cut.findings > 0) {
        cut.findings -= 1;
        body = renderBody(content, cut);
    }
    if (body.length > maxBodyChars) {
        const overallLength = sanitizeUntrustedText(content.analysis.overall.trim()).length;
        cut.overallChars = Math.max(0, overallLength - (body.length - maxBodyChars) - 200);
        body = renderBody(content, cut);
    }
    return { body, shownFindings: cut.findings };
}

/**
 * One native review with event `COMMENT`. Findings whose location resolves
 * against `anchorMap` become inline comments, up to the budget; every other
 * finding is rendered in the body, and findings the body cannot hold are
 * listed as overflow. Each finding id lands in exactly one of the three lists.
 */
export function buildNativeReviewPayload(
    target: PublicationTarget,
    analysis: ContributorReviewAnalysis,
    coverage: ContributorReviewCoverage,
    anchorMap: AnchorMap,
): NativeReviewBuild {
    const comments: NativeReviewComment[] = [];
    const inlineLines: string[] = [];
    const inlineFindingIds: string[] = [];
    const bodyFindings: BodyContent['bodyFindings'] = [];
    for (const finding of analysis.findings) {
        const resolution = finding.location ? resolveAnchor(anchorMap, finding.location) : undefined;
        const anchor = resolution?.ok ? resolution.comment : undefined;
        const link = anchor && sourceLink(target, {
            path: anchor.path,
            previousPath: anchorMap.files.get(anchor.path)?.previousPath,
            side: anchor.side,
            line: anchor.line,
            startLine: anchor.start_line,
        });
        const commentBody = anchor ? inlineCommentBody(target, finding) : '';
        if (anchor && link && comments.length < PUBLICATION_BUDGET.maxInlineComments && commentBody.length <= PUBLICATION_BUDGET.maxCommentChars) {
            comments.push({ ...anchor, body: commentBody });
            inlineFindingIds.push(finding.id);
            inlineLines.push(`- ${finding.id}: ${inlineText(finding.title)} (${link})`);
            continue;
        }
        bodyFindings.push({ id: finding.id, text: bodyFinding(finding, link) });
    }
    const { body, shownFindings } = fitBody({ target, analysis, coverage, inlineLines, bodyFindings }, PUBLICATION_BUDGET.maxBodyChars);
    return {
        payload: {
            commit_id: target.headSha,
            event: 'COMMENT',
            body,
            ...(comments.length > 0 && { comments }),
        },
        inlineFindingIds,
        bodyFindingIds: bodyFindings.slice(0, shownFindings).map(finding => finding.id),
        overflowFindingIds: bodyFindings.slice(shownFindings).map(finding => finding.id),
    };
}

/**
 * One summary conversation comment holding every finding. Links use each
 * location as the model wrote it, since no anchor map validates them here.
 */
export function buildSummaryCommentPayload(
    target: PublicationTarget,
    analysis: ContributorReviewAnalysis,
    coverage: ContributorReviewCoverage,
): SummaryCommentBuild {
    const bodyFindings = analysis.findings.map(finding => ({
        id: finding.id,
        text: bodyFinding(finding, finding.location && sourceLink(target, finding.location)),
    }));
    const { body, shownFindings } = fitBody({ target, analysis, coverage, inlineLines: [], bodyFindings }, PUBLICATION_BUDGET.maxBodyChars);
    return {
        payload: { body },
        bodyFindingIds: bodyFindings.slice(0, shownFindings).map(finding => finding.id),
        overflowFindingIds: bodyFindings.slice(shownFindings).map(finding => finding.id),
    };
}
