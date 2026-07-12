#!/usr/bin/env node
'use strict';

/**
 * Receipts benchmark: two real, offline measurements, no API calls.
 *
 * Token-savings framing doesn't fit receipts the way it fits Kairos --
 * receipts doesn't reduce injected content, it catches unverified claims.
 * So instead this measures the two numbers that actually represent its
 * value and cost:
 *
 *   Part A - hook latency overhead: real spawnSync wall-clock timing for
 *   post-tool-use.js and stop.js against ledgers of increasing size.
 *   Relevant because PostToolUse fires on every single tool call in a
 *   turn, unlike Kairos's once-per-session SessionStart.
 *
 *   Part B - claim-detection accuracy: real checkClaims() calls against
 *   the shared labeled corpus (benchmark/fixtures/claims-corpus.js, the
 *   same corpus tests/lib/claims-corpus.test.js asserts exact-match on),
 *   reported as precision/recall/F1/false-positive-rate.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ledgerLib = require(path.join(__dirname, '..', 'hooks', 'scripts', 'lib', 'ledger.js'));
const claimsLib = require(path.join(__dirname, '..', 'hooks', 'scripts', 'lib', 'claims.js'));
const { CORPUS } = require(path.join(__dirname, 'fixtures', 'claims-corpus.js'));

const POST_TOOL_USE_SCRIPT = path.join(__dirname, '..', 'hooks', 'scripts', 'post-tool-use.js');
const STOP_SCRIPT = path.join(__dirname, '..', 'hooks', 'scripts', 'stop.js');

const TRIALS_PER_SIZE = 5;
const LEDGER_SIZES = [0, 10, 100, 500];

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'receipts-benchmark-'));
}

function seedLedger(dir, sessionId, size) {
  ledgerLib.resetLedger(dir, sessionId);
  for (let i = 0; i < size; i++) {
    ledgerLib.appendEntry(dir, sessionId, 'Read', { file_path: `file${i}.js` }, {});
  }
}

function timeSpawn(script, dir, payload) {
  const startedAt = process.hrtime.bigint();
  const result = spawnSync('node', [script], {
    cwd: dir,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 10000,
  });
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  return { elapsedMs, result };
}

function runTimingTrials(script, dir, payload, n) {
  const timings = [];
  for (let i = 0; i < n; i++) {
    const { elapsedMs } = timeSpawn(script, dir, payload);
    timings.push(elapsedMs);
  }
  return {
    minMs: Math.min(...timings),
    avgMs: timings.reduce((a, b) => a + b, 0) / timings.length,
    maxMs: Math.max(...timings),
  };
}

function formatRow(cols, widths) {
  return cols.map((c, i) => String(c).padEnd(widths[i])).join('  ');
}

function printTable(header, rows) {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  console.log(formatRow(header, widths));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) console.log(formatRow(row, widths));
}

// --- Part A: hook latency overhead by ledger size ---

function runLatencyBenchmark() {
  console.log('=== Part A: hook latency overhead by ledger size (real spawnSync wall-clock timing) ===');
  console.log(`Each point is ${TRIALS_PER_SIZE} real spawnSync trials against the actual hook scripts.\n`);

  const rows = [];
  for (const size of LEDGER_SIZES) {
    const dir = mkTempDir();
    try {
      const sessionId = 'bench';
      seedLedger(dir, sessionId, size);

      const postToolUseTiming = runTimingTrials(
        POST_TOOL_USE_SCRIPT,
        dir,
        {
          cwd: dir,
          session_id: sessionId,
          tool_name: 'Bash',
          tool_input: { command: 'npm test' },
          tool_response: {
            stdout: 'ok',
            stderr: '',
            interrupted: false,
            isImage: false,
            noOutputExpected: false,
          },
        },
        TRIALS_PER_SIZE
      );

      const stopTiming = runTimingTrials(
        STOP_SCRIPT,
        dir,
        { cwd: dir, session_id: sessionId, last_assistant_message: 'tests pass.' },
        TRIALS_PER_SIZE
      );

      rows.push({ size, postToolUseTiming, stopTiming });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const header = ['ledger size', 'PostToolUse min/avg/max (ms)', 'Stop min/avg/max (ms)'];
  const tableRows = rows.map((r) => [
    r.size,
    `${r.postToolUseTiming.minMs.toFixed(1)} / ${r.postToolUseTiming.avgMs.toFixed(1)} / ${r.postToolUseTiming.maxMs.toFixed(1)}`,
    `${r.stopTiming.minMs.toFixed(1)} / ${r.stopTiming.avgMs.toFixed(1)} / ${r.stopTiming.maxMs.toFixed(1)}`,
  ]);
  printTable(header, tableRows);
  console.log(
    "\nPostToolUse fires on every single tool call in a turn (not once per session like Kairos's " +
      'SessionStart), so this per-call overhead is the operationally relevant cost for receipts.\n'
  );
}

// --- Part B: claim-detection accuracy against the shared labeled corpus ---

function runAccuracyBenchmark() {
  console.log('=== Part B: claim-detection accuracy against the shared labeled corpus ===');
  console.log(
    `${CORPUS.length} labeled cases (benchmark/fixtures/claims-corpus.js), computed by calling the ` +
      'real checkClaims() function -- nothing simulated.\n'
  );

  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let exactMatches = 0;
  const mismatches = [];

  for (const c of CORPUS) {
    const findings = claimsLib.checkClaims(c.text, c.ledgerEntries);
    const actualCategories = findings.map((f) => f.category).sort();
    const expectedCategories = [...c.expectedCategories].sort();

    const expectedFlag = expectedCategories.length > 0;
    const actualFlag = actualCategories.length > 0;

    if (expectedFlag && actualFlag) tp += 1;
    else if (!expectedFlag && actualFlag) fp += 1;
    else if (expectedFlag && !actualFlag) fn += 1;
    else tn += 1;

    const exact = JSON.stringify(actualCategories) === JSON.stringify(expectedCategories);
    if (exact) exactMatches += 1;
    else mismatches.push({ name: c.name, expectedCategories, actualCategories });
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const falsePositiveRate = fp + tn > 0 ? fp / (fp + tn) : 0;

  const header = ['metric', 'value'];
  const rows = [
    ['corpus size', CORPUS.length],
    [
      'exact-match rate (all expected categories, no more no less)',
      `${exactMatches}/${CORPUS.length} (${((exactMatches / CORPUS.length) * 100).toFixed(1)}%)`,
    ],
    ['true positives (correctly flagged)', tp],
    ['false positives (flagged, should not have been)', fp],
    ['false negatives (missed, should have been flagged)', fn],
    ['true negatives (correctly silent)', tn],
    ['precision', precision.toFixed(3)],
    ['recall', recall.toFixed(3)],
    ['F1', f1.toFixed(3)],
    ['false-positive rate', falsePositiveRate.toFixed(3)],
  ];
  printTable(header, rows);

  if (mismatches.length > 0) {
    console.log('\nMismatches (regressions -- should be 0 if tests/lib/claims-corpus.test.js passes):');
    for (const m of mismatches) {
      console.log(`  - ${m.name}: expected ${JSON.stringify(m.expectedCategories)}, got ${JSON.stringify(m.actualCategories)}`);
    }
  } else {
    console.log('\nNo mismatches -- every corpus case matched exactly.');
  }
  console.log(
    '\nThis corpus is hand-labeled and intentionally narrow -- 100% here means "consistent with ' +
      'known cases," not "will never miss a real-world phrasing." Real coverage grows only by ' +
      'adding more labeled cases, same as the fix for the live `node tests/run-all.js` gap this ' +
      'session.'
  );
}

function main() {
  console.log('Receipts detection-accuracy + hook-latency benchmark');
  console.log(
    '(all numbers below are real: real spawnSync timing, real checkClaims() calls -- no API calls, ' +
      'fully offline)\n'
  );
  runLatencyBenchmark();
  runAccuracyBenchmark();
}

main();
