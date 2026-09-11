#!/usr/bin/env node
'use strict';

/**
 * Decay math, pinned with a frozen clock: effectiveConfidence halves stored
 * confidence every HALF_LIFE_DAYS, never rewrites anything, and confirm's
 * age-reset semantics fall out of last_confirmed_at alone.
 */

const assert = require('assert');
const path = require('path');
const { effectiveConfidence, ageDays, HALF_LIFE_DAYS } = require(
  path.join(__dirname, '..', '..', 'memory', 'decay.js')
);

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

const T0 = '2026-01-01T00:00:00Z';
const DAY = 24 * 60 * 60 * 1000;

function daysLater(base, n) {
  return new Date(Date.parse(base) + n * DAY).toISOString();
}

test('half-life is 30 days', () => {
  assert.strictEqual(HALF_LIFE_DAYS, 30);
});

test('confidence is unchanged at age zero', () => {
  assert.strictEqual(effectiveConfidence(0.8, T0, T0), 0.8);
});

test('confidence halves at exactly one half-life', () => {
  const eff = effectiveConfidence(0.8, T0, daysLater(T0, 30));
  assert.ok(Math.abs(eff - 0.4) < 1e-9, `expected ~0.4, got ${eff}`);
});

test('confidence quarters at two half-lives', () => {
  const eff = effectiveConfidence(0.8, T0, daysLater(T0, 60));
  assert.ok(Math.abs(eff - 0.2) < 1e-9, `expected ~0.2, got ${eff}`);
});

test('confirm resets the age: same fact, confirmed then measured, is undecayed', () => {
  // A fact learned at T0, confirmed at T0+60d, read at T0+60d — the age is
  // measured against last_confirmed_at, so effective == stored.
  const learnedAt = T0;
  const confirmedAt = daysLater(T0, 60);
  assert.ok(ageDays(learnedAt, confirmedAt) > HALF_LIFE_DAYS * 1.9);
  assert.strictEqual(effectiveConfidence(0.8, confirmedAt, confirmedAt), 0.8);
});

test('age is clamped at zero for future-dated confirmations (clock skew)', () => {
  const eff = effectiveConfidence(0.8, daysLater(T0, 10), T0);
  assert.strictEqual(eff, 0.8);
});

test('stored confidence clamps into [0, 1]', () => {
  assert.strictEqual(effectiveConfidence(1.5, T0, T0), 1);
  assert.strictEqual(effectiveConfidence(-0.5, T0, T0), 0);
});

test('ageDays reports fractional age', () => {
  assert.strictEqual(ageDays(T0, daysLater(T0, 15)), 15);
});

test('unparsable timestamps throw loudly instead of silently decaying', () => {
  assert.throws(() => effectiveConfidence(0.8, 'not-a-date', T0), /unparsable/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
