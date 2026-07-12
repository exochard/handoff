#!/usr/bin/env node
'use strict';

const assert = require('assert');
const path = require('path');

const ledger = require(path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'ledger.js'));
const { createTempNonGitDir, cleanup } = require(path.join(__dirname, '..', 'helpers', 'tmp-repo.js'));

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

// --- classifyToolCall ---

test('classifyToolCall: Bash with a test command -> category test', () => {
  const { category, detail } = ledger.classifyToolCall('Bash', { command: 'npm test' });
  assert.strictEqual(category, 'test');
  assert.strictEqual(detail, 'npm test');
});

test('classifyToolCall: Bash with a build command -> category build', () => {
  const { category } = ledger.classifyToolCall('Bash', { command: 'npm run build' });
  assert.strictEqual(category, 'build');
});

test('classifyToolCall: Bash with an unrelated command -> category other', () => {
  const { category, detail } = ledger.classifyToolCall('Bash', { command: 'ls -la' });
  assert.strictEqual(category, 'other');
  assert.strictEqual(detail, undefined);
});

test('classifyToolCall: Bash with a plain "node tests/run-all.js" invocation -> category test', () => {
  // Regression case: this is this very repo's own test-runner invocation
  // (no npm/yarn/pnpm wrapper), which receipts originally failed to
  // recognize and flagged as an unverified claim on itself.
  const { category, detail } = ledger.classifyToolCall('Bash', { command: 'node tests/run-all.js' });
  assert.strictEqual(category, 'test');
  assert.strictEqual(detail, 'node tests/run-all.js');
});

test('classifyToolCall: "node scripts/latest-report.js" is NOT misclassified as a test command', () => {
  // Guards the word-boundary in the node-test-runner pattern: "latest"
  // contains the substring "test" but is not the path segment "test(s)".
  const { category } = ledger.classifyToolCall('Bash', { command: 'node scripts/latest-report.js' });
  assert.strictEqual(category, 'other');
});

test('classifyToolCall: Edit -> category file_write with file_path detail', () => {
  const { category, detail } = ledger.classifyToolCall('Edit', { file_path: 'src/foo.js' });
  assert.strictEqual(category, 'file_write');
  assert.strictEqual(detail, 'src/foo.js');
});

test('classifyToolCall: Write -> category file_write', () => {
  const { category, detail } = ledger.classifyToolCall('Write', { file_path: 'src/bar.js' });
  assert.strictEqual(category, 'file_write');
  assert.strictEqual(detail, 'src/bar.js');
});

test('classifyToolCall: MultiEdit -> category file_write', () => {
  const { category, detail } = ledger.classifyToolCall('MultiEdit', { file_path: 'src/baz.js' });
  assert.strictEqual(category, 'file_write');
  assert.strictEqual(detail, 'src/baz.js');
});

test('classifyToolCall: NotebookEdit -> category file_write with notebook_path detail', () => {
  const { category, detail } = ledger.classifyToolCall('NotebookEdit', { notebook_path: 'nb.ipynb' });
  assert.strictEqual(category, 'file_write');
  assert.strictEqual(detail, 'nb.ipynb');
});

test('classifyToolCall: unrelated tool (Read) -> category other', () => {
  const { category } = ledger.classifyToolCall('Read', { file_path: 'x.js' });
  assert.strictEqual(category, 'other');
});

test('classifyToolCall: long Bash command detail is truncated', () => {
  const longCmd = `npm test -- ${'x'.repeat(400)}`;
  const { detail } = ledger.classifyToolCall('Bash', { command: longCmd });
  assert.ok(detail.length <= 301, `expected truncated detail, got length ${detail.length}`);
});

// --- deriveOutcome ---

test('deriveOutcome: is_error true -> error', () => {
  assert.strictEqual(ledger.deriveOutcome({ is_error: true }), 'error');
});

test('deriveOutcome: is_error false -> ok', () => {
  assert.strictEqual(ledger.deriveOutcome({ is_error: false }), 'ok');
});

test('deriveOutcome: isError camelCase variant', () => {
  assert.strictEqual(ledger.deriveOutcome({ isError: true }), 'error');
});

test('deriveOutcome: truthy error field -> error', () => {
  assert.strictEqual(ledger.deriveOutcome({ error: 'boom' }), 'error');
});

