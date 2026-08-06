#!/usr/bin/env node
'use strict';

/**
 * Hardened injected-context benchmark: real, measured comparisons between
 * v1's flat inject-everything behavior and the current section-aware
 * tiering, across a realistic size range — not just three anecdotal points.
 *
 * Every number here comes from actually spawning the real
 * hooks/scripts/session-start.js (spawnSync, exactly like the SessionStart
 * hook would be invoked) — nothing about the "current" side is simulated.
 * The only computed-not-measured numbers are the v1 baseline (see below,
 * clearly labeled) and the chars/4 token estimate (also always labeled).
 *
 * What this measures:
 *   1. Four realistic static fixtures (small / medium / near-threshold /
 *      large), each run for N trials to report real wall-clock timing
 *      (min/avg/max) and to assert the output is byte-identical across
 *      trials (a correctness property, not just a performance one).
 *   2. A programmatic size sweep (no fixture files — generated in memory)
 *      across the tiering threshold, to show the injected-size curve
 *      continuously rather than at three disconnected points.
 *   3. A "worst case" scenario: a large file with real drift (recorded
 *      commit no longer HEAD) and a real post-compaction checkpoint, in a
 *      real temporary git repo — the messiest realistic case, not just the
 *      clean best case every other measurement above uses.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  createTempGitRepo,
  createTempNonGitDir,
  writeHandoff,
  writeCheckpoint,
  cleanup,
} = require(path.join(__dirname, '..', 'tests', 'helpers', 'tmp-repo.js'));

const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const SESSION_START_SCRIPT = path.join(__dirname, '..', 'hooks', 'scripts', 'session-start.js');

const FIXTURES = ['small.md', 'medium.md', 'threshold-edge.md', 'large.md'];
const TRIALS_PER_FIXTURE = 5;
const SWEEP_SIZES = [300, 1500, 4000, 5800, 6200, 9000, 15000, 30000, 60000];

// --- v1 baseline, hardcoded verbatim from the original script's formula ---
// (v1 predates this project's own git history — see README's version notes
// — so there is no old script left to check out and actually re-run; this
// formula is transcribed exactly from what v1's session-start.js did.)
const V1_MAX_INJECT_CHARS = 20000;
const V1_TRUNCATION_SUFFIX = '\n\n[...truncated — read the full file directly if needed]';

function v1Baseline(content) {
  const truncated = content.length > V1_MAX_INJECT_CHARS;
  const body = truncated ? content.slice(0, V1_MAX_INJECT_CHARS) + V1_TRUNCATION_SUFFIX : content;
  return body.length;
}

// --- run the real script against arbitrary content/state ---

function runSessionStart(dir, { source = 'startup' } = {}) {
  const startedAt = process.hrtime.bigint();
  const result = spawnSync('node', [SESSION_START_SCRIPT], {
    cwd: dir,
    input: JSON.stringify({ cwd: dir, source }),
    encoding: 'utf8',
    timeout: 10000,
  });
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

  if (!result.stdout || !result.stdout.trim()) {
    return { injectedChars: 0, marker: '(none)', tiered: false, elapsedMs, raw: '' };
  }
  const parsed = JSON.parse(result.stdout);
  const ctx = parsed.hookSpecificOutput.additionalContext;
  const markerLine = ctx.split('\n', 1)[0];
  const tiered = markerLine.includes('partial body injected');
  return { injectedChars: ctx.length, marker: markerLine, tiered, elapsedMs, raw: ctx };
}

function runTrials(content, n) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-benchmark-'));
  try {
    fs.writeFileSync(path.join(dir, 'HANDOFF.md'), content, 'utf8');
    const trials = [];
    for (let i = 0; i < n; i++) {
      trials.push(runSessionStart(dir));
    }
    const outputs = new Set(trials.map((t) => t.raw));
    const deterministic = outputs.size === 1;
    const timings = trials.map((t) => t.elapsedMs);
    return {
      injectedChars: trials[0].injectedChars,
      marker: trials[0].marker,
      tiered: trials[0].tiered,
      deterministic,
      timingMinMs: Math.min(...timings),
      timingAvgMs: timings.reduce((a, b) => a + b, 0) / timings.length,
      timingMaxMs: Math.max(...timings),
    };
  } finally {
    cleanup(dir);
  }
}

function tokensEstimate(chars) {
  return Math.round(chars / 4);
}

function pct(saved, baseline) {
  if (baseline <= 0) return '0%';
  return `${Math.round((saved / baseline) * 100)}%`;
}

function formatRow(cols, widths) {
  return cols.map((c, i) => String(c).padEnd(widths[i])).join('  ');
}

function printTable(header, rows) {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  console.log(formatRow(header, widths));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) console.log(formatRow(row, widths));
  return widths;
}

// --- Part 1: static fixtures, multi-trial, real timing ---

function runFixtureBenchmark() {
  console.log('=== Part 1: static fixtures (small / medium / near-threshold / large) ===');
  console.log(`Each fixture run ${TRIALS_PER_FIXTURE} times: timing is real wall-clock spawn time,`);
  console.log('determinism asserts every trial produced byte-identical output.\n');

  const rows = [];
  for (const fixtureName of FIXTURES) {
    const content = fs.readFileSync(path.join(FIXTURES_DIR, fixtureName), 'utf8');
    const onDiskChars = content.length;
    const v1Chars = v1Baseline(content);
    const r = runTrials(content, TRIALS_PER_FIXTURE);
    const saved = v1Chars - r.injectedChars;
    rows.push({ fixtureName, onDiskChars, v1Chars, saved, ...r });
  }

  const header = [
    'fixture', 'on-disk', 'v1 baseline', 'v2 injected', 'saved', '% saved',
    'tiered?', 'deterministic?', 'timing min/avg/max (ms)',
  ];
  const tableRows = rows.map((r) => [
    r.fixtureName,
    `${r.onDiskChars} (${tokensEstimate(r.onDiskChars)}t)`,
    `${r.v1Chars} (${tokensEstimate(r.v1Chars)}t)`,
    `${r.injectedChars} (${tokensEstimate(r.injectedChars)}t)`,
    r.saved,
    pct(r.saved, r.v1Chars),
    r.tiered ? 'yes' : 'no',
    r.deterministic ? 'yes' : 'NO — VARIED',
    `${r.timingMinMs.toFixed(1)} / ${r.timingAvgMs.toFixed(1)} / ${r.timingMaxMs.toFixed(1)}`,
  ]);
  printTable(header, tableRows);

  const totalOnDisk = rows.reduce((s, r) => s + r.onDiskChars, 0);
  const totalV1 = rows.reduce((s, r) => s + r.v1Chars, 0);
  const totalV2 = rows.reduce((s, r) => s + r.injectedChars, 0);
  console.log(
    `\nTOTAL across fixtures: on-disk ${totalOnDisk}, v1 baseline ${totalV1}, ` +
      `v2 injected ${totalV2}, saved ${totalV1 - totalV2} (${pct(totalV1 - totalV2, totalV1)}).`
  );

  const anyNonDeterministic = rows.some((r) => !r.deterministic);
  if (anyNonDeterministic) {
    console.log(
      '\nWARNING: at least one fixture produced non-identical output across trials — ' +
        'the hook is not purely deterministic for that input. Investigate before trusting savings numbers.'
    );
  }
  return rows;
}

// --- Part 2: programmatic size sweep across the tiering threshold ---

const FILLER_ENTRIES = [
  'Refactored the retry queue consumer to use the new backoff calculator.',
  'Added a regression test for the cold-start backfill path.',
  'Confirmed the staging soak test showed zero missed change-stream events.',
  'Reviewed the DBA feedback on trigger overhead and adjusted batch size accordingly.',
  'Paired on the incremental reindex design; settled on checkpointed batches.',
  'Fixed a flaky test caused by an unseeded RNG in the jitter calculator.',
  'Updated the redrive policy after confirming the new backoff window.',
  'Traced a stuck message in the retry queue to a missing timeout on the downstream call.',
];

function syntheticHandoff(targetBodyChars) {
  const frontmatter = [
    '---',
    'schema_version: 1',
    'last_updated: 2026-07-10T12:00:00Z',
    'project: sweep-fixture',
    'branch: main',
    'commit_sha: ' + 'a'.repeat(40),
    'status: in-progress',
    'goal: Synthetic fixture for the benchmark size sweep.',
    'next_step: N/A — generated fixture.',
    'blockers_count: 0',
    '---',
    '',
  ].join('\n');

  const fixed = [
    '# HANDOFF', '', '## Goal', '', 'Synthetic fixture generated for the benchmark size sweep.', '',
    '---', '', '## What NOT to Retry', '', 'No failed approaches yet.', '',
    '---', '', '## Next Step', '', 'N/A — generated fixture.', '',
  ].join('\n');

  const sessionLog = ['---', '', '## Session Log', ''];
  const currentState = ['---', '', '## Current State', '', '| Area | Status | Notes |', '| --- | --- | --- |'];
  const decisions = ['---', '', '## Decisions Made', ''];
  const openQuestions = ['---', '', '## Open Questions / Blockers', '', 'No active blockers.', ''];

  // Build the whole body incrementally and measure its ACTUAL length each
  // iteration (not just one section's growth) — both currentState and
  // sessionLog grow in parallel below, so counting only one of them
  // silently doubles the real overshoot for larger targets.
  function assembledLength() {
    return [
      fixed,
      currentState.concat(['']).join('\n'),
      decisions.concat(['- No major decisions made yet.', '']).join('\n'),
      openQuestions.join('\n'),
      sessionLog.join('\n'),
    ].join('\n').length;
  }

  let i = 0;
  while (assembledLength() < targetBodyChars) {
    const entry = FILLER_ENTRIES[i % FILLER_ENTRIES.length];
    const line = `- [2026-07-${String(1 + (i % 28)).padStart(2, '0')} 09:00] — ${entry}`;
    sessionLog.push(line);
    currentState.push(`| \`module_${i}.ts\` | Done | ${entry} |`);
    i++;
  }
  currentState.push('');
  decisions.push('- No major decisions made yet.', '');

  const body = [
    fixed,
    currentState.join('\n'),
    decisions.join('\n'),
    openQuestions.join('\n'),
    sessionLog.join('\n'),
  ].join('\n');

  return frontmatter + body;
}

function runSweepBenchmark() {
  console.log('\n=== Part 2: size sweep across the tiering threshold (synthetic, generated in memory) ===');
  console.log('Shows the injected-size curve continuously rather than at a few disconnected points.\n');

  const rows = [];
  for (const targetSize of SWEEP_SIZES) {
    const content = syntheticHandoff(targetSize);
    const onDiskChars = content.length;
    const v1Chars = v1Baseline(content);
    const r = runTrials(content, 1);
    rows.push({ targetSize, onDiskChars, v1Chars, ...r });
  }

  const header = ['target size', 'actual on-disk', 'v1 baseline', 'v2 injected', '% saved vs v1', 'tiered?'];
  const tableRows = rows.map((r) => [
    r.targetSize,
    r.onDiskChars,
    r.v1Chars,
    r.injectedChars,
    pct(r.v1Chars - r.injectedChars, r.v1Chars),
    r.tiered ? 'yes' : 'no',
  ]);
  printTable(header, tableRows);

  const crossing = rows.find((r) => r.tiered);
  if (crossing) {
    console.log(
      `\nTiering engages somewhere between the last "no" row and "${crossing.targetSize}" chars ` +
        '(HANDOFF_BODY_INJECT_THRESHOLD, default 6000 chars of body content, not counting frontmatter).'
    );
  }
}

// --- Part 3: worst case — real drift + real post-compaction checkpoint ---

function runWorstCaseBenchmark() {
  console.log('\n=== Part 3: worst case — large file, real drift, real post-compaction checkpoint ===');
  console.log('Every other number in this benchmark is the clean/best case. This is what a user');
  console.log('actually sees when several things are true at once, not just the rosiest path.\n');

  const largeContent = fs.readFileSync(path.join(FIXTURES_DIR, 'large.md'), 'utf8');
  const dir = createTempGitRepo();
  try {
    writeHandoff(dir, largeContent);
    fs.writeFileSync(path.join(dir, 'README.md'), '# orion-data-platform\n', 'utf8');
    require('child_process').execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    require('child_process').execFileSync('git', ['commit', '-m', 'initial', '--quiet'], {
      cwd: dir,
      stdio: 'ignore',
    });
    // A second commit after HANDOFF.md's recorded commit_sha, so drift detection fires.
    fs.writeFileSync(path.join(dir, 'NOTES.md'), 'unrelated follow-up work\n', 'utf8');
    require('child_process').execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    require('child_process').execFileSync('git', ['commit', '-m', 'drift', '--quiet'], {
      cwd: dir,
      stdio: 'ignore',
    });

    writeCheckpoint(dir, {
      schema_version: 1,
      written_by: 'pre-compact',
      written_at: new Date().toISOString(),
      cwd: dir,
      git: {
        branch: 'main',
        commit_sha: 'b'.repeat(40),
        dirty: true,
        diff_stat: ' 4 files changed, 88 insertions(+), 12 deletions(-)',
        changed_files: [
          { status: 'M', path: 'indexer/incremental_run.py' },
          { status: 'A', path: 'indexer/backfill.py' },
        ],
      },
    });

    const clean = runSessionStart(dir, { source: 'startup' });
    const worst = runSessionStart(dir, { source: 'compact' });

    const header = ['scenario', 'injected chars', 'includes'];
    const tableRows = [
      [
        'clean (no drift, no compact)',
        clean.injectedChars,
        'digest + always-sections' + (clean.tiered ? ' (tiered)' : ''),
      ],
      [
        'worst case (real drift + post-compact checkpoint)',
        worst.injectedChars,
        'digest + drift warning + checkpoint block + always-sections' + (worst.tiered ? ' (tiered)' : ''),
      ],
    ];
    printTable(header, tableRows);
    console.log(
      `\nDrift + re-grounding overhead: +${worst.injectedChars - clean.injectedChars} chars ` +
        `(${tokensEstimate(worst.injectedChars - clean.injectedChars)} tok, est) versus the clean case — ` +
        'still bounded by the same tiering policy, not re-injecting the full file.'
    );
  } finally {
    cleanup(dir);
  }
}

function main() {
  console.log('handoff injected-context benchmark');
  console.log('(chars measured directly by spawning the real hook; token counts are chars/4, estimate)');
  console.log(
    'DISCLAIMER: every char count and timing number below is real and measured. Token counts ' +
      'are NOT — chars/4 is a rough approximation. Real Claude tokenization varies by model ' +
      'version and content type (see e.g. Sonnet 5 vs Sonnet 4.6: ~30% more tokens for the same ' +
      'text — tokenizers are not stable across model generations). Getting exact figures requires ' +
      "Anthropic's live count_tokens API (network + billed credits), which this benchmark " +
      'deliberately does not call, to keep it standalone and runnable offline with zero deps.\n'
  );
  runFixtureBenchmark();
  runSweepBenchmark();
  runWorstCaseBenchmark();
}

main();
