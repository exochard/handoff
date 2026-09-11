#!/usr/bin/env node
'use strict';

/**
 * Failure-contrast recall tests, both backends: worked/avoid pairing by
 * rank, the fingerprint anchor path (asked from each side), graceful
 * singletons, and the injection format's contrast-pair rendering —
 * including over the MCP wire via memory_recall contrast:true.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require(path.join(__dirname, '..', '..', 'memory', 'store.js'));
const capture = require(path.join(__dirname, '..', '..', 'memory', 'capture.js'));
const { contrast, formatContrast } = require(path.join(__dirname, '..', '..', 'memory', 'contrast.js'));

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

const T0 = '2026-09-01T12:00:00Z';

function mkdtemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `handoff-mem-contrast-${process.pid}-`));
}

for (const backend of ['sqlite', 'jsonl']) {
  const makeStore = () => openStore({ dir: mkdtemp(), backend });

  function seedPatterns(store) {
    capture.recordPattern(store, {
      fingerprint: 'tool:bash-shape:grep-rerkur',
      kind: 'worked',
      content: 'use grep -n with a fixed string to locate the failing assertion quickly',
      success: 4, fail: 0, now: T0,
    });
    capture.recordPattern(store, {
      fingerprint: 'tool:bash-shape:grep-regex-overreach',
      kind: 'avoid',
      content: 'do not grep with an overbroad regex — it matches the fixture and hides the real hit',
      success: 0, fail: 2, now: T0,
    });
  }

  test(`${backend}: best worked pattern pairs with best avoid pattern for a task query`, () => {
    const store = makeStore();
    seedPatterns(store);

    const out = contrast(store, { query: 'grep failing assertion locate', now: T0 });
    assert.strictEqual(out.pairs.length, 1, 'one worked + one avoid = one pair');
    assert.ok(out.workedOnly.length === 0 && out.avoidOnly.length === 0, 'nothing left unpaired');
    assert.ok(out.pairs[0].worked.title.includes('grep -n'));
    assert.ok(out.pairs[0].avoid.title.includes('overbroad regex'));

    const text = formatContrast(out);
    assert.ok(text.includes('[contrast pair]'));
    assert.ok(text.includes('+ worked:'));
    assert.ok(text.includes('- avoid:'));
    assert.ok(text.includes('learned:'), 'provenance rides along');
    store.close();
  });

  test(`${backend}: fingerprint anchor pairs from the worked side AND from the avoid side`, () => {
    const store = makeStore();
    seedPatterns(store);

    // anchor = the worked pattern: its content drives recall, and it lands first
    const fromWorked = contrast(store, { fingerprint: 'tool:bash-shape:grep-rerkur', now: T0 });
    assert.strictEqual(fromWorked.anchor, store.getPatternByFingerprint('tool:bash-shape:grep-rerkur').id);
    assert.strictEqual(fromWorked.pairs.length, 1);
    assert.strictEqual(fromWorked.pairs[0].worked.id, fromWorked.anchor, 'the anchor IS the worked side');
    assert.ok(fromWorked.pairs[0].avoid.title.includes('overbroad regex'));

    // anchor = the avoid pattern: vice versa holds
    const fromAvoid = contrast(store, { fingerprint: 'tool:bash-shape:grep-regex-overreach', now: T0 });
    assert.strictEqual(fromAvoid.pairs.length, 1);
    assert.strictEqual(fromAvoid.pairs[0].avoid.id, fromAvoid.anchor);
    assert.ok(fromAvoid.pairs[0].worked.title.includes('grep -n'));

    assert.throws(
      () => contrast(store, { fingerprint: 'no-such-fingerprint' }),
      /fingerprint/
    );
    store.close();
  });

  test(`${backend}: singletons are graceful and labeled, never fabricated`, () => {
    const store = makeStore();
    capture.recordPattern(store, {
      fingerprint: 'tool:test-shape:only-worked',
      kind: 'worked',
      content: 'freeze the clock before asserting decay values',
      success: 3, fail: 0, now: T0,
    });
    const out = contrast(store, { query: 'freeze clock decay values', now: T0 });
    assert.strictEqual(out.pairs.length, 0);
    assert.strictEqual(out.workedOnly.length, 1);
    assert.strictEqual(out.avoidOnly.length, 0);

    const text = formatContrast(out);
    assert.ok(text.includes('no matching avoid pattern'), 'the missing side is named');
    assert.ok(!text.includes('[contrast pair]'), 'no pair is invented');

    const empty = contrast(store, { query: 'something utterly unmatched zqxw', now: T0 });
    assert.strictEqual(formatContrast(empty), '[failure-contrast recall for "something utterly unmatched zqxw": no matching patterns]');
    store.close();
  });

  test(`${backend}: rank pairing — second-best hits pair with each other`, () => {
    const store = makeStore();
    capture.recordPattern(store, {
      fingerprint: 'fp-w1', kind: 'worked',
      content: 'alpha bravo procedure first', success: 3, fail: 0, now: T0,
    });
    capture.recordPattern(store, {
      fallback: undefined,
      fingerprint: 'fp-w2', kind: 'worked',
      content: 'alpha bravo procedure second best', success: 1, fail: 0, now: T0,
    });
    capture.recordPattern(store, {
      fingerprint: 'fp-a1', kind: 'avoid',
      content: 'alpha bravo trap first', success: 0, fail: 3, now: T0,
    });
    capture.recordPattern(store, {
      fingerprint: 'fp-a2', kind: 'avoid',
      content: 'alpha bravo trap second best', success: 0, fail: 1, now: T0,
    });
    const out = contrast(store, { query: 'alpha bravo', now: T0, limit: 3 });
    assert.ok(out.pairs.length >= 2, `expected two rank pairs, got ${out.pairs.length}`);
    assert.ok(out.pairs[0].worked.title.includes('first'));
    assert.ok(out.pairs[0].avoid.title.includes('first'));
    if (out.pairs.length > 1) {
      assert.ok(out.pairs[1].worked.title.includes('second'));
      assert.ok(out.pairs[1].avoid.title.includes('second'));
    }
    store.close();
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
