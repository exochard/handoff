#!/usr/bin/env node
'use strict';

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const { createTempNonGitDir, cleanup } = require(path.join(__dirname, '..', 'helpers', 'tmp-repo.js'));
const ledgerLib = require(path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'ledger.js'));

const SCRIPT = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'stop.js');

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

test('corroborated claim (test ran ok) -> silent stdout, exit 0', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledgerLib.resetLedger(dir, 'sess1');
  ledgerLib.appendEntry(dir, 'sess1', 'Bash', { command: 'npm test' }, { is_error: false });
  const result = run(dir, { cwd: dir, session_id: 'sess1', last_assistant_message: 'tests pass, all good.' });
  assert.strictEqual(result.status, 0);
  assert.strictEqual((result.stdout || '').trim(), '');
});

test('unverified claim (no evidence at all) -> warning payload emitted', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledgerLib.resetLedger(dir, 'sess2');
  const result = run(dir, { cwd: dir, session_id: 'sess2', last_assistant_message: 'tests pass now.' });
  assert.strictEqual(result.status, 0);
  const payload = JSON.parse(result.stdout);
  assert.ok(payload.systemMessage.includes('receipts'));
  assert.strictEqual(payload.hookSpecificOutput.hookEventName, 'Stop');
  assert.ok(payload.hookSpecificOutput.additionalContext.includes('UNVERIFIED'));
});

test('contradicted claim (test errored) -> warning payload with CONTRADICTED', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledgerLib.resetLedger(dir, 'sess3');
  ledgerLib.appendEntry(dir, 'sess3', 'Bash', { command: 'npm test' }, { is_error: true });
  const result = run(dir, { cwd: dir, session_id: 'sess3', last_assistant_message: 'tests pass.' });
  const payload = JSON.parse(result.stdout);
  assert.ok(payload.hookSpecificOutput.additionalContext.includes('CONTRADICTED'));
});

test('negated claim ("tests do not pass") produces no warning', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledgerLib.resetLedger(dir, 'sess4');
  const result = run(dir, { cwd: dir, session_id: 'sess4', last_assistant_message: 'the tests do not pass yet.' });
  assert.strictEqual((result.stdout || '').trim(), '');
});

test('claim only inside a code fence produces no warning', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledgerLib.resetLedger(dir, 'sess5');
  const msg = 'Example:\n```\ntests pass\n```\nI have not actually run anything.';
  const result = run(dir, { cwd: dir, session_id: 'sess5', last_assistant_message: msg });
  assert.strictEqual((result.stdout || '').trim(), '');
});

test('malformed/missing last_assistant_message never crashes', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledgerLib.resetLedger(dir, 'sess6');
  const result = run(dir, { cwd: dir, session_id: 'sess6' });
  assert.strictEqual(result.status, 0);
  assert.strictEqual((result.stdout || '').trim(), '');
});

test('missing ledger file (no reset happened) is treated as zero evidence -> unverified', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const result = run(dir, { cwd: dir, session_id: 'sess7', last_assistant_message: 'tests pass.' });
  const payload = JSON.parse(result.stdout);
  assert.ok(payload.hookSpecificOutput.additionalContext.includes('UNVERIFIED'));
});

test('multiple claims mixed corroborated/uncorroborated -> only the bad one is reported', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledgerLib.resetLedger(dir, 'sess8');
  ledgerLib.appendEntry(dir, 'sess8', 'Bash', { command: 'npm test' }, { is_error: false });
  const result = run(dir, {
    cwd: dir,
    session_id: 'sess8',
    last_assistant_message: 'tests pass and I fixed the bug in foo.js.',
  });
  const payload = JSON.parse(result.stdout);
  assert.strictEqual((payload.hookSpecificOutput.additionalContext.match(/UNVERIFIED/g) || []).length, 1);
  assert.ok(payload.hookSpecificOutput.additionalContext.includes('foo.js'));
  assert.ok(!payload.systemMessage.toLowerCase().includes('tests are passing'));
});

test('last_check is written back into the ledger after Stop runs', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledgerLib.resetLedger(dir, 'sess9');
  run(dir, { cwd: dir, session_id: 'sess9', last_assistant_message: 'tests pass.' });
  const ledger = ledgerLib.readLedger(dir, 'sess9');
  assert.ok(ledger.last_check);
  assert.strictEqual(ledger.last_check.claims.length, 1);
});

test('never emits decision:"block"', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledgerLib.resetLedger(dir, 'sess10');
  const result = run(dir, { cwd: dir, session_id: 'sess10', last_assistant_message: 'tests pass.' });
  const payload = JSON.parse(result.stdout);
  assert.strictEqual(payload.decision, undefined);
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