test('deriveOutcome: unrecognized shape -> unknown, never throws', () => {
  assert.strictEqual(ledger.deriveOutcome({ stdout: 'ok', stderr: '' }), 'unknown');
  assert.strictEqual(ledger.deriveOutcome(null), 'unknown');
  assert.strictEqual(ledger.deriveOutcome(undefined), 'unknown');
  assert.strictEqual(ledger.deriveOutcome('not an object'), 'unknown');
});

// --- read/write/reset/append round-trip ---

test('resetLedger writes a fresh empty ledger', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const fresh = ledger.resetLedger(dir, 'sess1');
  assert.strictEqual(fresh.session_id, 'sess1');
  assert.deepStrictEqual(fresh.entries, []);
  assert.strictEqual(fresh.last_check, null);

  const readBack = ledger.readLedger(dir, 'sess1');
  assert.deepStrictEqual(readBack.entries, []);
});

test('readLedger returns null when no ledger file exists', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  assert.strictEqual(ledger.readLedger(dir, 'nope'), null);
});

test('appendEntry increments seq and persists across calls', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledger.resetLedger(dir, 'sess2');
  ledger.appendEntry(dir, 'sess2', 'Bash', { command: 'npm test' }, { is_error: false });
  const after1 = ledger.appendEntry(dir, 'sess2', 'Edit', { file_path: 'a.js' }, {});
  assert.strictEqual(after1.entries.length, 2);
  assert.strictEqual(after1.entries[0].seq, 1);
  assert.strictEqual(after1.entries[1].seq, 2);
  assert.strictEqual(after1.entries[0].category, 'test');
  assert.strictEqual(after1.entries[0].outcome, 'ok');
  assert.strictEqual(after1.entries[1].category, 'file_write');
});

test('appendEntry defensively re-initializes when the ledger is missing', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  // No resetLedger call first — simulates PostToolUse firing before any
  // UserPromptSubmit reset under receipts.
  const result = ledger.appendEntry(dir, 'sess3', 'Bash', { command: 'ls' }, {});
  assert.strictEqual(result.entries.length, 1);
  assert.strictEqual(result.entries[0].category, 'other');
  assert.strictEqual(result.entries[0].detail, undefined);
});

test('writeLastCheck persists a last_check block without disturbing entries', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledger.resetLedger(dir, 'sess4');
  ledger.appendEntry(dir, 'sess4', 'Bash', { command: 'npm test' }, { is_error: false });
  const result = ledger.writeLastCheck(dir, 'sess4', { ts: '2026-01-01T00:00:00.000Z', claims: [] });
  assert.strictEqual(result.entries.length, 1);
  assert.deepStrictEqual(result.last_check, { ts: '2026-01-01T00:00:00.000Z', claims: [] });

  const readBack = ledger.readLedger(dir, 'sess4');
  assert.deepStrictEqual(readBack.last_check, { ts: '2026-01-01T00:00:00.000Z', claims: [] });
});

test('resetLedger clears any previous entries for that session', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledger.resetLedger(dir, 'sess5');
  ledger.appendEntry(dir, 'sess5', 'Bash', { command: 'npm test' }, {});
  const reset = ledger.resetLedger(dir, 'sess5');
  assert.deepStrictEqual(reset.entries, []);
});

test('different session ids get independent ledger files', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledger.resetLedger(dir, 'sessA');
  ledger.resetLedger(dir, 'sessB');
  ledger.appendEntry(dir, 'sessA', 'Bash', { command: 'npm test' }, {});
  const a = ledger.readLedger(dir, 'sessA');
  const b = ledger.readLedger(dir, 'sessB');
  assert.strictEqual(a.entries.length, 1);
  assert.strictEqual(b.entries.length, 0);
});

test('a few-hundred-entry ledger still reads/writes correctly (correctness at scale)', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  ledger.resetLedger(dir, 'sessBig');
  for (let i = 0; i < 300; i++) {
    const isTest = i % 2 === 0;
    ledger.appendEntry(
      dir,
      'sessBig',
      'Bash',
      { command: isTest ? 'npm test' : 'ls' },
      { is_error: false }
    );
  }
  const result = ledger.readLedger(dir, 'sessBig');
  assert.strictEqual(result.entries.length, 300);
  assert.strictEqual(result.entries[0].seq, 1);
  assert.strictEqual(result.entries[299].seq, 300);
  assert.strictEqual(result.entries[0].category, 'test');
  assert.strictEqual(result.entries[1].category, 'other');
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
