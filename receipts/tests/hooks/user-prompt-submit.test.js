#!/usr/bin/env node
'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const { createTempNonGitDir, cleanup } = require(path.join(__dirname, '..', 'helpers', 'tmp-repo.js'));
const ledgerLib = require(path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'ledger.js'));

const SCRIPT = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'user-prompt-submit.js');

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

function run(dir, { sessionId = 'sess1', stdinOverride } = {}) {
  const input = stdinOverride !== undefined ? stdinOverride : JSON.stringify({ cwd: dir, session_id: sessionId });
  return spawnSync('node', [SCRIPT], { cwd: dir, input, encoding: 'utf8', timeout: 10000 });
}

test('first-ever invocation creates a fresh empty ledger, empty stdout, exit 0', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const result = run(dir, { sessionId: 'sessA' });
  assert.strictEqual(result.status, 0);
  assert.strictEqual((result.stdout || '').trim(), '');
  const ledger = ledgerLib.readLedger(dir, 'sessA');
  assert.ok(ledger);
  assert.deepStrictEqual(ledger.entries, []);
});

test('a stale ledger from a previous turn is wiped on the next reset', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledgerLib.resetLedger(dir, 'sessB');
  ledgerLib.appendEntry(dir, 'sessB', 'Bash', { command: 'npm test' }, {});
  let ledger = ledgerLib.readLedger(dir, 'sessB');
  assert.strictEqual(ledger.entries.length, 1);

  run(dir, { sessionId: 'sessB' });
  ledger = ledgerLib.readLedger(dir, 'sessB');
  assert.deepStrictEqual(ledger.entries, []);
});

test('malformed stdin does not crash, exits 0', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const result = run(dir, { stdinOverride: 'not json {{{' });
  assert.strictEqual(result.status, 0);
});

test('empty stdin does not crash, exits 0', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const result = run(dir, { stdinOverride: '' });
  assert.strictEqual(result.status, 0);
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
