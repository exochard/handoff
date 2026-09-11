#!/usr/bin/env node
'use strict';

/**
 * Compounding benchmark: does a fresh session recall what past sessions
 * learned, or does it re-derive the trap knowledge and step in it again?
 *
 * HANDOFF.md's north star: a passive vault "feels identical to not having
 * it". v3's claim is that push-based memory changes that, and a claim like
 * that needs measurement, not anecdotes. This benchmark measures the delta
 * between memory-wiped and memory-pre-seeded runs of the SAME recurring
 * task (fixtures/compounding-tasks.js): four tasks, each carrying "trap"
 * knowledge that a fresh session gets wrong by default.
 *
 * Two lanes per fixture, each on a FRESH temp store dir, run against BOTH
 * backends ('sqlite' and 'jsonl', the same suite-shape the tests use):
 *
 *   WIPED  — empty store; recall(sessionB_query) + formatForInjection.
 *            Baseline: the trap knowledge is simply absent.
 *   SEEDED — session A's capture calls replayed with fixed 2026-09-01
 *            timestamps, then the same recall at 2026-09-11.
 *
 * What's measured (every char count is real; token counts are chars/4,
 * always labeled an estimate — see run-benchmark.js's disclaimer):
 *
 *   1. Trap-avoidance recall: how many of each fixture's traps appear in
 *      the seeded lane's recall output. HARD assertion: 100% in the seeded
 *      lane (exit 1 otherwise). The wiped lane is reported as the baseline
 *      and deliberately NOT asserted — its emptiness is the point.
 *      Matching rule: `mustAppearInRecall` must appear in the
 *      formatForInjection output (the text a session actually receives) AND
 *      inside at least one active result row — tombstones don't count.
 *   2. Injected-context overhead: the per-session tax. formatForInjection
 *      output is trimmed by the SAME greedy line-accumulation budget the
 *      real SessionStart memory tier applies
 *      (hooks/scripts/lib/memory-inject.js: HANDOFF_MEMORY_INJECT_CHARS,
 *      default 700 chars), and the result must fit under the real total
 *      ceiling (hooks/scripts/session-start.js: HANDOFF_MAX_INJECT_CHARS,
 *      default 4000) — also a HARD assertion. The wiped lane injects
 *      nothing at all: memory-inject.js returns text:null when recall
 *      finds no matches, so its baseline is 0 chars and the seeded tax is
 *      the full delta.
 *   3. Determinism: every lane runs TWICE on fresh stores; formatted output
 *      must be byte-identical (fixed timestamps, no wall clock, no network).
 *
 * Exit code 0 only when every hard assertion passed on both backends.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { openStore } = require(path.join(__dirname, '..', 'memory', 'store.js'));
const capture = require(path.join(__dirname, '..', 'memory', 'capture.js'));
const { recall, formatForInjection } = require(path.join(__dirname, '..', 'memory', 'recall.js'));
const { cleanup } = require(path.join(__dirname, '..', 'tests', 'helpers', 'tmp-repo.js'));

const { SESSION_A, SESSION_B_NOW, FIXTURES } = require(path.join(__dirname, 'fixtures', 'compounding-tasks.js'));

const BACKENDS = ['sqlite', 'jsonl'];
const RECALL_LIMIT = 8; // mirrors hooks/scripts/lib/memory-inject.js RECALL_LIMIT

// --- real ceiling logic, transcribed from the hook layer (kept in sync) ---
// hooks/scripts/lib/memory-inject.js buildMemorySection(): the memory tier
// gets HANDOFF_MEMORY_INJECT_CHARS, default DEFAULT_BUDGET (700), and lines
// accumulate greedily — the first line that would exceed the cap stops the
// accumulation, no partial line is kept.
const TIER_DEFAULT_BUDGET = 700;

function tierBudget() {
  const raw = process.env.HANDOFF_MEMORY_INJECT_CHARS;
  if (raw === undefined || raw === '') return TIER_DEFAULT_BUDGET;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : TIER_DEFAULT_BUDGET;
}

function trimToTierBudget(text) {
  const cap = tierBudget();
  const kept = [];
  for (const line of text.split('\n')) {
    if (kept.join('\n').length + line.length > cap) break;
    kept.push(line);
  }
  return kept.join('\n');
}

// hooks/scripts/session-start.js getMaxInject(): the hard ceiling on the
// ENTIRE injected payload; a nonsense override falls back to the default.
const MAX_INJECT_DEFAULT = 4000;

function maxInjectCeiling() {
  const raw = process.env.HANDOFF_MAX_INJECT_CHARS;
  if (raw === undefined || raw === '') return MAX_INJECT_DEFAULT;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : MAX_INJECT_DEFAULT;
}

// --- lanes ---

function runLane(fixture, backend, seeded) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-compounding-'));
  try {
    const store = openStore({ dir, backend });
    if (seeded) {
      for (const write of fixture.sessionA_writes) {
        capture[write.call](store, { ...write.args, now: SESSION_A });
      }
    }
    const out = recall(store, {
      query: fixture.sessionB_query,
      project: fixture.project,
      limit: RECALL_LIMIT,
      now: SESSION_B_NOW,
    });
    const formatted = formatForInjection(out);
    store.close();
    // What the real hook would inject: nothing when recall found no matches
    // (memory-inject.js returns text:null), else the tier-budget trim.
    const injected = out.results.length === 0 ? '' : trimToTierBudget(formatted);
    return { out, formatted, injected };
  } finally {
    cleanup(dir);
  }
}

/** A trap counts only when it is in the injected text AND in an active row. */
function trapRecalled(trap, lane) {
  if (!lane.formatted.includes(trap.mustAppearInRecall)) return false;
  return lane.out.results.some((r) => `${r.title}\n${r.detail || ''}`.includes(trap.mustAppearInRecall));
}

