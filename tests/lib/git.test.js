#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const git = require(path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'git.js'));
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

function commit(dir, message) {
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', message, '--quiet'], { cwd: dir, stdio: 'ignore' });
}

// --- non-git dir ---

test('isGitRepo is false for a plain directory', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  assert.strictEqual(git.isGitRepo(dir), false);
});

test('currentBranch/currentCommitSha/diffStat/changedFiles collapse to null/[] outside a repo', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  assert.strictEqual(git.currentBranch(dir), null);
  assert.strictEqual(git.currentCommitSha(dir), null);
  assert.strictEqual(git.isDirty(dir), false);
  assert.deepStrictEqual(git.changedFiles(dir), []);
  assert.strictEqual(git.commitsAhead(dir, 'deadbeef'), null);
});

// --- unborn HEAD (git init, no commits yet) ---

test('isGitRepo is true immediately after git init, before any commit', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  assert.strictEqual(git.isGitRepo(dir), true);
});

test('currentCommitSha is null on an unborn HEAD', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  assert.strictEqual(git.currentCommitSha(dir), null);
});

// --- repo with a commit ---

test('currentBranch reports the checked-out branch name', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial commit');
  const branch = git.currentBranch(dir);
  assert.ok(branch === 'main' || typeof branch === 'string', `expected a branch name, got ${branch}`);
});

test('currentCommitSha returns a 40-char sha after a commit', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial commit');
  const sha = git.currentCommitSha(dir);
  assert.strictEqual(typeof sha, 'string');
  assert.strictEqual(sha.length, 40);
});

test('isDirty is false right after a clean commit, true after an edit', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial commit');
  assert.strictEqual(git.isDirty(dir), false);

  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello again\n');
  assert.strictEqual(git.isDirty(dir), true);
});

test('diffStat captures staged changes too (diff HEAD, not bare diff)', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial commit');

  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello again\n');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });

  const stat = git.diffStat(dir);
  assert.ok(stat.includes('a.txt'), `expected diffStat to mention a.txt, got: ${stat}`);
});

test('changedFiles parses porcelain status into {status, path} entries', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial commit');

  fs.writeFileSync(path.join(dir, 'b.txt'), 'new file\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'modified\n');

  const files = git.changedFiles(dir);
  const paths = files.map((f) => f.path).sort();
  assert.deepStrictEqual(paths, ['a.txt', 'b.txt']);
  const bEntry = files.find((f) => f.path === 'b.txt');
  assert.strictEqual(bEntry.status, '??');
});

test('changedFiles truncates at the given limit with a "(N more not shown)" marker', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial commit');

  for (let i = 0; i < 5; i += 1) {
    fs.writeFileSync(path.join(dir, `file${i}.txt`), 'x\n');
  }

  const files = git.changedFiles(dir, 3);
  assert.strictEqual(files.length, 4); // 3 real entries + 1 truncation marker
  assert.strictEqual(files[3].status, '...');
  assert.ok(files[3].path.includes('more not shown'));
});

test('commitsAhead counts commits between a known sha and HEAD', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'first');
  const firstSha = git.currentCommitSha(dir);

  fs.writeFileSync(path.join(dir, 'b.txt'), 'world\n');
  commit(dir, 'second');
  fs.writeFileSync(path.join(dir, 'c.txt'), '!\n');
  commit(dir, 'third');

  assert.strictEqual(git.commitsAhead(dir, firstSha), 2);
});

test('commitsAhead never passes a recorded sha to git as an option', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'first');
  const target = path.join(dir, 'pwned.txt');
  for (const bad of [`--output=${target}`, '-h', 'HEAD', 'HEAD~0', 'abc', 'g'.repeat(40), 'a'.repeat(41)]) {
    assert.strictEqual(git.commitsAhead(dir, bad), null, bad);
  }
  const written = fs.readdirSync(dir).filter((f) => f.startsWith('pwned'));
  assert.deepStrictEqual(written, [], 'an option-shaped sha made git write a file');
  const short = git.currentCommitSha(dir).slice(0, 7);
  assert.strictEqual(git.commitsAhead(dir, short), 0, 'an abbreviated sha still works');
});

test('commitsAhead returns null for a sha unreachable from HEAD', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'first');

  assert.strictEqual(git.commitsAhead(dir, '0000000000000000000000000000000000000000'), null);
});

test('commitsAhead returns null when fromSha is falsy', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  assert.strictEqual(git.commitsAhead(dir, null), null);
  assert.strictEqual(git.commitsAhead(dir, ''), null);
});

// --- coreHooksPath ---

test('coreHooksPath is null when unset', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  assert.strictEqual(git.coreHooksPath(dir), null);
});

test('coreHooksPath returns the configured value when set', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  execFileSync('git', ['config', 'core.hooksPath', '.husky'], { cwd: dir, stdio: 'ignore' });
  assert.strictEqual(git.coreHooksPath(dir), '.husky');
});

test('coreHooksPath is null outside a git repo', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  assert.strictEqual(git.coreHooksPath(dir), null);
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
