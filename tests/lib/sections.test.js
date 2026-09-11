#!/usr/bin/env node
'use strict';

const assert = require('assert');
const path = require('path');
const { parseSections } = require(
  path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'sections.js')
);

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`      ${err && err.stack ? err.stack : err}`);
    failed += 1;
  }
}

test('splits a body into ordered heading/content pairs', () => {
  const body = [
    '## Goal',
    '',
    'Ship the thing.',
    '',
    '## Next Step',
    '',
    'Ship it faster.',
    '',
  ].join('\n');

  const sections = parseSections(body);
  assert.strictEqual(sections.length, 2);
  assert.strictEqual(sections[0].heading, 'Goal');
  assert.strictEqual(sections[0].content, 'Ship the thing.');
  assert.strictEqual(sections[1].heading, 'Next Step');
  assert.strictEqual(sections[1].content, 'Ship it faster.');
});

test('content before the first heading is dropped', () => {
  const body = ['# HANDOFF', '', 'stray preamble text', '', '## Goal', '', 'The goal.'].join('\n');
  const sections = parseSections(body);
  assert.strictEqual(sections.length, 1);
  assert.strictEqual(sections[0].heading, 'Goal');
  assert.strictEqual(sections[0].content, 'The goal.');
});

test('standalone --- horizontal-rule lines are stripped from content, not kept as trailing noise', () => {
  const body = [
    '## Goal',
    '',
    'The goal.',
    '',
    '---',
    '',
    '## Next Step',
    '',
    'The next step.',
  ].join('\n');
  const sections = parseSections(body);
  assert.strictEqual(sections[0].content, 'The goal.');
  assert.ok(!sections[0].content.includes('---'));
  assert.strictEqual(sections[1].content, 'The next step.');
});

test('a table divider row (pipes) is not mistaken for a horizontal rule', () => {
  const body = [
    '## Current State',
    '',
    '| Area | Status |',
    '| --- | --- |',
    '| a.js | Done |',
  ].join('\n');
  const sections = parseSections(body);
  assert.ok(sections[0].content.includes('| --- | --- |'));
});

test('multi-line content within a section is preserved in order', () => {
  const body = ['## What NOT to Retry', '', 'line one', 'line two', 'line three'].join('\n');
  const sections = parseSections(body);
  assert.strictEqual(sections[0].content, 'line one\nline two\nline three');
});

test('empty body returns an empty array', () => {
  assert.deepStrictEqual(parseSections(''), []);
});

test('non-string input returns an empty array rather than throwing', () => {
  assert.deepStrictEqual(parseSections(undefined), []);
  assert.deepStrictEqual(parseSections(null), []);
});

test('a heading with no content before the next heading yields empty content, not an error', () => {
  const body = ['## Open Questions / Blockers', '## Next Step', '', 'Do the thing.'].join('\n');
  const sections = parseSections(body);
  assert.strictEqual(sections[0].heading, 'Open Questions / Blockers');
  assert.strictEqual(sections[0].content, '');
  assert.strictEqual(sections[1].content, 'Do the thing.');
});

test('a heading with trailing whitespace is trimmed', () => {
  const body = '##  Goal  \n\nText.';
  const sections = parseSections(body);
  assert.strictEqual(sections[0].heading, 'Goal');
});

test('a single # (h1) line is not treated as a section heading', () => {
  const body = ['# HANDOFF', '', '## Goal', '', 'Text.'].join('\n');
  const sections = parseSections(body);
  assert.strictEqual(sections.length, 1);
  assert.strictEqual(sections[0].heading, 'Goal');
});

// --- findSection: case-insensitive lookup with known-heading aliases ---

const { findSection } = require(
  path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'sections.js')
);

test('findSection matches headings case-insensitively', () => {
  const sections = parseSections('## Goal\n\nThe goal.\n');
  assert.strictEqual(findSection(sections, 'GOAL'), 'The goal.');
  assert.strictEqual(findSection(sections, 'goal'), 'The goal.');
  assert.strictEqual(findSection(sections, '  Goal  '), 'The goal.');
});

test('findSection resolves known aliases: "Open Questions" === "Open Questions / Blockers"', () => {
  const short = parseSections('## Open Questions\n\nWaiting on access.\n');
  assert.strictEqual(findSection(short, 'Open Questions / Blockers'), 'Waiting on access.');

  const canonical = parseSections('## Open Questions / Blockers\n\nWaiting on access.\n');
  assert.strictEqual(findSection(canonical, 'Open Questions'), 'Waiting on access.');
});

test('findSection resolves other aliases ("Decisions", "Next Steps") both directions', () => {
  const sections = parseSections('## Decisions\n\nUse SQLite.\n\n## Next Steps\n\nShip it.\n');
  assert.strictEqual(findSection(sections, 'Decisions Made'), 'Use SQLite.');
  assert.strictEqual(findSection(sections, 'Next Step'), 'Ship it.');
});

test('findSection returns "" for headings with no matching section or alias', () => {
  const sections = parseSections('## Goal\n\nThe goal.\n');
  assert.strictEqual(findSection(sections, 'Session Log'), '');
  assert.strictEqual(findSection([], 'Goal'), '');
});

test('findSection never throws on non-array or empty input', () => {
  assert.strictEqual(findSection(undefined, 'Goal'), '');
  assert.strictEqual(findSection(null, 'Goal'), '');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