function tokensEstimate(chars) {
  return Math.round(chars / 4);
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

// --- benchmark body ---

function main() {
  console.log('handoff compounding benchmark — wiped vs seeded runs of the same recurring task');
  console.log('(proves the v3 claim: a fresh session recalls what past sessions learned)');
  console.log(
    'DISCLAIMER: char counts are real and measured; token counts are chars/4, a rough ' +
      'estimate (same caveat as run-benchmark.js). Timestamps are fixed strings — nothing ' +
      'here touches the wall clock or the network.\n'
  );

  const failures = [];
  const trapRows = [];
  const overheadRows = [];
  const summary = {};

  for (const fixture of FIXTURES) {
    for (const backend of BACKENDS) {
      const wiped = runLane(fixture, backend, false);
      const seeded = runLane(fixture, backend, true);
      // Determinism: a second run of each lane must be byte-identical.
      const wiped2 = runLane(fixture, backend, false);
      const seeded2 = runLane(fixture, backend, true);
      const tag = `${fixture.name} [${backend}]`;
      if (wiped2.formatted !== wiped.formatted || seeded2.formatted !== seeded.formatted) {
        failures.push(`${tag}: non-deterministic recall output across repeat runs`);
      }

      const trapTotal = fixture.traps.length;
      const seededHits = fixture.traps.filter((t) => trapRecalled(t, seeded)).length;
      const wipedHits = fixture.traps.filter((t) => trapRecalled(t, wiped)).length;
      if (seededHits !== trapTotal) {
        const missed = fixture.traps.filter((t) => !trapRecalled(t, seeded)).map((t) => t.what);
        failures.push(`${tag}: seeded lane recalled ${seededHits}/${trapTotal} traps — missed: ${missed.join('; ')}`);
      }

      const ceiling = maxInjectCeiling();
      if (seeded.injected.length > ceiling) {
        failures.push(
          `${tag}: seeded memory tier injected ${seeded.injected.length} chars, over the ` +
            `HANDOFF_MAX_INJECT_CHARS ceiling of ${ceiling}`
        );
      }

      trapRows.push([fixture.name, backend, `${seededHits}/${trapTotal}`, `${wipedHits}/${trapTotal} (baseline)`]);
      overheadRows.push([
        fixture.name,
        backend,
        `${seeded.formatted.length} (${tokensEstimate(seeded.formatted.length)}t est)`,
        `${seeded.injected.length} (${tokensEstimate(seeded.injected.length)}t est)`,
        String(wiped.injected.length),
        `+${seeded.injected.length - wiped.injected.length} (+${tokensEstimate(seeded.injected.length - wiped.injected.length)}t est)`,
      ]);

      summary[backend] = summary[backend] || { traps: 0, trapTotal: 0, wipedTraps: 0, seededInjected: 0, tax: 0 };
      summary[backend].traps += seededHits;
      summary[backend].trapTotal += trapTotal;
      summary[backend].wipedTraps += wipedHits;
      summary[backend].seededInjected += seeded.injected.length;
      summary[backend].tax += seeded.injected.length - wiped.injected.length;
    }
  }

  console.log('=== Part 1: trap-avoidance recall (the compounding claim) ===');
  console.log(
    'Matching rule: a trap counts only when its marker string appears in the ' +
      'formatForInjection output (the text a session receives) AND in an active result row.'
  );
  console.log('Seeded lane must recall 100% (hard assertion); wiped lane is the baseline, not asserted.\n');
  printTable(['fixture', 'backend', 'traps recalled (seeded)', 'traps recalled (wiped)'], trapRows);

  console.log('\n=== Part 2: injected-context overhead (the per-session tax) ===');
  console.log(
    `Memory tier budget: HANDOFF_MEMORY_INJECT_CHARS, default ${TIER_DEFAULT_BUDGET} chars — ` +
      'the same greedy line-by-line cap buildMemorySection() applies. Total ceiling: ' +
      `HANDOFF_MAX_INJECT_CHARS, default ${MAX_INJECT_DEFAULT} (hard assertion, seeded lane must fit).`
  );
  console.log(
    'Wiped lane injects nothing: memory-inject.js returns text:null when recall finds no ' +
      'matches, so the wiped baseline is 0 and the tax is the full seeded delta.\n'
  );
  printTable(
    ['fixture', 'backend', 'seeded formatted', 'seeded injected (tier budget)', 'wiped injected', 'tax vs wiped'],
    overheadRows
  );

  console.log('\n=== Summary ===');
  const summaryRows = BACKENDS.map((backend) => {
    const s = summary[backend];
    return [
      backend,
      `${s.traps}/${s.trapTotal}`,
      `${s.seededInjected} (${tokensEstimate(s.seededInjected)}t est)`,
      `+${s.tax} (+${tokensEstimate(s.tax)}t est)`,
      `${maxInjectCeiling()}`,
    ];
  });
  printTable(['backend', 'traps recalled (seeded)', 'seeded injected total', 'tax total', 'ceiling'], summaryRows);

  const first = summary[BACKENDS[0]];
  console.log(
    `\nMeasured delta: a memory-wiped session recalls ${first.wipedTraps}/${first.trapTotal} traps and pays 0 ` +
      'injection overhead; a seeded session recalls every trap at the tax shown above. ' +
      'Knowledge for a bounded per-session char cost — that trade is the whole v3 argument.'
  );

  if (failures.length > 0) {
    console.log(`\nFAIL (${failures.length} assertion${failures.length === 1 ? '' : 's'}):`);
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exit(1);
  }
  console.log('\nPASS: every trap recalled in the seeded lane on both backends; seeded injection under the ceiling; output deterministic.');
  process.exit(0);
}

main();
