/**
 * Markdown section and record helpers shared by the review contracts, plus the
 * diagnostics that explain why a review response was rejected.
 */

import { extractRecordFields, hasRecordFieldHeader } from './reviewRecordFields.js';

/** Why a review response was rejected: the section, the record within it, and the rule it broke. */
export interface ReviewRejection {
    section: string;
    record?: string;
    rule: string;
}

/**
 * Collects the first rejection reason of a parse, plus the suggestions it
 * published verbatim because their bodies were malformed.
 */
export interface ParseDiagnostics {
    rejection?: ReviewRejection;
    degradedSuggestions: string[];
}

export function reject(diagnostics: ParseDiagnostics | undefined, rejection: ReviewRejection): null {
    if (diagnostics && !diagnostics.rejection) diagnostics.rejection = rejection;
    return null;
}

export function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function extractMarkdownSection(body: string, heading: string): string {
    const headingRe = new RegExp(`^##[ \\t]+${escapeRegExp(heading)}(?:[ \\t]+.*)?$`, 'im');
    const match = headingRe.exec(body);
    if (!match) return '';
    const contentStart = match.index + match[0].length;
    const rest = body.slice(contentStart);
    const nextHeading = /^##\s+/m.exec(rest);
    return (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim();
}

export interface MarkdownRecord {
    id: string;
    title: string;
    body: string;
}

export function extractMarkdownRecords(section: string, prefix: 'F' | 'S'): MarkdownRecord[] {
    const headingRe = new RegExp(`^###[ \\t]+(${prefix}\\d+)[ \\t]*(?::|[-—])[ \\t]*(.+)$`, 'gim');
    const matches = [...section.matchAll(headingRe)];
    return matches.map((match, index) => ({
        id: match[1].toUpperCase(),
        title: match[2].trim(),
        body: section.slice(
            (match.index ?? 0) + match[0].length,
            matches[index + 1]?.index ?? section.length,
        ).trim(),
    }));
}

export function hasExactlyOneSection(body: string, heading: string): boolean {
    const headingRe = new RegExp(`^##[ \\t]+${escapeRegExp(heading)}[ \\t]*$`, 'gim');
    return [...body.matchAll(headingRe)].length === 1;
}

export function hasExpectedSections(body: string, headings: readonly string[]): boolean {
    const sectionMatches = headings.map(heading => {
        const headingRe = new RegExp(`^##[ \\t]+${escapeRegExp(heading)}[ \\t]*$`, 'im');
        return headingRe.exec(body);
    });
    const actualHeadings = [...body.matchAll(/^##[ \t]+(.+?)[ \t]*$/gm)]
        .map(match => match[1].trim());

    return sectionMatches.every((match): match is RegExpExecArray => match !== null)
        && sectionMatches.every((match, index) => index === 0 || match!.index > sectionMatches[index - 1]!.index)
        && headings.every(heading => hasExactlyOneSection(body, heading))
        && actualHeadings.length === headings.length
        && actualHeadings.every((heading, index) => heading === headings[index]);
}

export function hasSequentialRecordHeadings(
    section: string,
    records: MarkdownRecord[],
    prefix: 'F' | 'S',
    options: { requireFirstId?: number } = {},
): boolean {
    const allRecordHeadings = [
        ...section.matchAll(new RegExp(`^###[ \\t]+${prefix}\\d+\\b.*$`, 'gim')),
    ];
    const firstNumber = Number.parseInt(records[0]?.id.slice(1) ?? '', 10);
    return allRecordHeadings.length === records.length
        && Number.isInteger(firstNumber)
        && firstNumber >= 1
        && (options.requireFirstId === undefined || firstNumber === options.requireFirstId)
        && records.every((record, index) => record.id === `${prefix}${firstNumber + index}`);
}

// `category` is optional in both contracts so records written before it parse.
export const MACHINE_FINDING_FIELDS: ReadonlySet<string> = new Set([
    'category',
    'violatedrequirement',
    'evidence',
    'introducedbypr',
    'requiredformerge',
    'minimumcorrection',
    'reraises',
]);

/**
 * The optional F# field naming the one changed line a finding is about.
 * Contributor reviews ask for it; the public comment contract never renders
 * it. It is kept out of `MACHINE_FINDING_FIELDS` because suggestion bodies
 * reserve those names, and a `Location:` bullet in an ordinary review's
 * suggestion prose must keep rendering as prose.
 */
export const FINDING_LOCATION_FIELD = 'location';

/** Every field an F# record of the machine contract may carry. */
const MACHINE_FINDING_RECORD_FIELDS: ReadonlySet<string> = new Set([...MACHINE_FINDING_FIELDS, FINDING_LOCATION_FIELD]);

export const PUBLIC_FINDING_FIELDS: ReadonlySet<string> = new Set(['category', 'requiredbehavior', 'evidence', 'minimumfix', 'reraises']);

/**
 * The one changed line, or same-side contiguous range, a finding is about:
 * `RIGHT` numbers lines of the head file, `LEFT` lines of the base file.
 * `startLine` is present only for a range and is always less than `line`.
 */
export interface FindingLocation {
    path: string;
    side: 'LEFT' | 'RIGHT';
    line: number;
    startLine?: number;
}

const LOCATION_FIELD_KEYS: ReadonlySet<string> = new Set([FINDING_LOCATION_FIELD]);
const LOCATION_SIDE_RE = /^(LEFT|RIGHT)[ \t]+(.+)$/i;
const LOCATION_TARGET_RE = /^(.+):(\d{1,9})(?:-(\d{1,9}))?$/;

/** A repository-relative path as GitHub lists it: no absolute, `.` or `..` segments, backslashes, or control characters. */
function isRepositoryPath(path: string): boolean {
    // eslint-disable-next-line no-control-regex -- control characters are exactly what this rejects
    return !path.startsWith('/') && !/[\\\u0000-\u001f\u007f]/.test(path)
        && path.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

/**
 * The optional `location` field, e.g. ``RIGHT `src/foo.ts`:42`` or
 * `LEFT src/foo.ts:40-42`. Backticks are optional and the side is
 * case-insensitive. Any value that is not exactly one such location yields
 * undefined: the finding stays valid and is published without an anchor.
 */
export function parseFindingLocation(value: string | undefined): FindingLocation | undefined {
    if (value === undefined || value.includes('\n')) return undefined;
    const sided = LOCATION_SIDE_RE.exec(value.trim());
    const target = sided && LOCATION_TARGET_RE.exec(sided[2].replace(/`/g, '').trim().replace(/\.$/, ''));
    if (!sided || !target) return undefined;
    const path = target[1].trim();
    const first = Number.parseInt(target[2], 10);
    const last = target[3] === undefined ? first : Number.parseInt(target[3], 10);
    if (!isRepositoryPath(path) || first < 1 || last < first) return undefined;
    return {
        path,
        side: sided[1].toUpperCase() === 'LEFT' ? 'LEFT' : 'RIGHT',
        line: last,
        ...(first < last && { startLine: first }),
    };
}

/**
 * The record body without its `location` fields, or null when a location
 * field has unindented continuation text, which would otherwise attach to
 * another field or vanish.
 */
function withoutLocationFields(body: string): string | null {
    const kept: string[] = [];
    let inLocation = false;
    for (const line of body.replace(/\r\n?/g, '\n').split('\n')) {
        if (hasRecordFieldHeader(line, LOCATION_FIELD_KEYS)) {
            inLocation = true;
            continue;
        }
        if (inLocation && (line.trim() === '' || /^[ \t]/.test(line))) continue;
        if (inLocation && !hasRecordFieldHeader(line, MACHINE_FINDING_FIELDS)) return null;
        inLocation = false;
        kept.push(line);
    }
    return kept.join('\n');
}

/**
 * Machine F# fields. A location that breaks the field grammar, such as a
 * repeated `location` line, drops only the location. The record is rejected
 * only when the location's extent is unclear; see {@link withoutLocationFields}.
 */
export function extractMachineFindingFields(body: string): Map<string, string> | null {
    const fields = extractRecordFields(body, MACHINE_FINDING_RECORD_FIELDS);
    if (fields || !hasRecordFieldHeader(body, LOCATION_FIELD_KEYS)) return fields;
    const withoutLocation = withoutLocationFields(body);
    return withoutLocation === null ? null : extractRecordFields(withoutLocation, MACHINE_FINDING_FIELDS);
}
