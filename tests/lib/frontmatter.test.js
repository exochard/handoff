#!/usr/bin/env node
'use strict';

const assert = require('assert');
const path = require('path');
const { parseFrontmatter } = require(
  path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'frontmatter.js')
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

test('parses a well-formed frontmatter block', () => {
  const raw = [
    '---',
    'schema_version: 1',
    'project: Handoff-Plugin',
    'branch: main',
    'blockers_count: 3',
    '---',
    '',
    '# Body starts here',
    'Hello.',
    '',
  ].join('\n');

  const { ok, data, body } = parseFrontmatter(raw);
  assert.strictEqual(ok, true);
  assert.strictEqual(data.schema_version, 1);
  assert.strictEqual(data.project, 'Handoff-Plugin');
  assert.strictEqual(data.branch, 'main');
  assert.strictEqual(data.blockers_count, 3);
  assert.ok(body.trim().startsWith('# Body starts here'));
});

test('numeric coercion applies only to schema_version and blockers_count', () => {
  const raw = ['---', 'schema_version: 1', 'commit_sha: 8f3a1c9', 'blockers_count: 0', '---', 'body'].join('\n');
  const { data } = parseFrontmatter(raw);
  assert.strictEqual(typeof data.schema_version, 'number');
  assert.strictEqual(typeof data.blockers_count, 'number');
  assert.strictEqual(typeof data.commit_sha, 'string');
  assert.strictEqual(data.commit_sha, '8f3a1c9');
});

test('missing opening delimiter falls back to ok:false with body = raw content', () => {
  const raw = '# Just a plain markdown file\n\nNo frontmatter here.\n';
  const { ok, data, body } = parseFrontmatter(raw);
  assert.strictEqual(ok, false);
  assert.strictEqual(data, null);
  assert.strictEqual(body, raw);
});

test('unterminated frontmatter block falls back to ok:false', () => {
  const raw = '---\nschema_version: 1\nproject: X\n\n# no closing delimiter\nBody text.\n';
  const { ok, data, body } = parseFrontmatter(raw);
  assert.strictEqual(ok, false);
  assert.strictEqual(data, null);
  assert.strictEqual(body, raw);
});

test('empty string input is treated as unparseable, not throwing', () => {
  const { ok, data, body } = parseFrontmatter('');
  assert.strictEqual(ok, false);
  assert.strictEqual(data, null);
  assert.strictEqual(body, '');
});

test('non-string input never throws', () => {
  assert.doesNotThrow(() => parseFrontmatter(undefined));
  assert.doesNotThrow(() => parseFrontmatter(null));
  const { ok } = parseFrontmatter(null);
  assert.strictEqual(ok, false);
});

test('quoted values are stripped of surrounding quotes', () => {
  const raw = ['---', 'goal: "Ship the v2 rewrite"', "next_step: 'Run the test suite'", '---', 'body'].join('\n');
  const { data } = parseFrontmatter(raw);
  assert.strictEqual(data.goal, 'Ship the v2 rewrite');
  assert.strictEqual(data.next_step, 'Run the test suite');
});

test('values containing extra colons keep everything after the first colon', () => {
  const raw = ['---', 'next_step: Talk to Y: confirm the schema', '---', 'body'].join('\n');
  const { data } = parseFrontmatter(raw);
  assert.strictEqual(data.next_step, 'Talk to Y: confirm the schema');
});

test('unquoted ISO-8601 timestamps survive intact (the real last_updated format)', () => {
  const raw = ['---', 'last_updated: 2026-07-13T10:13:05Z', '---', 'body'].join('\n');
  const { data } = parseFrontmatter(raw);
  assert.strictEqual(data.last_updated, '2026-07-13T10:13:05Z');
  assert.strictEqual(Number.isNaN(Date.parse(data.last_updated)), false);
});

test('unknown keys are preserved but not special-cased', () => {
  const raw = ['---', 'schema_version: 1', 'totally_unknown_field: some value', '---', 'body'].join('\n');
  const { ok, data } = parseFrontmatter(raw);
  assert.strictEqual(ok, true);
  assert.strictEqual(data.totally_unknown_field, 'some value');
});

test('blank lines and lines without a colon inside the block are skipped', () => {
  const raw = ['---', '', 'schema_version: 1', 'this line has no colon so skip it', 'project: X', '---', 'body'].join(
    '\n'
  );
  const { ok, data } = parseFrontmatter(raw);
  assert.strictEqual(ok, true);
  assert.strictEqual(data.schema_version, 1);
  assert.strictEqual(data.project, 'X');
});

test('a frontmatter block with a blank line but no keys parses ok with empty data', () => {
  const raw = ['---', '', '---', 'body content'].join('\n');
  const { ok, data, body } = parseFrontmatter(raw);
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(data, {});
  assert.strictEqual(body, 'body content');
});

test('folded and literal block scalars are read as their text, not their marker', () => {
  const raw = [
    '---',
    'schema_version: 1',
    'goal: >-',
    '  Voice landed and deployed; lanes 9 to 12 landed 80 commits,',
    '  verified by the whole suite.',
    'next_step: |',
    '  Owner: read the bench.',
    '  Agent: run the container walk.',
    'blockers_count: 2',
    '---',
    '# HANDOFF',
    '',
  ].join('\n');
  const { ok, data } = parseFrontmatter(raw);
  assert.strictEqual(ok, true);
  assert.strictEqual(data.goal, 'Voice landed and deployed; lanes 9 to 12 landed 80 commits, verified by the whole suite.');
  assert.strictEqual(data.next_step, 'Owner: read the bench.\nAgent: run the container walk.');
  assert.strictEqual(data.blockers_count, 2);
});

test('CRLF line endings parse like LF', () => {
  const raw = '---\r\nschema_version: 1\r\nproject: demo\r\nnext_step: ship it\r\n---\r\n# Body\r\n';
  const { ok, data, body } = parseFrontmatter(raw);
  assert.strictEqual(ok, true);
  assert.strictEqual(data.project, 'demo');
  assert.strictEqual(data.next_step, 'ship it');
  assert.strictEqual(body, '# Body\r\n');
});

test('a leading byte-order mark is ignored', () => {
  const { ok, data } = parseFrontmatter('﻿---\nproject: demo\n---\nbody\n');
  assert.strictEqual(ok, true);
  assert.strictEqual(data.project, 'demo');
});

test('an empty frontmatter block is still a frontmatter block', () => {
  const { ok, data, body } = parseFrontmatter('---\n---\n# Body\n');
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(data, {});
  assert.strictEqual(body, '# Body\n');
});

test('the closing delimiter must be a line of its own', () => {
  const { ok } = parseFrontmatter('---\nproject: demo\n----- not a delimiter\n');
  assert.strictEqual(ok, false);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
