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
  notesIndex.query = (index) => ({ hits: [{ path: 'a.md', line: 1, score: 1 }], confidence: index.confidence, matched: 3, queryTokens: [] });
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

test('a prompt the notes do not cover injects nothing and still logs the decision', () => {
  const before = fs.existsSync(path.join(storeDir, 'router-log.jsonl')) ? fs.readFileSync(path.join(storeDir, 'router-log.jsonl'), 'utf8').split('\n').filter(Boolean).length : 0;
  const out = run({ prompt: 'please rename the parser variable and rerun the unit suite for me', session_id: 's1', cwd: os.tmpdir() });
  assert.strictEqual(out, '');
  const lines = fs.readFileSync(path.join(storeDir, 'router-log.jsonl'), 'utf8').split('\n').filter(Boolean);
  assert.strictEqual(lines.length, before + 1);
  const last = JSON.parse(lines[lines.length - 1]);
  assert.strictEqual(last.recall, false);
  assert.ok(!('prompt' in last), 'the log holds the decision, not the prompt');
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

fs.rmSync(notesRoot, { recursive: true, force: true });
fs.rmSync(storeDir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
