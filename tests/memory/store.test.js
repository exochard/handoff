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

test('sqlite: a write that meets another process holding the lock waits instead of failing', () => {
  if (detectBackend().name !== 'sqlite') {
    console.log('      (sqlite unavailable on this node; skipped)');
    return;
  }
  const fs = require('fs');
  const os = require('os');
  const { spawn, spawnSync } = require('child_process');
  const memDir = path.join(__dirname, '..', '..', 'memory');
  const { openStore } = require(path.join(memDir, 'store.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-lock-'));
  const first = openStore({ dir, backend: 'sqlite' });
  first.close();
  const { DatabaseSync } = require('node:sqlite');
  const probe = new DatabaseSync(path.join(dir, 'memory.db'));
  assert.strictEqual(probe.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  probe.close();

  const locked = path.join(dir, 'locked');
  const done = path.join(dir, 'done');
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const holder = spawn(process.execPath, ['-e', `
    const fs = require('fs');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(${JSON.stringify(path.join(dir, 'memory.db'))});
    db.exec('BEGIN IMMEDIATE');
    db.exec("INSERT INTO schema_meta (key, value) VALUES ('lock-holder', '1')");
    fs.writeFileSync(${JSON.stringify(locked)}, '1');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
    db.exec('COMMIT');
    db.close();
    fs.writeFileSync(${JSON.stringify(done)}, '1');
  `], { stdio: 'ignore' });
  for (let i = 0; i < 500 && !fs.existsSync(locked); i++) sleep(10);
  assert.ok(fs.existsSync(locked), 'the holder took the write lock');

  const writer = spawnSync(process.execPath, ['-e', `
    const { openStore } = require(${JSON.stringify(path.join(memDir, 'store.js'))});
    const capture = require(${JSON.stringify(path.join(memDir, 'capture.js'))});
    const store = openStore({ dir: ${JSON.stringify(dir)}, backend: 'sqlite' });
    const ep = capture.recordEpisode(store, { project: 'demo', goal: 'concurrent session end' });
    store.close();
    process.stdout.write(ep.id);
  `], { encoding: 'utf8', timeout: 10000 });
  for (let i = 0; i < 500 && !fs.existsSync(done); i++) sleep(10);
  holder.kill();
  assert.strictEqual(writer.status, 0, `writer failed: ${writer.stderr}`);
  const after = openStore({ dir, backend: 'sqlite' });
  assert.ok(after.getEpisode(writer.stdout), 'the episode written under contention is stored');
  after.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('sqlite: only a read-only or unopenable store in an unwritable dir is opened immutable', () => {
  if (detectBackend().name !== 'sqlite') return;
  const fs = require('fs');
  const os = require('os');
  const { immutableFallbackAllowed } = require(path.join(__dirname, '..', '..', 'memory', 'sqlite-backend.js'));
  const writable = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-ro-w-'));
  const locked = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-ro-l-'));
  fs.chmodSync(locked, 0o555);
  const err = (errcode) => Object.assign(new Error('x'), { code: 'ERR_SQLITE_ERROR', errcode });
  try {
    assert.strictEqual(immutableFallbackAllowed(err(1544), locked), true, 'READONLY_DIRECTORY');
    assert.strictEqual(immutableFallbackAllowed(err(8), locked), true, 'READONLY');
    assert.strictEqual(immutableFallbackAllowed(err(14), locked), true, 'CANTOPEN');
    assert.strictEqual(immutableFallbackAllowed(err(5), locked), false, 'BUSY never goes immutable');
    assert.strictEqual(immutableFallbackAllowed(err(1544), writable), false, 'a writable dir can hold a live writer');
    assert.strictEqual(immutableFallbackAllowed(new Error('other'), locked), false);
  } finally {
    fs.chmodSync(locked, 0o755);
    fs.rmSync(locked, { recursive: true, force: true });
    fs.rmSync(writable, { recursive: true, force: true });
  }
});

runStoreContractSuite('sqlite', 'sqlite', test);
runStoreContractSuite('jsonl', 'jsonl', test);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
