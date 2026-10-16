#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const { parseFrontmatter } = require(path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'frontmatter.js'));
const { buildRecallTerms } = require(path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'memory-inject.js'));
const {
  createTempGitRepo,
  createTempNonGitDir,
  cleanup,
} = require(path.join(__dirname, '..', 'helpers', 'tmp-repo.js'));

let passed = 0;
let failed = 0;
const cleanupDirs = [];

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

function commit(dir, subject) {
  fs.writeFileSync(path.join(dir, `f-${Math.random().toString(36).slice(2)}.txt`), subject);
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', subject], { cwd: dir });
}

test('next_step and project follow the goal, outside a git repo', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const terms = buildRecallTerms(dir, { goal: 'G', next_step: 'N', project: 'P' });
  assert.deepStrictEqual(terms, [path.basename(dir), 'G', 'N', 'P']);
});

test('a digest without next_step and project yields the old terms', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  assert.deepStrictEqual(buildRecallTerms(dir, { goal: 'G' }), [path.basename(dir), 'G']);
  assert.deepStrictEqual(buildRecallTerms(dir, { goal: 'G', next_step: '  ', project: '' }), [path.basename(dir), 'G']);
  assert.deepStrictEqual(buildRecallTerms(dir), [path.basename(dir)]);
});

test('a project equal to the repo name is not repeated', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const name = path.basename(dir);
  assert.deepStrictEqual(buildRecallTerms(dir, { goal: 'G', project: name }), [name, 'G']);
});

test('a project differing from the repo name only by case is not repeated', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const name = path.basename(dir);
  assert.deepStrictEqual(buildRecallTerms(dir, { goal: 'G', project: name.toUpperCase() }), [name, 'G']);
});

test('digest fields parsed from a real HANDOFF.md reach the recall terms', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const raw = ['---', 'schema_version: 1', 'project: Parsed-Project', 'goal: "Parsed goal"',
    'next_step: Parsed next step', '---', '# Body', ''].join('\n');
  const { ok, data } = parseFrontmatter(raw);
  assert.ok(ok);
  assert.deepStrictEqual(buildRecallTerms(dir, data), [path.basename(dir), 'Parsed goal', 'Parsed next step', 'Parsed-Project']);
});

test('commit subjects stay capped at 5 and come after project', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  for (let i = 1; i <= 8; i += 1) commit(dir, `subject ${i}`);
  const terms = buildRecallTerms(dir, { goal: 'G', next_step: 'N', project: 'P' });
  const at = terms.indexOf('P');
  assert.ok(at > terms.indexOf('N') && terms.indexOf('N') > terms.indexOf('G'));
  const subjects = terms.slice(at + 1);
  assert.deepStrictEqual(subjects, ['subject 8', 'subject 7', 'subject 6', 'subject 5', 'subject 4']);
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
