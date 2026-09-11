#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const paths = require(path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'paths.js'));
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

test('resolveProjectRoot returns the git top-level for a git repo', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  const resolvedDir = fs.realpathSync(dir);
  const root = paths.resolveProjectRoot(dir);
  assert.strictEqual(fs.realpathSync(root), resolvedDir);
});

test('resolveProjectRoot works from a subdirectory of a git repo', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  const sub = path.join(dir, 'nested', 'deeper');
  fs.mkdirSync(sub, { recursive: true });
  const root = paths.resolveProjectRoot(sub);
  assert.strictEqual(fs.realpathSync(root), fs.realpathSync(dir));
});

test('resolveProjectRoot walks up to a parent dir containing HANDOFF.md when not a git repo', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'HANDOFF.md'), '# handoff\n');
  const sub = path.join(dir, 'a', 'b');
  fs.mkdirSync(sub, { recursive: true });
  const root = paths.resolveProjectRoot(sub);
  assert.strictEqual(fs.realpathSync(root), fs.realpathSync(dir));
});

test('resolveProjectRoot walks up to a parent dir containing .handoff/ when not a git repo', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.handoff'), { recursive: true });
  const sub = path.join(dir, 'x', 'y');
  fs.mkdirSync(sub, { recursive: true });
  const root = paths.resolveProjectRoot(sub);
  assert.strictEqual(fs.realpathSync(root), fs.realpathSync(dir));
});

test('resolveProjectRoot falls back to cwd when nothing is found within the hop limit', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const root = paths.resolveProjectRoot(dir);
  assert.strictEqual(fs.realpathSync(root), fs.realpathSync(dir));
});

test('resolveProjectRoot returns null when cwd does not exist on disk', () => {
  const parent = createTempNonGitDir();
  cleanupDirs.push(parent);
  const missing = path.join(parent, 'renamed-away');
  const root = paths.resolveProjectRoot(missing);
  assert.strictEqual(root, null);
});

test('a parent dir\'s .handoff/ never hijacks a git repo: the git toplevel wins', () => {
  const outer = createTempNonGitDir();
  cleanupDirs.push(outer);
  fs.mkdirSync(path.join(outer, '.handoff'));
  const repo = path.join(outer, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  require('child_process').execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' });
  const sub = path.join(repo, 'sub', 'deeper');
  fs.mkdirSync(sub, { recursive: true });

  const root = paths.resolveProjectRoot(sub);
  assert.strictEqual(fs.realpathSync(root), fs.realpathSync(repo));
});

test('walkUpForHandoff stops at a git boundary (no .git marker crossing), even without git', () => {
  // Exercise the walker directly against a plain directory named .git —
  // no git binary involved — pinning the fallback-path behavior for when
  // git is missing, slow, or erroring.
  const outer = createTempNonGitDir();
  cleanupDirs.push(outer);
  fs.mkdirSync(path.join(outer, '.handoff'));
  const repo = path.join(outer, 'repo');
  const sub = path.join(repo, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(path.join(repo, '.git')); // marker only

  const walked = paths.walkUpForHandoff(sub);
  assert.strictEqual(fs.realpathSync(walked), fs.realpathSync(repo),
    'must stop at the repo boundary, not escape to the outer .handoff/');
});

test('walkUpForHandoff still finds HANDOFF.md / .handoff above a non-git cwd', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'HANDOFF.md'), '# handoff\n');
  const sub = path.join(dir, 'a', 'b');
  fs.mkdirSync(sub, { recursive: true });
  assert.strictEqual(fs.realpathSync(paths.walkUpForHandoff(sub)), fs.realpathSync(dir));
});

test('handoffPath / checkpointDir / checkpointPath build the expected paths', () => {
  const root = '/abs/project/root';
  assert.strictEqual(paths.handoffPath(root), path.join(root, 'HANDOFF.md'));
  assert.strictEqual(paths.checkpointDir(root), path.join(root, '.handoff'));
  assert.strictEqual(paths.checkpointPath(root), path.join(root, '.handoff', 'checkpoint.json'));
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
