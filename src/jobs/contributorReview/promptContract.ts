/**
 * Prompt text for the optional F# `location` field that contributor reviews
 * ask for. The parser accepts the grammar described here, drops any value it
 * cannot read without rejecting the review, and anchors a location only when
 * it names lines of the diff the reviewer was given.
 */
export const FINDING_LOCATION_PROMPT_CONTRACT = [
    '### Finding locations',
    '',
    'Each `### F#` record may add one optional `location` field, after its other fields, naming the single primary changed line, or one contiguous range of changed lines, that the finding is about. For example:',
    '',
    '```text',
    '- **location:** RIGHT `src/foo.ts`:42',
    '- **location:** LEFT `src/foo.ts`:40-42',
    '```',
    '',
    '- Use `RIGHT` with the new-file line number for an added line or an unchanged context line of the supplied diff.',
    '- Use `LEFT` with the old-file line number for a deleted line.',
    '- Give the path exactly as the diff names it; for a renamed file, the new path.',
    '- A range stays on one side and inside one hunk of the diff, smaller line number first.',
    '- Name only lines that appear in the supplied diff. Omit the field when you are unsure, when the finding concerns lines outside the diff, or when no single line or range is primary. Never guess a line number.',
    '',
    'A location only places the finding beside that line. The `evidence` field must still cite the file and line in full.',
].join('\n');
