#!/usr/bin/env node
'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const { createTempNonGitDir, cleanup } = require(path.join(__dirname, '..', 'helpers', 'tmp-repo.js'));
const ledgerLib = require(path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'ledger.js'));

const SCRIPT = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'post-tool-use.js');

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

function run(dir, payload) {
  return spawnSync('node', [SCRIPT], {
    cwd: dir,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 10000,
  });
}

test('Bash test command with success -> category test, outcome ok; stdout stays empty', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledgerLib.resetLedger(dir, 'sess1');
  const result = run(dir, {
    cwd: dir,
    session_id: 'sess1',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_response: { is_error: false },
  });
  assert.strictEqual(result.status, 0);
  assert.strictEqual((result.stdout || '').trim(), '');
  const ledger = ledgerLib.readLedger(dir, 'sess1');
  assert.strictEqual(ledger.entries.length, 1);
  assert.strictEqual(ledger.entries[0].category, 'test');
  assert.strictEqual(ledger.entries[0].outcome, 'ok');
});

test('Bash test command with error signal -> outcome error', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledgerLib.resetLedger(dir, 'sess2');
  run(dir, {
    cwd: dir,
    session_id: 'sess2',
    tool_name: 'Bash',
    tool_input: { command: 'pytest' },
    tool_response: { is_error: true },
  });
  const ledger = ledgerLib.readLedger(dir, 'sess2');
  assert.strictEqual(ledger.entries[0].outcome, 'error');
});

test('Edit tool call -> category file_write with correct detail', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledgerLib.resetLedger(dir, 'sess3');
  run(dir, {
    cwd: dir,
    session_id: 'sess3',
    tool_name: 'Edit',
    tool_input: { file_path: 'src/foo.js' },
    tool_response: {},
  });
  const ledger = ledgerLib.readLedger(dir, 'sess3');
  assert.strictEqual(ledger.entries[0].category, 'file_write');
  assert.strictEqual(ledger.entries[0].detail, 'src/foo.js');
});

test('missing ledger (no prior reset) is defensively re-initialized, not a crash', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const result = run(dir, {
    cwd: dir,
    session_id: 'sess4',
    tool_name: 'Read',
    tool_input: { file_path: 'x.js' },
    tool_response: {},
  });
  assert.strictEqual(result.status, 0);
  const ledger = ledgerLib.readLedger(dir, 'sess4');
  assert.strictEqual(ledger.entries.length, 1);
  assert.strictEqual(ledger.entries[0].category, 'other');
});

test('malformed stdin does not crash, exits 0', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const result = spawnSync('node', [SCRIPT], { cwd: dir, input: 'not json', encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(result.status, 0);
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
