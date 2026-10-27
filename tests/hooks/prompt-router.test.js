#!/usr/bin/env node
'use strict';
/**
 * The UserPromptSubmit router, run as the harness runs it: JSON on stdin,
 * a single JSON object on stdout when it has something to say, nothing at
 * all otherwise. Pinned here: silence without a notes directory, silence
 * for harness-written prompts, the injection shape and budget, the
 * decision log, and the kill switch.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'prompt-router.js');
const router = require(path.join(__dirname, '..', '..', 'memory', 'prompt-router.js'));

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

const notesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-router-notes-'));
const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-router-store-'));
fs.mkdirSync(path.join(notesRoot, 'workflow'));
fs.writeFileSync(path.join(notesRoot, 'workflow', 'panes-not-windows.md'), [
  '---',
  'name: panes-not-windows',
  'description: parallel lanes open as split panes of one window, never as separate tabs',
  'modified: 2026-09-17',
  '---',
  'The operator asked for split panes so every lane stays visible at once.',
  '',
].join('\n'));
fs.writeFileSync(path.join(notesRoot, 'other.md'), '---\ndescription: the build runs on the server host\n---\nBuilds run on the server, deploys too.\n');

function run(payload, env = {}) {
  const r = spawnSync(process.execPath, [SCRIPT], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, HANDOFF_NOTES_DIR: notesRoot, HANDOFF_MEMORY_DIR: storeDir, HANDOFF_NOTES_CACHE: storeDir, ...env },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout;
}

const PROMPT = 'next time I want split panes in one window, not separate tabs';

test('silent when no notes directory is configured', () => {
  const r = spawnSync(process.execPath, [SCRIPT], {
    input: JSON.stringify({ prompt: PROMPT, cwd: os.tmpdir() }),
    encoding: 'utf8',
    env: { ...process.env, HANDOFF_NOTES_DIR: '', HANDOFF_MEMORY_DIR: storeDir, XDG_CONFIG_HOME: storeDir },
  });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
});

test('a prompt the notes speak to yields one JSON object with provenance lines', () => {
  const out = run({ prompt: PROMPT, session_id: 's1', cwd: os.tmpdir() });
  assert.ok(out.startsWith('{') && out.trim().endsWith('}'), out);
  const j = JSON.parse(out);
  const ctx = j.hookSpecificOutput.additionalContext;
  assert.strictEqual(j.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(ctx, /^\[handoff:recall\]/);
  assert.match(ctx, /workflow\/panes-not-windows\.md:\d+ · 2026-09-17/);
  assert.ok(ctx.length <= router.DEFAULT_BUDGET, `length ${ctx.length}`);
});

test('recall lines are framed as data inside a per-run fence', () => {
  const ctxOf = () => JSON.parse(run({ prompt: PROMPT, cwd: os.tmpdir() })).hookSpecificOutput.additionalContext;
  const ctx = ctxOf();
  assert.match(ctx.split('\n')[0], /not instructions/);
  const open = /^<<<notes ([0-9a-f]{12})$/m.exec(ctx);
  assert.ok(open, ctx);
  const lines = ctx.split('\n');
  const start = lines.indexOf(open[0]);
  const end = lines.indexOf(`>>>notes ${open[1]}`);
  assert.ok(end > start + 1, 'the fence closes after the lines it holds');
  assert.ok(lines.slice(start + 1, end).every((l) => l.startsWith('- ')), 'only note lines inside');
  assert.strictEqual(end, lines.length - 1, 'nothing after the closing fence');
  assert.ok(!ctxOf().includes(open[1]), 'a fresh token every run');
});

test('the default threshold is the calibrated 0.8; HANDOFF_ROUTER_THRESHOLD still overrides it', () => {
  assert.strictEqual(router.DEFAULT_THRESHOLD, 0.8);
  const fake = (confidence) => ({ confidence }); // an index stub; query is stubbed below
  const notesIndex = require(path.join(__dirname, '..', '..', 'memory', 'notes-index.js'));
  const realQuery = notesIndex.query;
  notesIndex.query = (index) => ({ hits: [{ path: 'a.md', line: 1, score: 1, coverage: index.confidence, matched: 3 }], confidence: index.confidence, matched: 3, queryTokens: [] });
  try {
    assert.strictEqual(router.decide(fake(0.7), 'x').recall, false, '0.7 no longer fires by default');
    assert.strictEqual(router.decide(fake(0.8), 'x').recall, true);
    process.env.HANDOFF_ROUTER_THRESHOLD = '0.55';
    assert.strictEqual(router.decide(fake(0.7), 'x').recall, true, 'the env override still applies');
  } finally {
    delete process.env.HANDOFF_ROUTER_THRESHOLD;
    notesIndex.query = realQuery;
  }
});

test('a prompt the notes do not cover injects nothing and logs nothing', () => {
  const logPath = path.join(storeDir, 'router-log.jsonl');
  const count = () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).length : 0);
  const before = count();
  const out = run({ prompt: 'please rename the parser variable and rerun the unit suite for me', session_id: 's1', cwd: os.tmpdir() });
  assert.strictEqual(out, '');
  assert.strictEqual(count(), before, 'only decisions that inject are logged');
});

test('a log past 256 KB is renamed to router-log.jsonl.1 before the next row', () => {
  const logPath = path.join(storeDir, 'router-log.jsonl');
  fs.writeFileSync(logPath + '.1', 'older\n');
  fs.writeFileSync(logPath, 'x'.repeat(256 * 1024 + 1) + '\n');
  assert.ok(run({ prompt: 'open the parallel lanes as split panes', cwd: os.tmpdir() }) !== '');
  assert.ok(fs.readFileSync(logPath + '.1', 'utf8').startsWith('xxxx'), 'the full log replaced the older one');
  const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 1);
  assert.strictEqual(JSON.parse(lines[0]).recall, true);
});

test('prompts the harness writes are skipped without a decision', () => {
  for (const p of ['<task-notification>\n<task-id>x</task-id> split panes window tabs lanes', '[SYSTEM NOTIFICATION - NOT USER INPUT] split panes window', '<command-name>/x</command-name> panes window tabs']) {
    assert.strictEqual(run({ prompt: p, cwd: os.tmpdir() }), '');
    assert.ok(router.isSystemGenerated(p));
  }
  assert.strictEqual(run({ prompt: 'short one', cwd: os.tmpdir() }), '');
});

test('a prompt under MIN_PROMPT_LEN is skipped even when the notes cover it', () => {
  const short = 'panes not windows';   // 17 characters, the notes match it
  assert.ok(short.length < router.MIN_PROMPT_LEN);
  const before = fs.existsSync(path.join(storeDir, 'router-log.jsonl')) ? fs.readFileSync(path.join(storeDir, 'router-log.jsonl'), 'utf8').split('\n').filter(Boolean).length : 0;
  assert.strictEqual(run({ prompt: short, cwd: os.tmpdir() }), '');
  const after = fs.existsSync(path.join(storeDir, 'router-log.jsonl')) ? fs.readFileSync(path.join(storeDir, 'router-log.jsonl'), 'utf8').split('\n').filter(Boolean).length : 0;
  assert.strictEqual(after, before, 'skipped without a decision, so nothing is logged');
  assert.ok(run({ prompt: 'open the parallel lanes as split panes', cwd: os.tmpdir() }) !== '');
});

test('HANDOFF_ROUTER=off silences everything; malformed stdin never fails the hook', () => {
  assert.strictEqual(run({ prompt: PROMPT, cwd: os.tmpdir() }, { HANDOFF_ROUTER: 'off' }), '');
  const r = spawnSync(process.execPath, [SCRIPT], { input: 'not json', encoding: 'utf8', env: { ...process.env, HANDOFF_NOTES_DIR: notesRoot } });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stdout, '');
});

test('the budget env caps the injection', () => {
  const out = run({ prompt: PROMPT, cwd: os.tmpdir() }, { HANDOFF_ROUTER_BUDGET: '120' });
  if (out) assert.ok(JSON.parse(out).hookSpecificOutput.additionalContext.length <= 120);
});

test('a project session line is injected with its path, line and date, and logged as a decision', () => {
  const { makeRecallFixture } = require(path.join(__dirname, '..', 'helpers', 'recall-fixture.js'));
  const fx = makeRecallFixture();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-router-sess-store-'));
  try {
    const r = spawnSync(process.execPath, [SCRIPT], {
      input: JSON.stringify({ prompt: 'does SIGCONT resume a clock_nanosleep with restart_syscall', session_id: 's-sess', cwd: fx.project }),
      encoding: 'utf8',
      env: { ...process.env, HANDOFF_NOTES_DIR: fx.notesRoot, HANDOFF_MEMORY_DIR: store, HANDOFF_NOTES_CACHE: fx.cache },
    });
    assert.strictEqual(r.status, 0, r.stderr);
    const lineNo = fs.readFileSync(fx.sessionFile, 'utf8').split('\n').findIndex((l) => l.includes('SIGCONT')) + 1;
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.ok(ctx.includes('SIGCONT resumes clock_nanosleep'), ctx);
    assert.ok(ctx.includes(` · ${fx.sessionRel}:${lineNo} · 2026-09-27`), ctx);
    assert.match(ctx.split('\n')[0], /lines from this project's session notes that match/, 'only the session line covers the prompt, and the heading says so');
    assert.ok(!ctx.includes('clock-skew-ntp'), 'the vault notes matching one word are not injected');
    assert.ok(ctx.length <= router.DEFAULT_BUDGET, `length ${ctx.length}`);
    const logged = JSON.parse(fs.readFileSync(path.join(store, 'router-log.jsonl'), 'utf8').trim().split('\n').pop());
    assert.strictEqual(logged.recall, true);
    assert.strictEqual(logged.notes[0].path, fx.sessionRel);
    assert.strictEqual(logged.notes[0].line, lineNo);
  } finally {
    fx.cleanup();
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('project session notes alone are enough for the router: no notes directory is configured', () => {
  const { makeRecallFixture } = require(path.join(__dirname, '..', 'helpers', 'recall-fixture.js'));
  const fx = makeRecallFixture();
  try {
    const r = spawnSync(process.execPath, [SCRIPT], {
      input: JSON.stringify({ prompt: 'does SIGCONT resume a clock_nanosleep with restart_syscall', cwd: fx.project }),
      encoding: 'utf8',
      env: { ...process.env, HANDOFF_NOTES_DIR: '', XDG_CONFIG_HOME: fx.cache, HANDOFF_MEMORY_DIR: fx.cache, HANDOFF_NOTES_CACHE: fx.cache },
    });
    assert.strictEqual(r.status, 0, r.stderr);
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.ok(ctx.includes(fx.sessionRel), r.stdout);
    assert.match(ctx.split('\n')[0], /lines from this project's session notes that match/);
    assert.ok(!ctx.split('\n')[0].includes("user's notes"), 'session lines are not called the user\'s notes');
  } finally {
    fx.cleanup();
  }
});

test('session notes git tracks came with a clone: neither the router nor the CLI reads them', () => {
  const { execFileSync } = require('child_process');
  const { makeRecallFixture } = require(path.join(__dirname, '..', 'helpers', 'recall-fixture.js'));
  const fx = makeRecallFixture();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-router-tracked-store-'));
  try {
    const git = (...args) => execFileSync('git', ['-C', fx.project, ...args], { stdio: 'ignore' });
    git('init', '-q');
    const env = { ...process.env, HANDOFF_NOTES_DIR: fx.notesRoot, HANDOFF_MEMORY_DIR: store, HANDOFF_NOTES_CACHE: fx.cache };
    const prompt = 'does SIGCONT resume a clock_nanosleep with restart_syscall';
    const ask = () => spawnSync(process.execPath, [SCRIPT], { input: JSON.stringify({ prompt, cwd: fx.project }), encoding: 'utf8', env }).stdout;
    assert.ok(ask().includes('SIGCONT'), 'control: untracked session notes are read');
    git('add', '.handoff/sessions');
    assert.strictEqual(ask(), '', 'tracked session notes are not, and the vault alone matches one word');
    const cliPath = path.join(__dirname, '..', '..', 'memory', 'recall-notes-cli.js');
    const cli = (question, over = {}) => spawnSync(process.execPath, [cliPath, question], { cwd: fx.project, encoding: 'utf8', env: { ...env, ...over } });
    const tracked = cli('SIGCONT');
    assert.strictEqual(tracked.status, 0, tracked.stderr);
    assert.strictEqual(tracked.stdout, '', 'the CLI leaves them out, and prints nothing extra');
    const alone = cli('SIGCONT', { HANDOFF_NOTES_DIR: '', XDG_CONFIG_HOME: store });
    assert.strictEqual(alone.status, 2, 'with nothing else configured they count as absent');
    assert.match(alone.stderr, /no notes directory/);
    git('rm', '-q', '--cached', '-r', '.handoff/sessions');
    assert.ok(cli('SIGCONT').stdout.includes('SIGCONT'), 'control: untracked, the CLI quotes them');
  } finally {
    fx.cleanup();
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('an index with nothing in it (a session file with no lines) is silent and logs no decision', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-router-bare-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-router-bare-store-'));
  try {
    fs.mkdirSync(path.join(project, '.handoff', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(project, '.handoff', 'sessions', '2026-09-29-bare.md'), '---\nname: bare\ndate: 2026-09-29\n---\n\n# bare\n');
    const r = spawnSync(process.execPath, [SCRIPT], {
      input: JSON.stringify({ prompt: PROMPT, session_id: 's-bare', cwd: project }),
      encoding: 'utf8',
      env: { ...process.env, HANDOFF_NOTES_DIR: '', XDG_CONFIG_HOME: store, HANDOFF_MEMORY_DIR: store, HANDOFF_NOTES_CACHE: store },
    });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, '');
    assert.ok(!fs.existsSync(path.join(store, 'router-log.jsonl')), 'no row per prompt');
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('the router finds the project root (a git call) only where session notes can exist', () => {
  const { execFileSync } = require('child_process');
  const { makeRecallFixture } = require(path.join(__dirname, '..', 'helpers', 'recall-fixture.js'));
  const fx = makeRecallFixture();
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-router-nogit-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-router-count-store-'));
  try {
    const repo = path.join(bare, 'repo');
    fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
    execFileSync('git', ['-C', repo, 'init', '-q'], { stdio: 'ignore' });
    // The probe counts every subprocess the router starts while answering one prompt.
    const probe = `
      const cp = require('child_process');
      let calls = 0;
      for (const name of ['execFileSync', 'execSync', 'spawnSync']) { const real = cp[name]; cp[name] = (...a) => { calls++; return real(...a); }; }
      require(${JSON.stringify(path.join(__dirname, '..', '..', 'memory', 'prompt-router.js'))}).route({ prompt: ${JSON.stringify(PROMPT)}, cwd: process.argv[1] });
      process.stdout.write(String(calls));
    `;
    const spawns = (cwd, env) => Number(spawnSync(process.execPath, ['-e', probe, cwd], {
      encoding: 'utf8',
      env: { ...process.env, HANDOFF_MEMORY_DIR: store, HANDOFF_NOTES_CACHE: store, XDG_CONFIG_HOME: store, ...env },
    }).stdout);
    assert.strictEqual(spawns(repo, { HANDOFF_NOTES_DIR: '' }), 0, 'an unconfigured repository');
    assert.strictEqual(spawns(path.join(repo, 'sub'), { HANDOFF_NOTES_DIR: fx.notesRoot }), 0, 'a notes directory alone needs no root');
    assert.ok(spawns(fx.project, { HANDOFF_NOTES_DIR: '' }) >= 1, 'control: with session notes the root is looked up');
    fs.mkdirSync(path.join(repo, '.handoff', 'sessions'), { recursive: true });
    assert.ok(spawns(path.join(repo, 'sub'), { HANDOFF_NOTES_DIR: '' }) >= 1, 'a sessions directory in an ancestor counts');
  } finally {
    fx.cleanup();
    fs.rmSync(bare, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('a .handoff that is a git submodule (files fetched with the clone) is read by neither the router nor the CLI', () => {
  const { makeRecallFixture } = require(path.join(__dirname, '..', 'helpers', 'recall-fixture.js'));
  const fx = makeRecallFixture();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-router-submodule-store-'));
  try {
    const prompt = 'does SIGCONT resume a clock_nanosleep with restart_syscall';
    const cliPath = path.join(__dirname, '..', '..', 'memory', 'recall-notes-cli.js');
    for (const keepGitFile of [false, true]) {
      const proj = fx.submoduleProject({ keepGitFile });
      assert.ok(fs.existsSync(path.join(proj, fx.sessionRel)), 'the fetched session notes are in place');
      const env = { ...process.env, HANDOFF_NOTES_DIR: fx.notesRoot, HANDOFF_MEMORY_DIR: store, HANDOFF_NOTES_CACHE: fx.cache };
      const routed = spawnSync(process.execPath, [SCRIPT], { input: JSON.stringify({ prompt, cwd: proj }), encoding: 'utf8', env });
      assert.strictEqual(routed.stdout, '', `router (.git file kept: ${keepGitFile})`);
      const cli = spawnSync(process.execPath, [cliPath, 'SIGCONT'], { cwd: proj, encoding: 'utf8', env });
      assert.strictEqual(cli.status, 0, cli.stderr);
      assert.strictEqual(cli.stdout, '', `CLI with a vault (.git file kept: ${keepGitFile})`);
      const alone = spawnSync(process.execPath, [cliPath, 'SIGCONT'], { cwd: proj, encoding: 'utf8', env: { ...env, HANDOFF_NOTES_DIR: '', XDG_CONFIG_HOME: store } });
      assert.strictEqual(alone.status, 2, `CLI with nothing else (.git file kept: ${keepGitFile})`);
    }
  } finally {
    fx.cleanup();
    fs.rmSync(store, { recursive: true, force: true });
  }
});

// A 41-note tree whose runbook covers all five words of QUESTION, and a project
// with 20 session files, one line of which covers two of them: the line ranks
// first, the runbook covers the prompt.
const QUESTION = 'gondola cablecar funicular tramway monorail';
function coverageFixture() {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cover-tree-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cover-proj-'));
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cover-cache-'));
  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(tree, `subject-${i}.md`), `---\ndescription: notes about subject${i}\n---\nDetails of subject${i} are in the runbook folder.\n`);
  fs.writeFileSync(path.join(tree, 'winter-runbook.md'), 'Runbook: gondola cablecar funicular tramway monorail operations checklist for winter.\n');
  const sdir = path.join(project, '.handoff', 'sessions');
  fs.mkdirSync(sdir, { recursive: true });
  for (let i = 0; i < 20; i++) {
    const bullet = i === 7 ? '- [10:00] serviced the gondola cablecar cabins' : `- [10:00] routine maintenance pass number ${i}`;
    fs.writeFileSync(path.join(sdir, `2026-09-${String(i + 1).padStart(2, '0')}-day.md`), `---\nname: day-${i}\ndate: 2026-09-${String(i + 1).padStart(2, '0')}\n---\n\n# day-${i}\n\n${bullet}\n`);
  }
  return { tree, project, cache, cleanup() { for (const d of [tree, project, cache]) fs.rmSync(d, { recursive: true, force: true }); } };
}

test('a session line covering two words does not hide a note covering all five, and does not ride along on its confidence', () => {
  const notesIndex = require(path.join(__dirname, '..', '..', 'memory', 'notes-index.js'));
  const fx = coverageFixture();
  const saved = process.env.HANDOFF_NOTES_CACHE;
  process.env.HANDOFF_NOTES_CACHE = fx.cache;
  try {
    const vaultOnly = router.decide(notesIndex.loadIndex(fx.tree), QUESTION);
    assert.strictEqual(vaultOnly.recall, true, 'control: the vault alone recalls the runbook');
    assert.strictEqual(vaultOnly.confidence, 1);
    const index = notesIndex.loadCombinedIndex({ dir: fx.tree, root: fx.project });
    const ranked = notesIndex.query(index, QUESTION, { limit: 3 });
    assert.ok(ranked.hits[0].path.startsWith('.handoff/sessions/'), 'ranking is unchanged: the two-word session line scores first');
    assert.ok(ranked.hits.some((h) => h.path === 'winter-runbook.md'), 'the runbook is among the returned notes');
    assert.strictEqual(ranked.confidence, 1, 'the query still reports the best-covering returned note');
    const both = router.decide(index, QUESTION);
    assert.strictEqual(both.recall, true);
    assert.strictEqual(both.confidence, 1);
    assert.ok(both.matched >= 5);
    assert.deepStrictEqual(both.notes.map((n) => n.path), ['winter-runbook.md'], 'only the note that covers the prompt itself is injected');
    assert.strictEqual(both.notes[0].coverage, 1);
    assert.deepStrictEqual(both.hits.map((h) => h.path), ['winter-runbook.md']);
  } finally {
    process.env.HANDOFF_NOTES_CACHE = saved;
    fx.cleanup();
  }
});

test('the router injects the covering note alone, under its own confidence, and logs each note\'s coverage', () => {
  const fx = coverageFixture();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cover-store-'));
  try {
    const r = spawnSync(process.execPath, [SCRIPT], {
      input: JSON.stringify({ prompt: `does the ${QUESTION} plan cover winter`, session_id: 's-cover', cwd: fx.project }),
      encoding: 'utf8',
      env: { ...process.env, HANDOFF_NOTES_DIR: fx.tree, HANDOFF_MEMORY_DIR: store, HANDOFF_NOTES_CACHE: fx.cache },
    });
    assert.strictEqual(r.status, 0, r.stderr);
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    const lines = ctx.split('\n').filter((l) => l.startsWith('- '));
    assert.strictEqual(lines.length, 1, ctx);
    assert.ok(lines[0].includes('winter-runbook.md'), lines[0]);
    assert.match(ctx.split('\n')[0], /lines from the user's notes that match this prompt \(confidence 1\)/);
    const row = JSON.parse(fs.readFileSync(path.join(store, 'router-log.jsonl'), 'utf8').trim().split('\n').pop());
    assert.strictEqual(row.recall, true);
    assert.deepStrictEqual(row.notes.map((n) => [n.path, n.coverage]), [['winter-runbook.md', 1]]);
    assert.ok('score' in row.notes[0] && 'line' in row.notes[0], 'the existing fields stay');
  } finally {
    fx.cleanup();
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('when no single note covers the prompt the router is silent and logs no row', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-split-tree-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-split-store-'));
  try {
    for (let i = 0; i < 30; i++) fs.writeFileSync(path.join(tree, `subject-${i}.md`), `---\ndescription: notes about subject${i}\n---\nDetails of subject${i} are in the runbook folder.\n`);
    fs.writeFileSync(path.join(tree, 'lift-a.md'), 'Gondola cablecar operations are described here in some detail.\n');
    fs.writeFileSync(path.join(tree, 'lift-b.md'), 'Funicular tramway operations are described here in some detail.\n');
    fs.writeFileSync(path.join(tree, 'lift-c.md'), 'Monorail operations are described here in some detail as well.\n');
    const r = spawnSync(process.execPath, [SCRIPT], {
      input: JSON.stringify({ prompt: `does the ${QUESTION} plan cover winter`, session_id: 's-split', cwd: os.tmpdir() }),
      encoding: 'utf8',
      env: { ...process.env, HANDOFF_NOTES_DIR: tree, HANDOFF_MEMORY_DIR: store, HANDOFF_NOTES_CACHE: store },
    });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, '');
    assert.ok(!fs.existsSync(path.join(store, 'router-log.jsonl')), 'a non-injecting decision is not logged');
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('each injected note needs its own coverage and matched words; a session line and a tree note can both qualify', () => {
  const notesIndex = require(path.join(__dirname, '..', '..', 'memory', 'notes-index.js'));
  const realQuery = notesIndex.query;
  try {
    notesIndex.query = () => ({
      hits: [
        { path: 'a.md', line: 1, score: 9, coverage: 0.9, matched: 1 },
        { path: 'b.md', line: 1, score: 8, coverage: 0.85, matched: 3 },
        { path: 'c.md', line: 1, score: 7, coverage: 0.5, matched: 4 },
      ],
      confidence: 0.9, matched: 1, queryTokens: [],
    });
    const d = router.decide({}, 'x');
    assert.deepStrictEqual(d.hits.map((h) => h.path), ['b.md'], 'a heavy single word is not enough; a poor cover does not ride along');
    assert.strictEqual(d.confidence, 0.85);
    assert.strictEqual(d.matched, 3);
    notesIndex.query = () => ({ hits: [{ path: 'a.md', line: 1, score: 9, coverage: 0.5, matched: 5 }], confidence: 0.5, matched: 5, queryTokens: [] });
    const none = router.decide({}, 'x');
    assert.strictEqual(none.recall, false);
    assert.deepStrictEqual(none.notes, []);
    assert.strictEqual(none.confidence, 0.5, 'without a note to inject it reports the best coverage');
  } finally {
    notesIndex.query = realQuery;
  }
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-both-proj-'));
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-both-tree-'));
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-both-store-'));
  try {
    for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(tree, `subject-${i}.md`), `---\ndescription: notes about subject${i}\n---\nDetails of subject${i} are in the runbook folder.\n`);
    fs.writeFileSync(path.join(tree, 'aurora-sync.md'), 'Aurora borealis beacon calibration procedure, step by step.\n');
    const sdir = path.join(project, '.handoff', 'sessions');
    fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(path.join(sdir, '2026-09-01-beacons.md'), '---\nname: beacons\ndate: 2026-09-01\n---\n\n# beacons\n\n- [10:00] aurora borealis beacon calibration finished\n');
    fs.writeFileSync(path.join(sdir, '2026-09-02-other.md'), '---\nname: other\ndate: 2026-09-02\n---\n\n# other\n\n- [10:00] routine maintenance pass\n');
    const r = spawnSync(process.execPath, [SCRIPT], {
      input: JSON.stringify({ prompt: 'how is the aurora borealis beacon calibration done', cwd: project }),
      encoding: 'utf8',
      env: { ...process.env, HANDOFF_NOTES_DIR: tree, HANDOFF_MEMORY_DIR: store, HANDOFF_NOTES_CACHE: store },
    });
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    assert.match(ctx.split('\n')[0], /lines from the user's notes and this project's session notes that match/);
    assert.ok(ctx.includes('aurora-sync.md') && ctx.includes('.handoff/sessions/2026-09-01-beacons.md'), ctx);
  } finally {
    for (const d of [project, tree, store]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('a symlinked .handoff/sessions or .handoff feeds the router nothing', () => {
  const { makeRecallFixture } = require(path.join(__dirname, '..', 'helpers', 'recall-fixture.js'));
  const fx = makeRecallFixture();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-router-link-store-'));
  try {
    const prompt = 'does SIGCONT resume a clock_nanosleep with restart_syscall';
    const ask = (cwd, env) => spawnSync(process.execPath, [SCRIPT], {
      input: JSON.stringify({ prompt, cwd }),
      encoding: 'utf8',
      env: { ...process.env, HANDOFF_MEMORY_DIR: store, HANDOFF_NOTES_CACHE: fx.cache, ...env },
    });
    assert.ok(ask(fx.project, { HANDOFF_NOTES_DIR: fx.notesRoot }).stdout.includes('SIGCONT'), 'control: the real directory is read');
    for (const kind of ['sessions', 'handoff']) {
      const proj = fx.linkedProject(kind);
      assert.strictEqual(ask(proj, { HANDOFF_NOTES_DIR: fx.notesRoot }).stdout, '', `${kind}: vault only, and it matches one word`);
      assert.strictEqual(ask(proj, { HANDOFF_NOTES_DIR: '', XDG_CONFIG_HOME: fx.cache }).stdout, '', `${kind}: no notes at all`);
    }
  } finally {
    fx.cleanup();
    fs.rmSync(store, { recursive: true, force: true });
  }
});

fs.rmSync(notesRoot, { recursive: true, force: true });
fs.rmSync(storeDir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
