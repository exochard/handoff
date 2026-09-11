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

const PRE_COMPACT_SCRIPT = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'pre-compact-checkpoint.js');
const POST_COMPACT_SCRIPT = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'post-compact-checkpoint.js');
const SESSION_END_SCRIPT = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'session-end-checkpoint.js');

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

function run(script, dir) {
  return spawnSync('node', [script], {
    cwd: dir,
    input: JSON.stringify({ cwd: dir }),
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, HANDOFF_MEMORY: 'off' },
  });
}

test('non-git dir: true no-op, .handoff/ is never created', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const result = run(SESSION_END_SCRIPT, dir);
  assert.strictEqual(result.status, 0);
  assert.strictEqual(fs.existsSync(path.join(dir, '.handoff')), false);
});

test('git repo: writes .handoff/checkpoint.json with written_by "session-end"', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  const result = run(SESSION_END_SCRIPT, dir);
  assert.strictEqual(result.status, 0);

  const checkpointFile = path.join(dir, '.handoff', 'checkpoint.json');
  const checkpoint = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));
  assert.strictEqual(checkpoint.written_by, 'session-end');
});

test('advisory stdout line suggests running /handoff', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  const result = run(SESSION_END_SCRIPT, dir);
  assert.ok(result.stdout.includes('/handoff'));
});

test('malformed stdin does not crash and still exits 0', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  const result = spawnSync('node', [SESSION_END_SCRIPT], {
    cwd: dir,
    input: 'not json',
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, HANDOFF_MEMORY: 'off' },
  });
  assert.strictEqual(result.status, 0);
});

test('stale/nonexistent cwd: skipped with a diagnostic, no crash, no checkpoint written', () => {
  const realDir = createTempNonGitDir(); // must be real so spawnSync can actually spawn in it
  cleanupDirs.push(realDir);
  const staleCwd = path.join(realDir, 'renamed-away');

  const result = spawnSync('node', [SESSION_END_SCRIPT], {
    cwd: realDir,
    input: JSON.stringify({ cwd: staleCwd }),
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, HANDOFF_MEMORY: 'off' },
  });

  assert.strictEqual(result.status, 0);
  assert.ok(result.stdout.includes('skipped'));
  assert.ok(result.stdout.includes(staleCwd));
  assert.strictEqual(fs.existsSync(path.join(realDir, '.handoff')), false);
});

// --- sequencing: latest-wins across the two checkpoint hooks ---

test('latest-wins: pre-compact then session-end -> checkpoint reflects session-end', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  run(PRE_COMPACT_SCRIPT, dir);
  let checkpoint = JSON.parse(fs.readFileSync(path.join(dir, '.handoff', 'checkpoint.json'), 'utf8'));
  assert.strictEqual(checkpoint.written_by, 'pre-compact');

  run(SESSION_END_SCRIPT, dir);
  checkpoint = JSON.parse(fs.readFileSync(path.join(dir, '.handoff', 'checkpoint.json'), 'utf8'));
  assert.strictEqual(checkpoint.written_by, 'session-end');
});

test('latest-wins: session-end then pre-compact -> checkpoint reflects pre-compact', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  run(SESSION_END_SCRIPT, dir);
  let checkpoint = JSON.parse(fs.readFileSync(path.join(dir, '.handoff', 'checkpoint.json'), 'utf8'));
  assert.strictEqual(checkpoint.written_by, 'session-end');

  run(PRE_COMPACT_SCRIPT, dir);
  checkpoint = JSON.parse(fs.readFileSync(path.join(dir, '.handoff', 'checkpoint.json'), 'utf8'));
  assert.strictEqual(checkpoint.written_by, 'pre-compact');
});

test('latest-wins: checkpoint reflects the git state at the time of the second write, not the first', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  run(PRE_COMPACT_SCRIPT, dir); // dirty: false at this point
  let checkpoint = JSON.parse(fs.readFileSync(path.join(dir, '.handoff', 'checkpoint.json'), 'utf8'));
  assert.strictEqual(checkpoint.git.dirty, false);

  fs.writeFileSync(path.join(dir, 'a.txt'), 'now dirty\n');
  run(SESSION_END_SCRIPT, dir); // dirty: true now
  checkpoint = JSON.parse(fs.readFileSync(path.join(dir, '.handoff', 'checkpoint.json'), 'utf8'));
  assert.strictEqual(checkpoint.git.dirty, true);
  assert.strictEqual(checkpoint.written_by, 'session-end');
});

test('no history is kept: only one checkpoint.json ever exists in .handoff/', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  run(PRE_COMPACT_SCRIPT, dir);
  run(SESSION_END_SCRIPT, dir);
  run(PRE_COMPACT_SCRIPT, dir);

  const entries = fs.readdirSync(path.join(dir, '.handoff'));
  assert.deepStrictEqual(entries, ['checkpoint.json']);
});

// --- post-compact: same writer, guaranteed to fire after compaction ---

test('post-compact: non-git dir is a true no-op, .handoff/ is never created', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const result = run(POST_COMPACT_SCRIPT, dir);
  assert.strictEqual(result.status, 0);
  assert.strictEqual(fs.existsSync(path.join(dir, '.handoff')), false);
});

test('post-compact: writes .handoff/checkpoint.json with written_by "post-compact"', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  const result = run(POST_COMPACT_SCRIPT, dir);
  assert.strictEqual(result.status, 0);

  const checkpoint = JSON.parse(fs.readFileSync(path.join(dir, '.handoff', 'checkpoint.json'), 'utf8'));
  assert.strictEqual(checkpoint.written_by, 'post-compact');
  assert.strictEqual(checkpoint.schema_version, 1);
  assert.ok(checkpoint.git.commit_sha);
});

test('post-compact: advisory stdout line mentions the checkpoint path', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  const result = run(POST_COMPACT_SCRIPT, dir);
  assert.ok(result.stdout.includes('Post-compaction checkpoint'));
  assert.ok(result.stdout.includes('.handoff'));
});

test('post-compact: malformed stdin does not crash and still exits 0', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  const result = spawnSync('node', [POST_COMPACT_SCRIPT], {
    cwd: dir,
    input: 'not json',
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.strictEqual(result.status, 0);
});

test('latest-wins holds across all three checkpoint hooks', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  commit(dir, 'initial');

  const order = [PRE_COMPACT_SCRIPT, SESSION_END_SCRIPT, POST_COMPACT_SCRIPT, PRE_COMPACT_SCRIPT];
  const expected = ['pre-compact', 'session-end', 'post-compact', 'pre-compact'];
  for (let i = 0; i < order.length; i += 1) {
    run(order[i], dir);
    const checkpoint = JSON.parse(fs.readFileSync(path.join(dir, '.handoff', 'checkpoint.json'), 'utf8'));
    assert.strictEqual(checkpoint.written_by, expected[i]);
  }

  const entries = fs.readdirSync(path.join(dir, '.handoff'));
  assert.deepStrictEqual(entries, ['checkpoint.json'], 'still exactly one current truth');
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
