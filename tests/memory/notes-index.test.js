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
  fs.mkdirSync(path.join(proj, 'docs'));
  fs.writeFileSync(path.join(proj, '.handoff', 'config.json'), JSON.stringify({ notesDir: 'docs' }));
  assert.strictEqual(notes.notesDir(proj), path.join(proj, 'docs'), 'a relative project notesDir resolves against the project root');
  process.env.HANDOFF_NOTES_DIR = '/nonexistent/notes';
  assert.strictEqual(notes.notesDir(proj), path.resolve('/nonexistent/notes'));
  delete process.env.HANDOFF_NOTES_DIR;
});

function withStderr(fn) {
  const orig = process.stderr.write;
  let err = '';
  process.stderr.write = (chunk) => { err += chunk; return true; };
  try { return { value: fn(), err }; } finally { process.stderr.write = orig; }
}

function userConfig(obj) {
  const xdg = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-xdg-'));
  fs.mkdirSync(path.join(xdg, 'handoff'));
  if (obj) fs.writeFileSync(path.join(xdg, 'handoff', 'config.json'), JSON.stringify(obj));
  process.env.XDG_CONFIG_HOME = xdg;
  return xdg;
}

function projectWithNotesDir(notesDirValue) {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-proj-'));
  fs.mkdirSync(path.join(proj, '.handoff'));
  fs.writeFileSync(path.join(proj, '.handoff', 'config.json'), JSON.stringify({ notesDir: notesDirValue }));
  return proj;
}

test('notesDir: a project config cannot point the walk outside the project (the "/" case)', () => {
  userConfig(null);
  const proj = projectWithNotesDir('/');
  const { value, err } = withStderr(() => notes.notesDir(proj));
  assert.strictEqual(value, null, 'rejected, and with no user config the feature stays off');
  assert.match(err, /outside the project/);
  const escape = projectWithNotesDir('../');
  assert.strictEqual(withStderr(() => notes.notesDir(escape)).value, null, '.. escapes are rejected too');
});

test('notesDir: a rejected project notesDir falls back to the user config', () => {
  userConfig({ notesDir: root });
  const proj = projectWithNotesDir('/');
  assert.strictEqual(withStderr(() => notes.notesDir(proj)).value, root);
});

test('notesDir: a project notesDir outside the project is accepted when the user config allowlists it', () => {
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-elsewhere-'));
  userConfig({ allowedNotesDirs: [root] });
  const proj = projectWithNotesDir(root);
  assert.strictEqual(notes.notesDir(proj), root);
  const other = projectWithNotesDir(elsewhere);
  assert.strictEqual(withStderr(() => notes.notesDir(other)).value, null, 'only the listed directories');
  userConfig({ allowedNotesDirs: 'not-an-array' });
  assert.strictEqual(withStderr(() => notes.notesDir(proj)).value, null, 'a malformed allowlist allows nothing');
});

test('notesDir: a symlink inside the project that points outside it is rejected', () => {
  userConfig(null);
  const proj = projectWithNotesDir('link');
  fs.symlinkSync('/', path.join(proj, 'link'));
  assert.strictEqual(withStderr(() => notes.notesDir(proj)).value, null);
});

test('the walk is bounded by default: 5,000 files, depth 8, 1.5 s', () => {
  assert.deepStrictEqual({ ...notes.WALK_LIMITS }, { maxFiles: 5000, maxDepth: 8, maxMs: 1500 });
  const big = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-big-'));
  for (let d = 0; d < 11; d++) {
    fs.mkdirSync(path.join(big, `d${d}`));
    for (let i = 0; i < 500; i++) fs.writeFileSync(path.join(big, `d${d}`, `n${i}.md`), `# n${i}\\nplain body line ${i}\\n`);
  }
  const { value, err } = withStderr(() => notes.loadIndex(big));
  assert.strictEqual(value.notes.length, 5000, 'stops at the file cap with the partial result');
  assert.strictEqual(value.partial, true);
  assert.match(err, /partial/);
  fs.rmSync(big, { recursive: true, force: true });
});

test('the walk stops at the depth cap and the wall-clock cap, keeping what it found', () => {
  const deep = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-deep-'));
  let d = deep;
  for (let i = 0; i <= 10; i++) {
    fs.writeFileSync(path.join(d, `level${i}.md`), `# level ${i}\\nbody line at level ${i}\\n`);
    d = path.join(d, `sub${i}`);
    fs.mkdirSync(d);
  }
  const depthCapped = withStderr(() => notes.loadIndex(deep, { limits: { maxFiles: 5000, maxDepth: 3, maxMs: 1500 } })).value;
  assert.deepStrictEqual(depthCapped.notes.map((n) => path.basename(n.path)).sort(), ['level0.md', 'level1.md', 'level2.md', 'level3.md']);
  const timed = withStderr(() => notes.loadIndex(deep, { limits: { maxFiles: 5000, maxDepth: 8, maxMs: -1 } }));
  assert.strictEqual(timed.value.partial, true);
  assert.ok(timed.value.notes.length < 9, `past the deadline the walk stops (${timed.value.notes.length} notes)`);
  fs.rmSync(deep, { recursive: true, force: true });
});

