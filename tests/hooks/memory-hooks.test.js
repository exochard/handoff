#!/usr/bin/env node
'use strict';

/**
 * Black-box integration tests for the memory layer inside the LIVE hooks:
 * SessionStart recall injection (provenance labels, ceiling behavior, kill
 * switch, first-run and corrupt-store degradation, notes-convention line),
 * PostCompact's plain checkpoint line, SessionStart source=compact
 * re-grounding, and SessionEnd episode capture + notes
 * folding. Every spawn points HANDOFF_MEMORY_DIR at a throwaway store —
 * the real ~/.local/share is never touched.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const {
  createTempGitRepo,
  writeHandoff,
  cleanup,
} = require(path.join(__dirname, '..', 'helpers', 'tmp-repo.js'));

const SESSION_START = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'session-start.js');
const POST_COMPACT = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'post-compact-checkpoint.js');
const SESSION_END = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'session-end-checkpoint.js');
const MEMORY_DIR = path.join(__dirname, '..', '..', 'memory');

let passed = 0;
let failed = 0;
const cleanupDirs = [];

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

function mkdtemp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-mem-hook-'));
  cleanupDirs.push(dir);
  return dir;
}

function seedStore(storeDir, project) {
  const { openStore } = require(path.join(MEMORY_DIR, 'store.js'));
  const capture = require(path.join(MEMORY_DIR, 'capture.js'));
  const store = openStore({ dir: storeDir, backend: 'jsonl' });
  capture.recordFact(store, {
    kind: 'decision', project,
    subject: `${project} zeppelin trap`,
    content: 'never edit legacy.config.js directly — extend overrides.config.js instead',
    now: '2026-09-10T12:00:00Z',
  });
  capture.recordPattern(store, {
    fingerprint: 'tool:test-shape:zeppelin-verify',
    kind: 'worked', project,
    content: 'run ./verify.sh before shipping zeppelin changes',
    success: 4, fail: 0,
    now: '2026-09-10T12:00:00Z',
  });
  capture.recordPattern(store, {
    fingerprint: 'tool:test-shape:zeppelin-avoid',
    kind: 'avoid', project,
    content: 'do not regenerate zeppelin.lock by hand — the generator reorders it',
    success: 0, fail: 3,
    now: '2026-09-10T12:00:00Z',
  });
  store.close();
}

function v2Handoff(project, goal) {
  return [
    '---',
    'schema_version: 1',
    `last_updated: ${new Date().toISOString()}`,
    `project: ${project}`,
    'branch: main',
    `commit_sha: ${'0'.repeat(40)}`,
    'status: in-progress',
    `goal: ${goal}`,
    'next_step: keep going',
    'blockers_count: 0',
    '---',
    '# HANDOFF',
    '',
    '## Goal',
    goal,
    '',
  ].join('\n');
}

function setupRepoWithHandoff(project, goal) {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init zeppelin scaffold', '--quiet'], { cwd: dir, stdio: 'ignore' });
  writeHandoff(dir, v2Handoff(project, goal));
  return dir;
}

function runHook(script, dir, storeDir, env = {}, input = {}) {
  return spawnSync('node', [script], {
    cwd: dir,
    input: JSON.stringify({ cwd: dir, source: 'startup', ...input }),
    encoding: 'utf8',
    timeout: 15000,
    env: {
      ...process.env,
      HANDOFF_DISABLE_POST_COMMIT_HOOK: '1',
      HANDOFF_MAX_INJECT_CHARS: '4000',
      HANDOFF_MEMORY_DIR: storeDir,
      HANDOFF_MEMORY_BACKEND: 'jsonl',
      ...env,
    },
  });
}

function additionalContextOf(result) {
  assert.ok(result.stdout && result.stdout.trim(), 'expected stdout payload');
  return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
}

test('SessionStart injects the memory tier with provenance + notes line', () => {
  const storeDir = mkdtemp();
  const dir = setupRepoWithHandoff('demo-app', 'Ship the zeppelin dashboard');
  seedStore(storeDir, 'demo-app');

  const ctx = additionalContextOf(runHook(SESSION_START, dir, storeDir));
  assert.ok(ctx.includes('## Memory'), 'memory section present');
  assert.ok(ctx.includes('zeppelin trap'), 'project memory recalled');
  assert.ok(ctx.includes('demo-app · 2026-09-10'), 'provenance: project + date');
  assert.ok(/· \d+%/.test(ctx), 'provenance: confidence');
  assert.ok(ctx.includes('[contrast]'), 'failure-contrast pair rides along');
  assert.ok(
    ctx.includes('keep .handoff/notes.md updated as you work — it survives compaction.'),
    'notes convention line present'
  );
  assert.ok(ctx.length <= 4000, `injection stays under the ceiling (${ctx.length} chars)`);
});

test('SessionStart notes tier lines are fenced as data', () => {
  const storeDir = mkdtemp();
  const notesDir = mkdtemp();
  fs.writeFileSync(path.join(notesDir, 'zeppelin-dashboard.md'),
    '---\ndescription: how the zeppelin dashboard ships\n---\n# Zeppelin dashboard\nShip the zeppelin dashboard behind the feature flag first.\n');
  fs.writeFileSync(path.join(notesDir, 'unrelated.md'), '# Unrelated\nnothing about the project here at all\n');
  const dir = setupRepoWithHandoff('demo-app', 'Ship the zeppelin dashboard');
  seedStore(storeDir, 'demo-app');
  const ctx = additionalContextOf(runHook(SESSION_START, dir, storeDir, { HANDOFF_NOTES_DIR: notesDir, HANDOFF_NOTES_CACHE: storeDir }));
  const open = /^<<<notes ([0-9a-f]{12})$/m.exec(ctx);
  assert.ok(open, ctx);
  const lines = ctx.split('\n');
  const start = lines.indexOf(open[0]);
  const end = lines.indexOf(`>>>notes ${open[1]}`);
  assert.ok(end > start + 1, 'the fence closes after the note lines');
  assert.ok(lines.slice(start + 1, end).some((l) => l.includes('zeppelin-dashboard.md:')));
});

test('SessionStart memory section respects the kill switch and first-run', () => {
  const storeDir = mkdtemp();
  const dir = setupRepoWithHandoff('demo-app', 'Ship the zeppelin dashboard');
  seedStore(storeDir, 'demo-app');

  const off = additionalContextOf(runHook(SESSION_START, dir, storeDir, { HANDOFF_MEMORY: 'off' }));
  assert.ok(!off.includes('## Memory'), 'HANDOFF_MEMORY=off suppresses the tier');
  assert.ok(!off.includes('notes.md updated'), 'and the notes line');

  const freshDir = mkdtemp(); // no store file at all
  const fresh = additionalContextOf(runHook(SESSION_START, dir, freshDir));
  assert.ok(!fresh.includes('## Memory'), 'first run skips silently');
  assert.ok(!fresh.includes('notes.md updated'), 'no notes line without a store');
});

test('SessionStart recalls from a read-only sqlite store (444 file in a 555 dir)', () => {
  const { detectBackend } = require(path.join(MEMORY_DIR, 'store.js'));
  if (detectBackend().name !== 'sqlite') return;
  const storeDir = mkdtemp();
  const { openStore } = require(path.join(MEMORY_DIR, 'store.js'));
  const capture = require(path.join(MEMORY_DIR, 'capture.js'));
  const store = openStore({ dir: storeDir, backend: 'sqlite' });
  capture.recordFact(store, {
    kind: 'decision', project: 'demo-app', subject: 'demo-app zeppelin trap',
    content: 'never edit legacy.config.js directly', now: '2026-09-10T12:00:00Z',
  });
  store.close();
  const dir = setupRepoWithHandoff('demo-app', 'Ship the zeppelin dashboard');
  fs.chmodSync(path.join(storeDir, 'memory.db'), 0o444);
  fs.chmodSync(storeDir, 0o555);
  try {
    const ctx = additionalContextOf(runHook(SESSION_START, dir, storeDir, { HANDOFF_MEMORY_BACKEND: 'sqlite' }));
    assert.ok(ctx.includes('## Memory') && ctx.includes('zeppelin trap'), 'the memory tier survives a read-only store');
  } finally {
    fs.chmodSync(storeDir, 0o755);
    fs.chmodSync(path.join(storeDir, 'memory.db'), 0o644);
  }
  assert.deepStrictEqual(fs.readdirSync(storeDir).sort(), ['memory.db'], 'the read path wrote nothing');
});

test('SessionStart survives a corrupt store (silent by default, note in verbose only)', () => {
  const storeDir = mkdtemp();
  fs.writeFileSync(path.join(storeDir, 'memory.jsonl'), '{not json\n');
  fs.writeFileSync(path.join(storeDir, 'memory-index.json'), 'garbage');
  const dir = setupRepoWithHandoff('demo-app', 'Ship the zeppelin dashboard');

  const quiet = additionalContextOf(runHook(SESSION_START, dir, storeDir));
  assert.ok(!quiet.includes('## Memory'), 'corrupt store degrades to no memory section');
  assert.ok(!quiet.includes('memory recall skipped'), 'no note without verbose');

  const loud = additionalContextOf(runHook(SESSION_START, dir, storeDir, { HANDOFF_MEMORY_VERBOSE: '1' }));
  assert.ok(loud.includes('memory recall skipped'), 'verbose mode names what was withheld and why');
});

test('SessionStart ignores a project notesDir outside the project (never walks "/")', () => {
  const storeDir = mkdtemp();
  const xdg = mkdtemp();
  const dir = setupRepoWithHandoff('demo-app', 'Ship the zeppelin dashboard');
  fs.mkdirSync(path.join(dir, '.handoff'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.handoff', 'config.json'), JSON.stringify({ notesDir: '/' }));
  seedStore(storeDir, 'demo-app');
  const started = Date.now();
  const result = runHook(SESSION_START, dir, storeDir, {
    XDG_CONFIG_HOME: xdg, HANDOFF_NOTES_DIR: '', HANDOFF_NOTES_CACHE: storeDir,
  });
  const elapsed = Date.now() - started;
  assert.strictEqual(result.status, 0);
  assert.ok(elapsed < 5000, `session start took ${elapsed} ms`);
  assert.match(result.stderr, /outside the project/);
  assert.ok(!additionalContextOf(result).includes('[notes]'));
});

test('PostCompact writes the checkpoint and prints only its advisory line, even with memory active', () => {
  // Claude Code does not accept additionalContext for PostCompact (it only
  // displays it), so re-grounding belongs to SessionStart source=compact.
  const storeDir = mkdtemp();
  const dir = setupRepoWithHandoff('demo-app', 'Ship the zeppelin dashboard');
  seedStore(storeDir, 'demo-app');

  const result = runHook(POST_COMPACT, dir, storeDir, {});
  assert.strictEqual(result.status, 0);
  const out = result.stdout.trim();
  assert.ok(out.startsWith('[handoff]'), out);
  assert.ok(!out.includes('{') && !out.includes('hookSpecificOutput'), 'no JSON payload');
  assert.ok(fs.existsSync(path.join(dir, '.handoff', 'checkpoint.json')), 'checkpoint written');
});

test('SessionStart source=compact re-grounds from the checkpoint and the memory tier together', () => {
  const storeDir = mkdtemp();
  const dir = setupRepoWithHandoff('demo-app', 'Ship the zeppelin dashboard');
  seedStore(storeDir, 'demo-app');
  assert.strictEqual(runHook(POST_COMPACT, dir, storeDir, {}).status, 0);

  const ctx = additionalContextOf(runHook(SESSION_START, dir, storeDir, {}, { source: 'compact' }));
  assert.ok(ctx.includes('just compacted'), 'compaction note');
  assert.ok(ctx.includes('post-compact'), 'the checkpoint PostCompact just wrote');
  assert.ok(ctx.includes('## Memory') && ctx.includes('zeppelin trap'), 'memory recall rides along');
  assert.ok(ctx.length <= 4000, `under the ceiling (${ctx.length})`);
});

test('SessionEnd captures an episode (goal from HANDOFF, git-delta outcome) and folds notes.md', () => {
  const storeDir = mkdtemp();
  const dir = setupRepoWithHandoff('demo-app', 'Ship the zeppelin dashboard');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'new work\n');
  execFileSync('git', ['add', 'b.txt'], { cwd: dir, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, '.handoff'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.handoff', 'notes.md'), '[2026-09-11T10:00:00Z] zeppelin valve note\n');

  const result = runHook(SESSION_END, dir, storeDir, {});
  assert.strictEqual(result.status, 0);
  assert.ok(result.stdout.includes('Memory episode ep-1 recorded'), 'stdout names the episode');
  assert.ok(result.stdout.includes('1 note(s) folded'), 'and the fold');

  const { openStore } = require(path.join(MEMORY_DIR, 'store.js'));
  const store = openStore({ dir: storeDir, backend: 'jsonl' });
  const episodes = store.findEpisodes({ project: 'demo-app', goal: 'Ship the zeppelin dashboard' });
  assert.strictEqual(episodes.length, 1);
  assert.strictEqual(episodes[0].source, 'session-end');
  assert.strictEqual(episodes[0].branch, 'main');
  assert.ok(/b\.txt/.test(episodes[0].outcome), 'outcome carries the mechanical git delta');
  assert.ok(episodes[0].notes.includes('zeppelin valve note'), 'notes.md folded into the episode');
  store.close();
  assert.strictEqual(fs.readFileSync(path.join(dir, '.handoff', 'notes.md'), 'utf8'), '', 'fold truncates the file');
});

test('SessionEnd without HANDOFF.md still captures with a mechanical goal label', () => {
  const storeDir = mkdtemp();
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init', '--quiet'], { cwd: dir, stdio: 'ignore' });

  const result = runHook(SESSION_END, dir, storeDir, {});
  assert.strictEqual(result.status, 0);

  const { openStore } = require(path.join(MEMORY_DIR, 'store.js'));
  const store = openStore({ dir: storeDir, backend: 'jsonl' });
  const episodes = store.findEpisodes({ project: path.basename(dir), goal: 'Session on main' });
  assert.strictEqual(episodes.length, 1, 'fallback goal used when no digest exists');
  store.close();
});

for (const dir of cleanupDirs) cleanup(dir);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
