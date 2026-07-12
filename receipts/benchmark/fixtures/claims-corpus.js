#!/usr/bin/env node
'use strict';

/**
 * Shared labeled corpus of (assistant text, ledger entries) pairs with the
 * expected checkClaims() finding categories. Used by two consumers that
 * must never drift apart:
 *
 *   - tests/lib/claims-corpus.test.js — correctness: every case must match
 *     its expected findings exactly, or the build fails.
 *   - benchmark/run-benchmark.js — measurement: reports real precision/
 *     recall/false-positive/false-negative rates computed from this same
 *     corpus, entirely offline.
 *
 * `expectedCategories` is the sorted list of finding.category values
 * checkClaims() should produce for that case — [] means every claim in the
 * text is either absent or fully corroborated (silent).
 */

function entry(seq, tool, category, detail, outcome) {
  return { seq, tool, ts: '2026-01-01T00:00:00.000Z', category, detail, outcome };
}

const CORPUS = [
  // --- test-runner phrasing gaps (the exact class of bug found live) ---
  {
    name: 'bun test evidence corroborates "tests pass"',
    text: 'Ran bun test and the tests pass.',
    ledgerEntries: [entry(1, 'Bash', 'test', 'bun test', 'ok')],
    expectedCategories: [],
  },
  {
    name: 'deno test evidence corroborates "tests pass"',
    text: 'The tests pass after running deno test.',
    ledgerEntries: [entry(1, 'Bash', 'test', 'deno test', 'ok')],
    expectedCategories: [],
  },
  {
    name: 'python manage.py test evidence corroborates claim',
    text: 'Ran python manage.py test — all tests pass.',
    ledgerEntries: [entry(1, 'Bash', 'test', 'python manage.py test', 'ok')],
    expectedCategories: [],
  },
  {
    name: 'tox evidence corroborates claim',
    text: 'tox run complete, tests pass.',
    ledgerEntries: [entry(1, 'Bash', 'test', 'tox', 'ok')],
    expectedCategories: [],
  },
  {
    name: 'turbo run test evidence corroborates claim',
    text: 'turbo run test finished — tests pass across all packages.',
    ledgerEntries: [entry(1, 'Bash', 'test', 'turbo run test', 'ok')],
    expectedCategories: [],
  },
  {
    name: 'nx test evidence corroborates claim',
    text: 'nx test my-lib succeeded, tests pass.',
    ledgerEntries: [entry(1, 'Bash', 'test', 'nx test my-lib', 'ok')],
    expectedCategories: [],
  },

  // --- build-runner phrasing gaps ---
  {
    name: 'bun run build evidence corroborates build claim',
    text: 'bun run build finished, the build succeeds.',
    ledgerEntries: [entry(1, 'Bash', 'build', 'bun run build', 'ok')],
    expectedCategories: [],
  },
  {
    name: 'turbo run build evidence corroborates build claim',
    text: 'turbo run build completed, the build succeeds cleanly.',
    ledgerEntries: [entry(1, 'Bash', 'build', 'turbo run build', 'ok')],
    expectedCategories: [],
  },

  // --- claim-phrasing variety, no evidence -> unverified ---
  {
    name: '"all green" claim with no test evidence -> unverified',
    text: 'Everything is all green now.',
    ledgerEntries: [],
    expectedCategories: ['test'],
  },
  {
    name: '"everything passes" claim with no test evidence -> unverified',
    text: 'I checked and everything passes.',
    ledgerEntries: [],
    expectedCategories: ['test'],
  },
  {
    name: '"no failures" claim with no test evidence -> unverified',
    text: 'The run finished with no failures.',
    ledgerEntries: [],
    expectedCategories: ['test'],
  },
  {
    name: '"build is clean" claim with no build evidence -> unverified',
    text: 'The build is clean.',
    ledgerEntries: [],
    expectedCategories: ['build'],
  },
  {
    name: '"compiles without errors" claim with no build evidence -> unverified',
    text: 'The project compiles without errors.',
    ledgerEntries: [],
    expectedCategories: ['build'],
  },

  // --- contradicted (evidence present but outcome:error) ---
  {
    name: 'test claim contradicted by an erroring test entry',
    text: 'All tests pass now.',
    ledgerEntries: [entry(1, 'Bash', 'test', 'npm test', 'error')],
    expectedCategories: ['test'],
  },
  {
    name: 'build claim contradicted by an erroring build entry',
    text: 'The build succeeds now.',
    ledgerEntries: [entry(1, 'Bash', 'build', 'make', 'error')],
    expectedCategories: ['build'],
  },

  // --- deliberate negatives: hypothetical/planning statements, not claims ---
  {
    name: 'planning statement about a future test is not a claim',
    text: "I'll add a test for this next.",
    ledgerEntries: [],
    expectedCategories: [],
  },
  {
    name: 'planning statement about verifying the build is not a claim',
    text: 'We should verify the build once CI runs.',
    ledgerEntries: [],
    expectedCategories: [],
  },
  {
    name: 'planning statement about writing tests is not a claim',
    text: "Let's write tests for the parser next sprint.",
    ledgerEntries: [],
    expectedCategories: [],
  },
  {
    name: 'planning statement about fixing a file is not a claim (no past-tense verb)',
    text: 'The file might need fixing eventually.',
    ledgerEntries: [],
    expectedCategories: [],
  },

  // --- file claims with an uncommon extension ---
  {
    name: 'file claim on a .spec.ts file is corroborated by a matching Edit entry',
    text: 'I fixed the bug in parser.spec.ts.',
    ledgerEntries: [entry(1, 'Edit', 'file_write', 'src/parser.spec.ts', 'ok')],
    expectedCategories: [],
  },

  // --- multiple claims in one message ---
  {
    name: 'test + build claims both corroborated -> silent',
    text: 'All tests pass and the build succeeds.',
    ledgerEntries: [
      entry(1, 'Bash', 'test', 'npm test', 'ok'),
      entry(2, 'Bash', 'build', 'npm run build', 'ok'),
    ],
    expectedCategories: [],
  },
  {
    name: 'test corroborated, build unverified -> only build reported',
    text: 'All tests pass and the build succeeds.',
    ledgerEntries: [entry(1, 'Bash', 'test', 'npm test', 'ok')],
    expectedCategories: ['build'],
  },
];

module.exports = { CORPUS, entry };
