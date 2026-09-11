#!/usr/bin/env node
'use strict';

/**
 * Runs the shared storage-contract suite (tests/memory/store-contract.js)
 * once per backend, so sqlite (node:sqlite + FTS5) and jsonl (log-structured
 * fallback) both satisfy the identical interface contract. A failure in
 * either run fails this file.
 */

const assert = require('assert');
const path = require('path');
const { runStoreContractSuite } = require('./store-contract.js');
const { detectBackend } = require(path.join(__dirname, '..', '..', 'memory', 'store.js'));

let passed = 0;
let failed = 0;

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

test('backend detection probes node:sqlite + FTS5 and names a reason', () => {
  const detection = detectBackend();
  assert.ok(detection.name === 'sqlite' || detection.name === 'jsonl');
  assert.strictEqual(typeof detection.reason, 'string');
  assert.ok(detection.reason.length > 0);
  console.log(`      detected backend: ${detection.name} (${detection.reason})`);
});

runStoreContractSuite('sqlite', 'sqlite', test);
runStoreContractSuite('jsonl', 'jsonl', test);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
