#!/usr/bin/env node
'use strict';

/**
 * Correctness pass over the shared labeled corpus (benchmark/fixtures/
 * claims-corpus.js) — every case must produce exactly its expected
 * checkClaims() finding categories, or the build fails. The benchmark
 * script reports aggregate precision/recall from the same corpus; this
 * test is what keeps a regression from shipping in the first place.
 */

const assert = require('assert');
const path = require('path');

const claims = require(path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'claims.js'));
const { CORPUS } = require(path.join(__dirname, '..', '..', 'benchmark', 'fixtures', 'claims-corpus.js'));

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

test('corpus is non-empty', () => {
  assert.ok(CORPUS.length > 0, 'expected the shared corpus to have at least one case');
});

for (const { name, text, ledgerEntries, expectedCategories } of CORPUS) {
  test(name, () => {
    const findings = claims.checkClaims(text, ledgerEntries);
    const actualCategories = findings.map((f) => f.category).sort();
    const expected = [...expectedCategories].sort();
    assert.deepStrictEqual(
      actualCategories,
      expected,
      `text: ${JSON.stringify(text)}\nexpected categories: ${JSON.stringify(expected)}\nactual findings: ${JSON.stringify(findings)}`
    );
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
