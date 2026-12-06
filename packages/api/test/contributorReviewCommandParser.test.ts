import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseContributorCommand } from '../contributorReviews/commandParser.js';
import { MAX_INSTRUCTION_CHARS } from '../contributorReviews/types.js';

test('parses the bare command and its options', () => {
  assert.deepEqual(parseContributorCommand('/propr review'), { ok: true, model: null, format: null, instruction: null });
  assert.deepEqual(parseContributorCommand('/propr review model=claude-opus-4.5 format=summary'), { ok: true, model: 'claude-opus-4.5', format: 'summary', instruction: null });
  assert.deepEqual(parseContributorCommand('/propr\treview\tformat=inline  model=openai/gpt-5:high@v2+x'), { ok: true, model: 'openai/gpt-5:high@v2+x', format: 'inline', instruction: null });
});

test('reads focus instructions from the following lines, trimmed and with LF endings', () => {
  assert.deepEqual(parseContributorCommand('/propr review model=opus\r\n\r\n  Check the retry loop.\r\nIgnore docs.  \r\n'), {
    ok: true, model: 'opus', format: null, instruction: 'Check the retry loop.\nIgnore docs.',
  });
});

test('accepts a byte order mark and blank lines before the command', () => {
  for (const body of ['﻿/propr review', '\n  \n/propr review', '﻿\r\n/propr review format=summary']) {
    assert.equal(parseContributorCommand(body)?.ok, true, JSON.stringify(body));
  }
});

test('anything other than the command at column one of the first nonblank line is not a command', () => {
  const bodies = [
    '',
    '   ',
    ' /propr review',
    '> /propr review',
    '```\n/propr review\n```',
    'Please /propr review this',
    'Thanks!\n/propr review',
    '/propr reviewing',
    '/propr-review',
    '/proprreview',
    '/propr',
    '/PROPR review',
    '/propr Review',
  ];
  for (const body of bodies) {
    assert.equal(parseContributorCommand(body), null, JSON.stringify(body));
  }
});

test('refuses unknown, repeated, and invalid options', () => {
  const cases: Array<[string, string]> = [
    ['/propr review publish=false', 'UNKNOWN_OPTION'],
    ['/propr review opus', 'UNKNOWN_OPTION'],
    ['/propr review Model=opus', 'UNKNOWN_OPTION'],
    ['/propr review model=opus model=sonnet', 'DUPLICATE_OPTION'],
    ['/propr review format=inline format=inline', 'DUPLICATE_OPTION'],
    ['/propr review model=', 'INVALID_MODEL'],
    ['/propr review model', 'INVALID_MODEL'],
    ['/propr review model=-opus', 'INVALID_MODEL'],
    ['/propr review model=opus;rm', 'INVALID_MODEL'],
    [`/propr review model=${'m'.repeat(101)}`, 'INVALID_MODEL'],
    ['/propr review format=pdf', 'INVALID_FORMAT'],
    ['/propr review format=Inline', 'INVALID_FORMAT'],
    ['/propr review format=', 'INVALID_FORMAT'],
  ];
  for (const [body, code] of cases) {
    const parsed = parseContributorCommand(body);
    assert.ok(parsed && !parsed.ok, body);
    assert.equal(parsed.code, code, body);
  }
});

test(`allows focus instructions up to ${MAX_INSTRUCTION_CHARS} characters`, () => {
  const atLimit = parseContributorCommand(`/propr review\n${'a'.repeat(MAX_INSTRUCTION_CHARS)}`);
  assert.ok(atLimit?.ok);
  assert.equal(atLimit.instruction?.length, MAX_INSTRUCTION_CHARS);

  const over = parseContributorCommand(`/propr review\n  ${'a'.repeat(MAX_INSTRUCTION_CHARS + 1)}  `);
  assert.ok(over && !over.ok);
  assert.equal(over.code, 'INSTRUCTION_TOO_LONG');
});

test('a later line cannot add options', () => {
  assert.deepEqual(parseContributorCommand('/propr review\nmodel=other format=summary'), {
    ok: true, model: null, format: null, instruction: 'model=other format=summary',
  });
});
