#!/usr/bin/env node
'use strict';

/**
 * The family design rules made executable for the memory core: no model
 * calls, ever, and no network connections in the default configuration.
 * A memory expander that phoned home or spent tokens to save tokens would
 * be a bad trade; this scan is the tripwire against that creeping in later.
 * Mirrors ../human/tests/no-model-calls.test.js.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const SCANNED = ['memory'];

function jsFilesUnder(dir, out) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) jsFilesUnder(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

const files = SCANNED.flatMap((d) => jsFilesUnder(path.join(ROOT, d), []));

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

test('there is something to scan', () => {
  assert.ok(files.length > 0, 'no source files found under memory/');
});

test('no memory-core source file mentions a model provider', () => {
  // Note: ~/.claude paths appear in migrate.js as a filesystem location,
  // not a provider, so provider patterns must stay URL/host-shaped.
  const banned = [/anthropic/i, /openai/i, /\bclaude\.ai\b/i, /api\.[a-z-]+\.(com|net)/i];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    for (const pattern of banned) {
      assert.ok(!pattern.test(src), `${path.relative(ROOT, file)} mentions ${pattern}`);
    }
  }
});

test('no memory-core source file opens a network connection', () => {
  const banned = [
    /\bfetch\s*\(/,
    /require\(['"]https?['"]\)/,
    /\bXMLHttpRequest\b/,
    /\bWebSocket\b/,
    /\bnet\.connect\b/,
    /createConnection\s*\(/,
  ];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    for (const pattern of banned) {
      assert.ok(!pattern.test(src), `${path.relative(ROOT, file)} matches ${pattern}`);
    }
  }
});

test('no memory-core source file spawns a subprocess or shell', () => {
  // Bare exec-family calls only — regex .exec() and friends are methods, not shells.
  const shellPattern = /(^|[^.\w])exec(?:File|FileSync|Sync)?\(/;
  const spawnPattern = /(^|[^.\w])spawn(Sync)?\(/;
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(!/child_process/.test(src), `${path.relative(ROOT, file)} requires child_process`);
    assert.ok(!shellPattern.test(src), `${path.relative(ROOT, file)} shells out`);
    assert.ok(!spawnPattern.test(src), `${path.relative(ROOT, file)} spawns a process`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
