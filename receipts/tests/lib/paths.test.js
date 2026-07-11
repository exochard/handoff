#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const paths = require(path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'paths.js'));
const { createTempGitRepo, createTempNonGitDir, cleanup } = require(
  path.join(__dirname, '..', 'helpers', 'tmp-repo.js')
);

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
  const root = paths.resolveProjectRoot(dir);
  assert.strictEqual(fs.realpathSync(root), fs.realpathSync(dir));
});

test('resolveProjectRoot works from a subdirectory of a git repo', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  const sub = path.join(dir, 'nested', 'deeper');
  fs.mkdirSync(sub, { recursive: true });
  const root = paths.resolveProjectRoot(sub);
  assert.strictEqual(fs.realpathSync(root), fs.realpathSync(dir));
});

test('resolveProjectRoot falls back to cwd when not in a git repo', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const root = paths.resolveProjectRoot(dir);
  assert.strictEqual(fs.realpathSync(root), fs.realpathSync(dir));
});

test('ledgerDir / ledgerPath build the expected paths', () => {
  const root = '/abs/project/root';
  assert.strictEqual(paths.ledgerDir(root), path.join(root, '.receipts'));
  assert.strictEqual(
    paths.ledgerPath(root, 'abc123'),
    path.join(root, '.receipts', 'ledger-abc123.json')
  );
});

test('ledgerPath falls back to "unknown" session id when sessionId is missing/empty', () => {
  const root = '/abs/project/root';
  assert.strictEqual(paths.ledgerPath(root, ''), path.join(root, '.receipts', 'ledger-unknown.json'));
  assert.strictEqual(paths.ledgerPath(root, undefined), path.join(root, '.receipts', 'ledger-unknown.json'));
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
