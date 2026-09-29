#!/usr/bin/env node
'use strict';

/**
 * The environment tests/run-all.js hands to every test process: no ambient
 * HANDOFF_* setting and no path into the operator's real home, so plain
 * `npm test` cannot read a real notes directory or store.
 */

const assert = require('assert');
const path = require('path');

const { sanitizedEnv } = require(path.join(__dirname, '..', 'run-all.js'));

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

test('every HANDOFF_* variable is dropped, and unrelated ones are kept', () => {
  const saved = { ...process.env };
  Object.assign(process.env, { HANDOFF_NOTES_DIR: '/real/vault', HANDOFF_ROUTER_THRESHOLD: '0.1', HANDOFF_ANYTHING_ELSE: '1', HANDOFF_TEST_KEEP: 'no', PATH_CANARY: 'kept' });
  try {
    const env = sanitizedEnv('/scratch/home');
    assert.deepStrictEqual(Object.keys(env).filter((k) => k.startsWith('HANDOFF_')), []);
    assert.strictEqual(env.PATH_CANARY, 'kept');
    assert.strictEqual(env.PATH, process.env.PATH);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('HOME and the XDG directories point into the scratch home', () => {
  const env = sanitizedEnv('/scratch/home');
  assert.strictEqual(env.HOME, '/scratch/home');
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) {
    assert.ok(env[k].startsWith('/scratch/home' + path.sep), `${k}=${env[k]}`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
