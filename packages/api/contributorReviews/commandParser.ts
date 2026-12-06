import { CONTRIBUTOR_REVIEW_FORMATS, type ContributorReviewFormat, MAX_INSTRUCTION_CHARS } from './types.js';

/**
 * `/propr review [model=X] [format=inline|summary]` on the first nonblank line,
 * at column one. Quoted (`>`) or fenced lines, and indented code, never start a
 * command because the command must open the line. Lines after the command line
 * are focus instructions and cannot change authorization or runtime settings.
 */
const COMMAND = /^\/propr[ \t]+review(?=$|[ \t])/;
const MODEL_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}$/;

export type ParsedContributorCommand =
  | { ok: true; model: string | null; format: ContributorReviewFormat | null; instruction: string | null }
  | { ok: false; code: string; message: string };

const USAGE = 'Use /propr review [model=<model>] [format=inline|summary], with focus instructions on the following lines.';

function refuse(code: string, message: string): ParsedContributorCommand {
  return { ok: false, code, message: `${message} ${USAGE}` };
}

/**
 * Parses a contributor review command. Returns null for a comment that is not
 * a command, and a refusal for a command with unknown, repeated, or invalid
 * options. The caller resolves the model; nothing here calls a model.
 */
export function parseContributorCommand(body: string): ParsedContributorCommand | null {
  const lines = body.replace(/^\uFEFF/, '').split(/\r?\n/);
  const index = lines.findIndex(line => line.trim() !== '');
  if (index === -1) return null;
  const commandLine = lines[index] ?? '';
  const match = COMMAND.exec(commandLine);
  if (!match) return null;

  let model: string | null = null;
  let format: ContributorReviewFormat | null = null;
  const seen = new Set<string>();
  for (const token of commandLine.slice(match[0].length).trim().split(/[ \t]+/).filter(Boolean)) {
    const separator = token.indexOf('=');
    const name = separator === -1 ? token : token.slice(0, separator);
    const value = separator === -1 ? '' : token.slice(separator + 1);
    if (name !== 'model' && name !== 'format') return refuse('UNKNOWN_OPTION', `Unknown option “${token.slice(0, 60)}”.`);
    if (seen.has(name)) return refuse('DUPLICATE_OPTION', `The ${name} option appears more than once.`);
    seen.add(name);
    if (name === 'model') {
      if (!MODEL_VALUE.test(value)) return refuse('INVALID_MODEL', `“${value.slice(0, 60)}” is not a model name.`);
      model = value;
      continue;
    }
    const knownFormat = CONTRIBUTOR_REVIEW_FORMATS.find(candidate => candidate === value);
    if (!knownFormat) return refuse('INVALID_FORMAT', `Format “${value.slice(0, 60)}” is not supported; use inline or summary.`);
    format = knownFormat;
  }

  const instruction = lines.slice(index + 1).join('\n').trim() || null;
  if (instruction && instruction.length > MAX_INSTRUCTION_CHARS) {
    return refuse('INSTRUCTION_TOO_LONG', `The focus instructions are ${instruction.length} characters; the limit is ${MAX_INSTRUCTION_CHARS}.`);
  }
  return { ok: true, model, format, instruction };
}
