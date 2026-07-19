#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const {
  createTempGitRepo,
  createTempNonGitDir,
  writeHandoff,
  writeCheckpoint,
  cleanup,
} = require(path.join(__dirname, '..', 'helpers', 'tmp-repo.js'));

const SCRIPT = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'post-commit-staleness.js');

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

function headSha(dir) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function run(dir, env) {
  return spawnSync('node', [SCRIPT], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 10000,
    env: env ? { ...process.env, ...env } : process.env,
  });
}

function handoffContent({ commitSha, lastUpdated }) {
  return [
    '---',
    'schema_version: 1',
    `last_updated: ${lastUpdated}`,
    'project: fixture-project',
    'branch: main',
    `commit_sha: ${commitSha}`,
    'status: in-progress',
    'goal: Fixture goal.',
    'next_step: Fixture next step.',
    'blockers_count: 0',
    '---',
    '',
    '# HANDOFF',
    '',
    '## Goal',
    'Fixture.',
    '',
  ].join('\n');
}

test('no HANDOFF.md and no checkpoint.json: silent, exit 0', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  const result = run(dir);
  assert.strictEqual(result.status, 0);
  assert.strictEqual((result.stdout || '').trim(), '');
});

test('recorded commit matches HEAD, recent timestamp: no nudge', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');
  const sha = headSha(dir);

  writeHandoff(dir, handoffContent({ commitSha: sha, lastUpdated: new Date().toISOString() }));

  const result = run(dir);
  assert.strictEqual(result.status, 0);
  assert.strictEqual((result.stdout || '').trim(), '');
});

test('commits-ahead past threshold: nudge printed', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'first');
  const recordedSha = headSha(dir);
  writeHandoff(dir, handoffContent({ commitSha: recordedSha, lastUpdated: new Date().toISOString() }));

  for (let i = 0; i < 3; i += 1) {
    fs.writeFileSync(path.join(dir, `file${i}.txt`), 'x\n');
    commit(dir, `commit ${i}`);
  }

  const result = run(dir, { HANDOFF_POST_COMMIT_STALE_COMMITS: '3' });
  assert.strictEqual(result.status, 0);
  assert.ok(result.stdout.includes('[handoff]'));
  assert.ok(result.stdout.includes('commit(s) ahead'));
});

test('commits-ahead under threshold: no nudge', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'first');
  const recordedSha = headSha(dir);
  writeHandoff(dir, handoffContent({ commitSha: recordedSha, lastUpdated: new Date().toISOString() }));

  fs.writeFileSync(path.join(dir, 'file0.txt'), 'x\n');
  commit(dir, 'commit 0');

  const result = run(dir, { HANDOFF_POST_COMMIT_STALE_COMMITS: '3' });
  assert.strictEqual((result.stdout || '').trim(), '');
});

test('elapsed-time past threshold, zero commits ahead: nudge printed', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');
  const sha = headSha(dir);

  const oldTimestamp = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  writeHandoff(dir, handoffContent({ commitSha: sha, lastUpdated: oldTimestamp }));

  const result = run(dir, { HANDOFF_POST_COMMIT_STALE_HOURS: '24' });
  assert.strictEqual(result.status, 0);
  assert.ok(result.stdout.includes('last recorded'));
});

test('unreachable recorded commit (simulated history rewrite): treated as stale', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  writeHandoff(
    dir,
    handoffContent({
      commitSha: '0000000000000000000000000000000000000000',
      lastUpdated: new Date().toISOString(),
    })
  );

  const result = run(dir);
  assert.ok(result.stdout.includes('no longer reachable'));
});

test('checkpoint.json-only staleness (no HANDOFF.md)', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'first');
  const recordedSha = headSha(dir);
  writeCheckpoint(dir, {
    schema_version: 1,
    written_by: 'session-end',
    written_at: new Date().toISOString(),
    cwd: dir,
    git: { branch: 'main', commit_sha: recordedSha, dirty: false, diff_stat: '', changed_files: [] },
  });

  for (let i = 0; i < 3; i += 1) {
    fs.writeFileSync(path.join(dir, `file${i}.txt`), 'x\n');
    commit(dir, `commit ${i}`);
  }

  const result = run(dir, { HANDOFF_POST_COMMIT_STALE_COMMITS: '3' });
  assert.ok(result.stdout.includes('.handoff/checkpoint.json'));
});

test('non-git dir: silent, exit 0', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const result = run(dir);
  assert.strictEqual(result.status, 0);
  assert.strictEqual((result.stdout || '').trim(), '');
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
