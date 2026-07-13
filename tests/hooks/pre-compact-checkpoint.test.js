#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const {
  createTempGitRepo,
  createTempNonGitDir,
  cleanup,
} = require(path.join(__dirname, '..', 'helpers', 'tmp-repo.js'));

const SCRIPT = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'pre-compact-checkpoint.js');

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

function run(dir) {
  return spawnSync('node', [SCRIPT], {
    cwd: dir,
    input: JSON.stringify({ cwd: dir }),
    encoding: 'utf8',
    timeout: 10000,
  });
}

test('non-git dir: true no-op, .handoff/ is never created', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const result = run(dir);
  assert.strictEqual(result.status, 0);
  assert.strictEqual(fs.existsSync(path.join(dir, '.handoff')), false);
});

test('git repo: writes .handoff/checkpoint.json with expected shape', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');

  const result = run(dir);
  assert.strictEqual(result.status, 0);

  const checkpointFile = path.join(dir, '.handoff', 'checkpoint.json');
  assert.ok(fs.existsSync(checkpointFile));
  const checkpoint = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));

  assert.strictEqual(checkpoint.schema_version, 1);
  assert.strictEqual(checkpoint.written_by, 'pre-compact');
  assert.strictEqual(typeof checkpoint.written_at, 'string');
  assert.strictEqual(typeof checkpoint.cwd, 'string');
  assert.ok(checkpoint.git);
  assert.strictEqual(checkpoint.git.dirty, true);
  assert.ok(checkpoint.git.commit_sha);
  assert.ok(Array.isArray(checkpoint.git.changed_files));
});

test('advisory stdout line is printed and mentions the checkpoint path', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  const result = run(dir);
  assert.ok(result.stdout.includes('checkpoint'));
  assert.ok(result.stdout.includes('.handoff'));
});

test('no tmp file left behind after a successful write (atomic rename cleaned up)', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  run(dir);
  const entries = fs.readdirSync(path.join(dir, '.handoff'));
  assert.deepStrictEqual(entries, ['checkpoint.json']);
});

test('malformed stdin does not crash and still exits 0', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  const result = spawnSync('node', [SCRIPT], {
    cwd: dir,
    input: 'not json',
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.strictEqual(result.status, 0);
});

test('stale/nonexistent cwd: skipped with a diagnostic, no crash, no checkpoint written', () => {
  const realDir = createTempNonGitDir(); // must be real so spawnSync can actually spawn in it
  cleanupDirs.push(realDir);
  const staleCwd = path.join(realDir, 'renamed-away');

  const result = spawnSync('node', [SCRIPT], {
    cwd: realDir,
    input: JSON.stringify({ cwd: staleCwd }),
    encoding: 'utf8',
    timeout: 10000,
  });

  assert.strictEqual(result.status, 0);
  assert.ok(result.stdout.includes('skipped'));
  assert.ok(result.stdout.includes(staleCwd));
  assert.strictEqual(fs.existsSync(path.join(realDir, '.handoff')), false);
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
