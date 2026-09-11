#!/usr/bin/env node
'use strict';

/**
 * Importer tests: HANDOFF.md → episode/decision-facts/avoid-patterns,
 * Claude per-project memory → global facts, content-hash idempotency,
 * dry-run writes nothing (no store files created), and forgetting wins
 * over re-import (a tombstoned row is never resurrected).
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require(path.join(__dirname, '..', '..', 'memory', 'store.js'));
const capture = require(path.join(__dirname, '..', '..', 'memory', 'capture.js'));
const { runImport, parseMemoryFile, contentHash } = require(path.join(__dirname, '..', '..', 'memory', 'migrate.js'));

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

const NOW = '2026-09-11T09:00:00Z';

function mkdtemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `handoff-migrate-${process.pid}-`));
}

const HANDOFF_FIXTURE = [
  '---',
  'schema_version: 1',
  'last_updated: 2026-09-10T18:00:00Z',
  'project: demo-app',
  'branch: feature/memory',
  'status: in-progress',
  'goal: Ship the memory core',
  'next_step: Wire the MCP server into hooks',
  'blockers_count: 1',
  '---',
  '',
  '# HANDOFF',
  '',
  '## Current State',
  '',
  '- Store backend decided: SQLite with FTS5.',
  '',
  '## What NOT to Retry',
  '',
  '- Do not store memory under ~/.claude; other tools must share it.',
  '- Do not batch-rewrite confidence; decay is computed at read time.',
  '',
  '## Decisions Made',
  '',
  '- SQLite over JSONL as the primary backend: zero deps, FTS5 built in.',
  '- The memory db lives outside ~/.claude so Codex can share it.',
  '',
  '## Session Log',
  '',
  '- 2026-09-10: built the store.',
  '',
].join('\n');

function writeClaudeMemory(root) {
  const memoryDir = path.join(root, '-home-peppe--config', 'memory');
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.writeFileSync(
    path.join(memoryDir, 'working-preferences.md'),
    [
      '---',
      'name: working-preferences',
      'description: "Prefer shell tools for config work"',
      'metadata:',
      '  node_type: memory',
      '  type: feedback',
      '---',
      '',
      'On config work the user prefers shell tools over editor tools.',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(memoryDir, 'MEMORY.md'),
    '- [Working preferences](working-preferences.md) — shell tools.\n',
    'utf8'
  );
}

test('HANDOFF.md imports as one episode, two decision facts, two avoid patterns', () => {
  const dir = mkdtemp();
  const handoff = path.join(dir, 'HANDOFF.md');
  fs.writeFileSync(handoff, HANDOFF_FIXTURE, 'utf8');
  const store = openStore({ dir: path.join(dir, 'store'), backend: 'jsonl' });

  const report = runImport({ store, handoffPath: handoff, now: NOW });
  assert.strictEqual(report.episodes, 1);
  assert.strictEqual(report.facts, 2);
  assert.strictEqual(report.patterns, 2);
  assert.strictEqual(report.skipped, 0);

  const episodes = store.findEpisodes({ project: 'demo-app', goal: 'Ship the memory core' });
  assert.strictEqual(episodes.length, 1);
  assert.strictEqual(episodes[0].branch, 'feature/memory');
  assert.strictEqual(episodes[0].outcome, 'in-progress');
  assert.ok(episodes[0].digest.includes('Wire the MCP server into hooks'));
  assert.ok(episodes[0].digest.includes('Store backend decided'));

  const decisions = store.findFacts({
    subject: 'SQLite over JSONL as the primary backend: zero deps, FTS5 built in.',
    project: 'demo-app',
  });
  assert.strictEqual(decisions.length, 1);
  assert.strictEqual(decisions[0].kind, 'decision');

  const patterns = store.getPatternByFingerprint(`handoff-md:${contentHash('Do not store memory under ~/.claude; other tools must share it.')}`);
  assert.ok(patterns, 'expected the avoid-pattern from What NOT to Retry');
  assert.strictEqual(patterns.kind, 'avoid');
  store.close();
});

test('import is idempotent: a second run imports nothing and skips everything', () => {
  const dir = mkdtemp();
  const handoff = path.join(dir, 'HANDOFF.md');
  fs.writeFileSync(handoff, HANDOFF_FIXTURE, 'utf8');
  const storeDir = path.join(dir, 'store');
  const store = openStore({ dir: storeDir, backend: 'jsonl' });
  runImport({ store, handoffPath: handoff, now: NOW });
  store.close();

  const reopened = openStore({ dir: storeDir, backend: 'jsonl' });
  const again = runImport({ store: reopened, handoffPath: handoff, now: NOW });
  assert.strictEqual(again.episodes, 0);
  assert.strictEqual(again.facts, 0);
  assert.strictEqual(again.patterns, 0);
  assert.strictEqual(again.skipped, 5, 'episode + 2 facts + 2 patterns all skipped');
  reopened.close();
});

test('edited content re-imports as a supersession, not a silent overwrite', () => {
  const dir = mkdtemp();
  const handoff = path.join(dir, 'HANDOFF.md');
  const twoSentence = HANDOFF_FIXTURE.replace(
    '- SQLite over JSONL as the primary backend: zero deps, FTS5 built in.',
    '- SQLite over JSONL as the primary backend. Zero deps, FTS5 built in.'
  );
  fs.writeFileSync(handoff, twoSentence, 'utf8');
  const storeDir = path.join(dir, 'store');
  let store = openStore({ dir: storeDir, backend: 'jsonl' });
  const first = runImport({ store, handoffPath: handoff, now: NOW });
  assert.strictEqual(first.facts, 2);
  store.close();

  // Edit the tail AFTER the subject sentence: same subject, new content.
  const edited = twoSentence.replace(
    'SQLite over JSONL as the primary backend. Zero deps, FTS5 built in.',
    'SQLite over JSONL as the primary backend. Zero deps, FTS5 built in, porter tokenizer.'
  );
  fs.writeFileSync(handoff, edited, 'utf8');
  store = openStore({ dir: storeDir, backend: 'jsonl' });
  const report = runImport({ store, handoffPath: handoff, now: NOW });
  assert.strictEqual(report.facts, 1, 'the edited decision re-imports');
  assert.strictEqual(store.counts().supersededFacts, 1, 'and supersedes the old row');
  store.close();
});

test('Claude per-project memory imports as global facts; MEMORY.md index skipped', () => {
  const dir = mkdtemp();
  const claudeProjects = path.join(dir, 'projects');
  writeClaudeMemory(claudeProjects);
  const store = openStore({ dir: path.join(dir, 'store'), backend: 'jsonl' });

  const report = runImport({ store, claudeProjectsDir: claudeProjects, now: NOW });
  assert.strictEqual(report.facts, 1);
  const facts = store.findFacts({ subject: 'working-preferences', project: null });
  assert.strictEqual(facts.length, 1);
  assert.strictEqual(facts[0].project, null, 'imported as global memory');
  assert.ok(facts[0].content.includes('Prefer shell tools'));
  assert.ok(facts[0].content.includes('shell tools over editor tools'), 'description and body both present');
  store.close();
});

test('forget wins over re-import: a tombstoned row is never resurrected', () => {
  const dir = mkdtemp();
  const claudeProjects = path.join(dir, 'projects');
  writeClaudeMemory(claudeProjects);
  const storeDir = path.join(dir, 'store');
  const store = openStore({ dir: storeDir, backend: 'jsonl' });
  runImport({ store, claudeProjectsDir: claudeProjects, now: NOW });
  capture.forget(store, { subject: 'working-preferences', project: null });
  store.close();

  const reopened = openStore({ dir: storeDir, backend: 'jsonl' });
  const again = runImport({ store: reopened, claudeProjectsDir: claudeProjects, now: NOW });
  assert.strictEqual(again.facts, 0, 'tombstoned content must not come back');
  assert.strictEqual(again.skipped, 1);
  assert.strictEqual(reopened.counts().forgottenFacts, 1);
  reopened.close();
});

test('dry-run writes nothing: no store files created in a fresh directory', () => {
  const dir = mkdtemp();
  const handoff = path.join(dir, 'HANDOFF.md');
  fs.writeFileSync(handoff, HANDOFF_FIXTURE, 'utf8');
  const storeDir = path.join(dir, 'fresh-store');

  const report = runImport({ store: null, handoffPath: handoff, now: NOW, dryRun: true });
  assert.strictEqual(report.dryRun, true);
  assert.strictEqual(report.episodes, 1);
  assert.strictEqual(report.facts, 2);
  assert.strictEqual(report.patterns, 2);

  assert.ok(!fs.existsSync(storeDir), 'dry-run must not create the store dir');
  assert.ok(!fs.existsSync(path.join(dir, 'memory.jsonl')));
  assert.ok(!fs.existsSync(path.join(dir, 'memory.db')));
});

test('dry-run against an existing store counts duplicates as skipped', () => {
  const dir = mkdtemp();
  const handoff = path.join(dir, 'HANDOFF.md');
  fs.writeFileSync(handoff, HANDOFF_FIXTURE, 'utf8');
  const storeDir = path.join(dir, 'store');
  const store = openStore({ dir: storeDir, backend: 'jsonl' });
  runImport({ store, handoffPath: handoff, now: NOW });
  store.close();

  const reopened = openStore({ dir: storeDir, backend: 'jsonl' });
  const report = runImport({ store: reopened, handoffPath: handoff, now: NOW, dryRun: true });
  assert.strictEqual(report.episodes, 0);
  assert.strictEqual(report.facts, 0);
  assert.strictEqual(report.patterns, 0);
  assert.strictEqual(report.skipped, 5);
  reopened.close();
});

test('parseMemoryFile reads name/description and ignores nested metadata', () => {
  const parsed = parseMemoryFile([
    '---',
    'name: my-memory',
    'description: "A description: with a colon"',
    'metadata:',
    '  node_type: memory',
    '---',
    'Body text.',
    '',
  ].join('\n'));
  assert.strictEqual(parsed.name, 'my-memory');
  assert.strictEqual(parsed.description, 'A description: with a colon');
  assert.strictEqual(parsed.body, 'Body text.');
  assert.strictEqual(parseMemoryFile('no frontmatter here'), null);
});

test('missing or legacy HANDOFF.md reports an error instead of throwing', () => {
  const dir = mkdtemp();
  const legacy = path.join(dir, 'HANDOFF.md');
  fs.writeFileSync(legacy, '# Old style\n\nNo frontmatter at all.\n', 'utf8');
  const store = openStore({ dir: path.join(dir, 'store'), backend: 'jsonl' });
  const report = runImport({ store, handoffPath: legacy, now: NOW });
  assert.strictEqual(report.episodes, 0);
  assert.strictEqual(report.errors.length, 1);
  assert.ok(/frontmatter/.test(report.errors[0]));
  store.close();
});

test('CLI: --dry-run prints a plan and creates no store files', () => {
  const { spawnSync } = require('child_process');
  const dir = mkdtemp();
  const handoff = path.join(dir, 'HANDOFF.md');
  fs.writeFileSync(handoff, HANDOFF_FIXTURE, 'utf8');
  const storeDir = path.join(dir, 'cli-store');

  const res = spawnSync(
    process.execPath,
    [
      path.join(__dirname, '..', '..', 'memory', 'migrate.js'),
      '--dry-run',
      '--handoff', handoff,
      '--claude-projects', path.join(dir, 'no-such-dir'),
      '--dir', storeDir,
      '--backend', 'jsonl',
    ],
    { encoding: 'utf8', timeout: 10000 }
  );
  assert.strictEqual(res.status, 0, `CLI failed: ${res.stderr}`);
  const report = JSON.parse(res.stdout);
  assert.strictEqual(report.dryRun, true);
  assert.strictEqual(report.episodes, 1);
  assert.strictEqual(report.facts, 2);
  assert.strictEqual(report.patterns, 2);
  assert.ok(!fs.existsSync(storeDir), 'CLI dry-run must not create the store dir');
});

function writeBrainVault(root) {
  fs.mkdirSync(path.join(root, 'projects', 'zeppelin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', 'zeppelin', 'overview.md'), '# Zeppelin\n\nThe zeppelin dashboard renders live telemetry.\n');
  fs.writeFileSync(path.join(root, 'inbox.md'), 'scratch idea, not yet refined\n');
  fs.writeFileSync(path.join(root, 'empty.md'), '');
  fs.writeFileSync(path.join(root, 'notes.txt'), 'not markdown — must be ignored\n');
}

test('brain vault imports as global facts with brain:<relpath> subjects', () => {
  const dir = mkdtemp();
  const brain = path.join(dir, 'brain');
  writeBrainVault(brain);
  const store = openStore({ dir: path.join(dir, 'store'), backend: 'jsonl' });

  const report = runImport({ store, brainDir: brain, now: NOW });
  assert.strictEqual(report.facts, 2, 'two non-empty markdown files');
  assert.strictEqual(report.skipped, 1, 'the empty file is skipped');
  assert.strictEqual(report.errors.length, 0);

  const overview = store.findFacts({ subject: 'brain:projects/zeppelin/overview', project: null });
  assert.strictEqual(overview.length, 1);
  assert.strictEqual(overview[0].project, null, 'global memory');
  assert.ok(overview[0].content.includes('renders live telemetry'), 'whole body is the content');
  assert.ok(store.findFacts({ subject: 'brain:inbox', project: null }).length === 1);
  store.close();
});

test('brain import is idempotent and a missing dir skips cleanly', () => {
  const dir = mkdtemp();
  const brain = path.join(dir, 'brain');
  writeBrainVault(brain);
  const storeDir = path.join(dir, 'store');
  const store = openStore({ dir: storeDir, backend: 'jsonl' });
  runImport({ store, brainDir: brain, now: NOW });
  store.close();

  const reopened = openStore({ dir: storeDir, backend: 'jsonl' });
  const again = runImport({ store: reopened, brainDir: brain, now: NOW });
  assert.strictEqual(again.facts, 0);
  assert.strictEqual(again.skipped, 3, 'all three files now dedupe (empty still skipped)');
  reopened.close();

  const missing = runImport({ store: null, brainDir: path.join(dir, 'no-such-vault'), now: NOW, dryRun: true });
  assert.strictEqual(missing.facts, 0);
  assert.strictEqual(missing.errors.length, 1);
  assert.ok(/not found/.test(missing.errors[0]));
});

test('CLI: --brain defaults to ~/Brain but takes an explicit dir', () => {
  const { spawnSync } = require('child_process');
  const dir = mkdtemp();
  const brain = path.join(dir, 'brain');
  writeBrainVault(brain);
  const storeDir = path.join(dir, 'cli-store');

  const explicit = spawnSync(
    process.execPath,
    [path.join(__dirname, '..', '..', 'memory', 'migrate.js'),
      '--brain', brain, '--dir', storeDir, '--backend', 'jsonl'],
    { encoding: 'utf8', timeout: 10000, env: { ...process.env, HANDOFF_MEMORY_DIR: storeDir } }
  );
  assert.strictEqual(explicit.status, 0, explicit.stderr);
  assert.strictEqual(JSON.parse(explicit.stdout).facts, 2);

  const missing = spawnSync(
    process.execPath,
    [path.join(__dirname, '..', '..', 'memory', 'migrate.js'),
      '--brain', path.join(dir, 'nope'), '--dir', storeDir, '--backend', 'jsonl'],
    { encoding: 'utf8', timeout: 10000, env: { ...process.env, HANDOFF_MEMORY_DIR: storeDir } }
  );
  assert.strictEqual(missing.status, 0, 'missing vault exits cleanly');
  const missingReport = JSON.parse(missing.stdout);
  assert.strictEqual(missingReport.facts, 0);
  assert.ok(/not found/.test(missingReport.errors[0]));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
