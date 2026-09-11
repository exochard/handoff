#!/usr/bin/env node
'use strict';

/**
 * Guardrail for the cross-file marker-string contract described in
 * hooks/scripts/lib/format.js and skills/handoff-resume/SKILL.md's Step 0: a
 * markdown command can't require() a JS constant, so this test greps the
 * command file for the literal strings lib/format.js exports. If someone
 * edits a marker in one file without updating the other, this fails.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { MARKER_FULL, MARKER_PARTIAL, MARKER_LEGACY } = require(
  path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'format.js')
);

const RESUME_COMMAND_PATH = path.join(__dirname, '..', '..', 'skills', 'handoff-resume', 'SKILL.md');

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

test('skills/handoff-resume/SKILL.md exists and is readable', () => {
  assert.ok(fs.existsSync(RESUME_COMMAND_PATH), `expected ${RESUME_COMMAND_PATH} to exist`);
});

const content = fs.readFileSync(RESUME_COMMAND_PATH, 'utf8');

test('MARKER_FULL appears verbatim in skills/handoff-resume/SKILL.md', () => {
  assert.ok(
    content.includes(MARKER_FULL),
    `expected the literal string "${MARKER_FULL}" to appear in handoff-resume.md`
  );
});

test('MARKER_PARTIAL appears verbatim in skills/handoff-resume/SKILL.md', () => {
  assert.ok(
    content.includes(MARKER_PARTIAL),
    `expected the literal string "${MARKER_PARTIAL}" to appear in handoff-resume.md`
  );
});

test('MARKER_LEGACY appears verbatim in skills/handoff-resume/SKILL.md', () => {
  assert.ok(
    content.includes(MARKER_LEGACY),
    `expected the literal string "${MARKER_LEGACY}" to appear in handoff-resume.md`
  );
});

test('the three markers are distinct strings (sanity check on format.js itself)', () => {
  const markers = [MARKER_FULL, MARKER_PARTIAL, MARKER_LEGACY];
  const unique = new Set(markers);
  assert.strictEqual(unique.size, markers.length, 'expected all three MARKER_* constants to be distinct');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