test('a partial walk reports on stderr only; stdout stays clean for the hook payload', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cap-'));
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(tree, `n${i}.md`), `# n${i}\\nbody line number ${i}\\n`);
  const { spawnSync } = require('child_process');
  const mod = path.join(__dirname, '..', '..', 'memory', 'notes-index.js');
  const r = spawnSync(process.execPath, ['-e',
    `const n=require(${JSON.stringify(mod)}); n.loadIndex(${JSON.stringify(tree)}, { limits: { maxFiles: 2, maxDepth: 8, maxMs: 1500 } });`,
  ], { encoding: 'utf8', env: { ...process.env, HANDOFF_NOTES_CACHE: cache } });
  assert.strictEqual(r.stdout, '');
  assert.match(r.stderr, /partial/);
  fs.rmSync(tree, { recursive: true, force: true });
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

test('a rename with the same count and mtimes invalidates the cache', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-rename-'));
  fs.writeFileSync(path.join(tree, 'alpha.md'), '# alpha\nthe alpha note body line\n');
  fs.writeFileSync(path.join(tree, 'beta.md'), '# beta\nthe beta note body line\n');
  const a = notes.loadIndex(tree);
  fs.renameSync(path.join(tree, 'beta.md'), path.join(tree, 'gamma.md'));
  const b = notes.loadIndex(tree);
  assert.notStrictEqual(a.stamp, b.stamp);
  assert.deepStrictEqual(b.notes.map((n) => n.path).sort(), ['alpha.md', 'gamma.md']);
  fs.rmSync(tree, { recursive: true, force: true });
});

test('a note without a frontmatter date is dated by its mtime in local time, not UTC', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-tz-'));
  const f = path.join(tree, 'late.md');
  fs.writeFileSync(f, '# late\nwritten late in the evening, UTC\n');
  const when = new Date('2026-01-01T12:30:00Z'); // 2026-01-02 02:30 at UTC+14
  fs.utimesSync(f, when, when);
  const tz = process.env.TZ;
  process.env.TZ = 'Pacific/Kiritimati';
  try {
    assert.strictEqual(notes.loadIndex(tree).notes[0].date, '2026-01-02');
  } finally {
    if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
    fs.rmSync(tree, { recursive: true, force: true });
  }
});

test('recall CLI: the skill quotes the question safely, and "-" reads it from stdin', () => {
  const skill = fs.readFileSync(path.join(__dirname, '..', '..', 'skills', 'handoff-recall', 'SKILL.md'), 'utf8');
  assert.ok(!skill.includes('"<question>"'), 'a double-quoted question lets $(...) expand');
  assert.ok(skill.includes("'<question>'"), 'single-quoted form shown');
  const { spawnSync } = require('child_process');
  const cli = path.join(__dirname, '..', '..', 'memory', 'recall-notes-cli.js');
  const r = spawnSync(process.execPath, [cli, '-', '--limit', '2'], {
    input: "where does the deploy script run? it's `$(not expanded)`\n",
    encoding: 'utf8',
    env: { ...process.env, HANDOFF_NOTES_DIR: root, HANDOFF_NOTES_CACHE: cache },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /infra\/server-deploy-path\.md:\d+/);
});

test('a silent prompt never loads crypto (it costs ~3 ms per process)', () => {
  const { spawnSync } = require('child_process');
  const mod = path.join(__dirname, '..', '..', 'memory', 'notes-index.js');
  // A script file, not `node -e`: the -e path loads crypto by itself.
  const probe = path.join(cache, 'probe.js');
  fs.writeFileSync(probe, `
    const n = require(${JSON.stringify(mod)});
    n.query(n.loadIndex(${JSON.stringify(root)}), 'nothing in these notes matches this');
    process.stdout.write(String(process.moduleLoadList.includes('NativeModule crypto')));
  `);
  const r = spawnSync(process.execPath, [probe], { encoding: 'utf8', env: { ...process.env, HANDOFF_NOTES_CACHE: cache } });
  assert.strictEqual(r.stdout, 'false', r.stderr);
});

test('a missing tree yields no index, never an exception', () => {
  assert.strictEqual(notes.loadIndex('/nonexistent/notes/tree'), null);
  assert.strictEqual(notes.loadIndex(null), null);
});

fs.rmSync(root, { recursive: true, force: true });
fs.rmSync(cache, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
