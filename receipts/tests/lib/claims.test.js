#!/usr/bin/env node
'use strict';

const assert = require('assert');
const path = require('path');

const claims = require(path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'claims.js'));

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

function entry(category, detail, outcome) {
  return { seq: 1, tool: category === 'test' ? 'Bash' : 'Edit', ts: 'x', category, detail, outcome };
}

// --- test-pass claim category ---

test('detectTestClaim: positive match on "tests pass"', () => {
  assert.strictEqual(claims.detectTestClaim('All good, tests pass now.'), true);
});

test('detectTestClaim: positive match on "test suite is green"', () => {
  assert.strictEqual(claims.detectTestClaim('The test suite is green.'), true);
});

test('detectTestClaim: negation excludes "tests do not pass"', () => {
  assert.strictEqual(claims.detectTestClaim('The tests do not pass yet.'), false);
});

test('detectTestClaim: negation excludes "tests didn\'t pass"', () => {
  assert.strictEqual(claims.detectTestClaim("The tests didn't pass."), false);
});

test('detectTestClaim: no match on unrelated text', () => {
  assert.strictEqual(claims.detectTestClaim('I updated the README.'), false);
});

test('checkClaims: test claim with no test ledger entry -> unverified', () => {
  const findings = claims.checkClaims('tests pass', []);
  assert.strictEqual(findings.length, 1);
  assert.strictEqual(findings[0].category, 'test');
  assert.strictEqual(findings[0].status, 'unverified');
});

test('checkClaims: test claim with a passing test entry -> silent (no finding)', () => {
  const findings = claims.checkClaims('tests pass', [entry('test', 'npm test', 'ok')]);
  assert.strictEqual(findings.length, 0);
});

test('checkClaims: test claim with an erroring test entry -> contradicted', () => {
  const findings = claims.checkClaims('tests pass', [entry('test', 'npm test', 'error')]);
  assert.strictEqual(findings.length, 1);
  assert.strictEqual(findings[0].status, 'contradicted');
});

test('checkClaims: test claim with outcome unknown -> silent (treated as non-contradicting)', () => {
  const findings = claims.checkClaims('tests pass', [entry('test', 'npm test', 'unknown')]);
  assert.strictEqual(findings.length, 0);
});

// --- build-pass claim category ---

test('detectBuildClaim: positive match on "build succeeds"', () => {
  assert.strictEqual(claims.detectBuildClaim('The build succeeds cleanly.'), true);
});

test('detectBuildClaim: negation excludes "build does not compile"', () => {
  assert.strictEqual(claims.detectBuildClaim('The build does not compile.'), false);
});

test('checkClaims: build claim with no build entry -> unverified', () => {
  const findings = claims.checkClaims('the build succeeds', []);
  assert.strictEqual(findings.length, 1);
  assert.strictEqual(findings[0].category, 'build');
});

test('checkClaims: build claim with erroring build entry -> contradicted', () => {
  const findings = claims.checkClaims('the build succeeds', [entry('build', 'make', 'error')]);
  assert.strictEqual(findings[0].status, 'contradicted');
});

// --- file-modified claim category ---

test('detectFileClaims: extracts filename from "fixed the bug in foo.js"', () => {
  const files = claims.detectFileClaims('I fixed the bug in foo.js today.');
  assert.deepStrictEqual(files, ['foo.js']);
});

test('detectFileClaims: extracts filename from reversed phrasing', () => {
  const files = claims.detectFileClaims('`bar.js` was updated to handle the edge case.');
  assert.ok(files.includes('bar.js'), `expected bar.js in ${JSON.stringify(files)}`);
});

test('detectFileClaims: negation excludes "did not fix foo.js"', () => {
  const files = claims.detectFileClaims('I did not fix foo.js yet.');
  assert.deepStrictEqual(files, []);
});

test('detectFileClaims: dedupes repeated mentions of the same file by basename', () => {
  const files = claims.detectFileClaims('I fixed the bug in foo.js. Then I fixed foo.js again.');
  assert.strictEqual(files.length, 1);
});

test('checkClaims: file claim with matching Edit entry -> silent (no finding)', () => {
  const findings = claims.checkClaims('I fixed the bug in foo.js.', [entry('file_write', 'src/foo.js', 'ok')]);
  assert.strictEqual(findings.length, 0);
});

test('checkClaims: file claim with no matching Edit entry -> unverified', () => {
  const findings = claims.checkClaims('I fixed the bug in foo.js.', [entry('file_write', 'src/other.js', 'ok')]);
  assert.strictEqual(findings.length, 1);
  assert.strictEqual(findings[0].category, 'file');
  assert.strictEqual(findings[0].filename, 'foo.js');
});

// --- code-fence / inline-code stripping ---

test('checkClaims: claim only inside a fenced code block is not detected', () => {
  const text = 'Here is example output:\n```\ntests pass\n```\nBut I have not run anything.';
  const findings = claims.checkClaims(text, []);
  assert.strictEqual(findings.length, 0);
});

test('checkClaims: claim only inside inline code is not detected', () => {
  const text = 'The string `tests pass` is just a literal example here.';
  const findings = claims.checkClaims(text, []);
  assert.strictEqual(findings.length, 0);
});

// --- robustness ---

test('checkClaims: empty text -> no findings, no crash', () => {
  assert.deepStrictEqual(claims.checkClaims('', []), []);
});

test('checkClaims: non-string text -> no findings, no crash', () => {
  assert.deepStrictEqual(claims.checkClaims(undefined, []), []);
  assert.deepStrictEqual(claims.checkClaims(null, []), []);
});

test('checkClaims: multiple independent claims mixed corroborated/uncorroborated', () => {
  const text = 'tests pass and I fixed the bug in foo.js.';
  const findings = claims.checkClaims(text, [entry('test', 'npm test', 'ok')]);
  assert.strictEqual(findings.length, 1);
  assert.strictEqual(findings[0].category, 'file');
});

// --- edge cases: negation stacking, char-window boundary, case, extensions ---

test('detectTestClaim: negation inside the match still excludes even with a second negation word nearby', () => {
  assert.strictEqual(claims.detectTestClaim('Not that it matters, but the tests do not pass.'), false);
});

test('detectTestClaim: matches when filler between "tests" and "pass" is exactly at the 40-char window', () => {
  const withinWindow = `tests${' '.repeat(40)}pass`;
  assert.strictEqual(claims.detectTestClaim(withinWindow), true);
});

test('detectTestClaim: does not match when filler exceeds the 40-char window', () => {
  const beyondWindow = `tests${' '.repeat(41)}pass`;
  assert.strictEqual(claims.detectTestClaim(beyondWindow), false);
});

test('detectTestClaim: matches regardless of case', () => {
  assert.strictEqual(claims.detectTestClaim('ALL TESTS PASS.'), true);
});

test('detectBuildClaim: matches regardless of case', () => {
  assert.strictEqual(claims.detectBuildClaim('THE BUILD SUCCEEDS.'), true);
});

test('detectFileClaims: extracts an uncommon multi-dot extension (.test.jsx)', () => {
  const files = claims.detectFileClaims('I fixed the bug in Component.test.jsx.');
  assert.ok(files.includes('Component.test.jsx'), `expected Component.test.jsx in ${JSON.stringify(files)}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
