#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const { ensurePostCommitHook, MARKER_START, MARKER_END } = require(
  path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'hook-install.js')
);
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

function hookPathOf(dir) {
  return path.join(dir, '.git', 'hooks', 'post-commit');
}

test('fresh install: writes a marker-delimited, executable hook with the given script path', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  const scriptPath = '/abs/path/to/post-commit-staleness.js';

  const result = ensurePostCommitHook(dir, scriptPath);
  assert.strictEqual(result.status, 'installed');
  assert.strictEqual(result.firstInstall, true);

  const content = fs.readFileSync(hookPathOf(dir), 'utf8');
  assert.ok(content.includes(MARKER_START));
  assert.ok(content.includes(MARKER_END));
  assert.ok(content.includes(scriptPath));

  const mode = fs.statSync(hookPathOf(dir)).mode;
  assert.ok((mode & 0o100) !== 0, 'expected the hook file to be executable by owner');
});

test('idempotent rerun: identical script path leaves the file byte-for-byte unchanged', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  const scriptPath = '/abs/path/to/post-commit-staleness.js';

  ensurePostCommitHook(dir, scriptPath);
  const before = fs.readFileSync(hookPathOf(dir), 'utf8');

  const result = ensurePostCommitHook(dir, scriptPath);
  assert.strictEqual(result.status, 'unchanged');
  assert.strictEqual(result.firstInstall, false);

  const after = fs.readFileSync(hookPathOf(dir), 'utf8');
  assert.strictEqual(after, before);
});

test('path bump: only the marker-delimited block changes, surrounding content survives', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  const oldPath = '/abs/old/post-commit-staleness.js';
  const newPath = '/abs/new/post-commit-staleness.js';

  ensurePostCommitHook(dir, oldPath);
  // Seed extra content around the block, as if a human had added their own
  // lines before/after ours in the same file.
  const withExtra =
    '#!/bin/sh\necho "before"\n' +
    fs.readFileSync(hookPathOf(dir), 'utf8').replace(/^#!\/bin\/sh\n/, '') +
    'echo "after"\n';
  fs.writeFileSync(hookPathOf(dir), withExtra, 'utf8');

  const result = ensurePostCommitHook(dir, newPath);
  assert.strictEqual(result.status, 'updated');
  assert.strictEqual(result.firstInstall, false);

  const finalContent = fs.readFileSync(hookPathOf(dir), 'utf8');
  assert.ok(finalContent.includes('echo "before"'));
  assert.ok(finalContent.includes('echo "after"'));
  assert.ok(finalContent.includes(newPath));
  assert.ok(!finalContent.includes(oldPath));
});

test('foreign hook: a pre-existing post-commit without our markers is left byte-for-byte untouched', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  const hooksDir = path.join(dir, '.git', 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const foreignContent = '#!/bin/sh\necho "some other tool owns this"\n';
  fs.writeFileSync(hookPathOf(dir), foreignContent, 'utf8');

  const result = ensurePostCommitHook(dir, '/abs/path/to/post-commit-staleness.js');
  assert.strictEqual(result.status, 'skipped-foreign-hook');
  assert.strictEqual(result.firstInstall, false);

  assert.strictEqual(fs.readFileSync(hookPathOf(dir), 'utf8'), foreignContent);
});

test('custom core.hooksPath: nothing is written anywhere', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  execFileSync('git', ['config', 'core.hooksPath', '.husky'], { cwd: dir, stdio: 'ignore' });

  const result = ensurePostCommitHook(dir, '/abs/path/to/post-commit-staleness.js');
  assert.strictEqual(result.status, 'skipped-custom-hooks-path');
  assert.strictEqual(result.firstInstall, false);
  assert.strictEqual(fs.existsSync(hookPathOf(dir)), false);
});

test('non-git dir: not-a-git-repo, no .git fabricated', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);

  const result = ensurePostCommitHook(dir, '/abs/path/to/post-commit-staleness.js');
  assert.strictEqual(result.status, 'not-a-git-repo');
  assert.strictEqual(fs.existsSync(path.join(dir, '.git')), false);
});

test('HANDOFF_DISABLE_POST_COMMIT_HOOK: pure no-op, nothing written', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  const prev = process.env.HANDOFF_DISABLE_POST_COMMIT_HOOK;
  process.env.HANDOFF_DISABLE_POST_COMMIT_HOOK = '1';
  try {
    const result = ensurePostCommitHook(dir, '/abs/path/to/post-commit-staleness.js');
    assert.strictEqual(result.status, 'disabled');
    assert.strictEqual(fs.existsSync(hookPathOf(dir)), false);
  } finally {
    if (prev === undefined) delete process.env.HANDOFF_DISABLE_POST_COMMIT_HOOK;
    else process.env.HANDOFF_DISABLE_POST_COMMIT_HOOK = prev;
  }
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
