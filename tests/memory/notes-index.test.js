#!/usr/bin/env node
'use strict';
/**
 * The notes reader: a synthetic tree of markdown notes, the index it builds,
 * the scoring contract (title beats body, rare tokens decide confidence),
 * provenance on every hit, the cache keyed on the tree, and the root index
 * files that must never be answers.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const notes = require(path.join(__dirname, '..', '..', 'memory', 'notes-index.js'));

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

function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-notes-'));
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-notes-cache-'));
  fs.mkdirSync(path.join(root, 'workflow'));
  fs.mkdirSync(path.join(root, 'infra'));
  fs.mkdirSync(path.join(root, '_archive'));
  fs.writeFileSync(path.join(root, 'workflow', 'panes-not-windows.md'), [
    '---',
    'name: panes-not-windows',
    'description: parallel lanes open as split panes of one window, never as separate tabs',
    'modified: 2026-09-17T10:00:00Z',
    '---',
    '# Panes, not windows',
    '',
    'The operator asked for split panes so every lane stays visible at once.',
    '- [[lanes-run-in-tmux]] — sim 0.80',
    'Mark a finished lane with a done marker file in the prompts directory.',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'infra', 'server-deploy-path.md'), [
    '---',
    'name: server-deploy-path',
    'description: the deploy script runs on the server host, not on the workstation',
    '---',
    'Deploys go through the deploy script on the server; the workstation only builds.',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'MEMORY.md'), '# Index\n- [panes](workflow/panes-not-windows.md) — split panes lanes window tabs deploy server\n');
  fs.writeFileSync(path.join(root, '_archive', 'old.md'), '# Old\nsplit panes window tabs lanes deploy server\n');
  return { root, cache };
}

const { root, cache } = makeTree();
process.env.HANDOFF_NOTES_CACHE = cache;
delete process.env.HANDOFF_NOTES_DIR;

test('notesDir: env wins, then .handoff/config.json, then the XDG config, else null (feature off)', () => {
  const xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-xdg-'));
  process.env.XDG_CONFIG_HOME = xdg;
  assert.strictEqual(notes.notesDir(null), null);
  fs.mkdirSync(path.join(xdg, 'handoff'));
  fs.writeFileSync(path.join(xdg, 'handoff', 'config.json'), JSON.stringify({ notesDir: root }));
  assert.strictEqual(notes.notesDir(null), root);
  fs.rmSync(path.join(xdg, 'handoff'), { recursive: true, force: true });
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-proj-'));
  fs.mkdirSync(path.join(proj, '.handoff'));
  fs.writeFileSync(path.join(proj, '.handoff', 'config.json'), JSON.stringify({ notesDir: root }));
  assert.strictEqual(notes.notesDir(proj), root);
  process.env.HANDOFF_NOTES_DIR = '/nonexistent/notes';
  assert.strictEqual(notes.notesDir(proj), path.resolve('/nonexistent/notes'));
  delete process.env.HANDOFF_NOTES_DIR;
});

test('index skips the root index file and archive directories', () => {
  const index = notes.loadIndex(root);
  const paths = index.notes.map((n) => n.path).sort();
  assert.deepStrictEqual(paths, ['infra/server-deploy-path.md', 'workflow/panes-not-windows.md']);
});

test('title and description carry the note; the excerpt is a body line with its line number and date', () => {
  const index = notes.loadIndex(root);
  const r = notes.query(index, 'next time I want split panes, not separate window tabs');
  assert.strictEqual(r.hits[0].path, 'workflow/panes-not-windows.md');
  assert.strictEqual(r.hits[0].date, '2026-09-17');
  assert.ok(r.hits[0].line >= 7, `excerpt line ${r.hits[0].line}`);
  assert.ok(!r.hits[0].excerpt.startsWith('- [['), 'a bare link bullet is never the excerpt');
  assert.ok(r.confidence > 0.5, `confidence ${r.confidence}`);
});

test('a prompt about something the notes do not cover scores no confidence', () => {
  const index = notes.loadIndex(root);
  const r = notes.query(index, 'please rename the variable in the parser and rerun the unit suite');
  assert.strictEqual(r.confidence, 0);
  assert.deepStrictEqual(r.hits, []);
});

test('confidence is decided by the rare tokens, so a long prompt still resolves', () => {
  const index = notes.loadIndex(root);
  const filler = 'and then we should also think about the way the thing works overall in general terms with everyone ';
  const r = notes.query(index, filler.repeat(3) + ' where does the deploy script run, on the server?');
  assert.strictEqual(r.hits[0].path, 'infra/server-deploy-path.md');
  assert.ok(r.confidence >= 0.5, `confidence ${r.confidence}`);
});

test('formatHits stays inside the budget and puts provenance last on every line', () => {
  const index = notes.loadIndex(root);
  const r = notes.query(index, 'split panes window tabs deploy server');
  const text = notes.formatHits(r.hits, { budget: 220, heading: '[x]' });
  assert.ok(text.length <= 220, `length ${text.length}`);
  for (const line of text.split('\n').slice(1)) {
    assert.match(line, /· [\w/.-]+\.md:\d+ · \d{4}-\d{2}-\d{2}$/);
  }
  assert.strictEqual(notes.formatHits([], { budget: 220 }), '');
});

test('the cache is reused for an unchanged tree and rebuilt when a note changes', () => {
  const a = notes.loadIndex(root);
  const b = notes.loadIndex(root);
  assert.strictEqual(a.builtAt, b.builtAt);
  const f = path.join(root, 'infra', 'server-deploy-path.md');
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(f, future, future);
  const c = notes.loadIndex(root);
  assert.notStrictEqual(a.stamp, c.stamp);
});

test('a missing tree yields no index, never an exception', () => {
  assert.strictEqual(notes.loadIndex('/nonexistent/notes/tree'), null);
  assert.strictEqual(notes.loadIndex(null), null);
});

fs.rmSync(root, { recursive: true, force: true });
fs.rmSync(cache, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
