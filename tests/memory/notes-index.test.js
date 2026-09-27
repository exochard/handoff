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
  assert.deepStrictEqual({ ...notes.WALK_LIMITS }, {
    maxFiles: 5000, maxDepth: 8, maxMs: 1500,
    maxNoteBytes: 64 * 1024, maxTotalBytes: 8 * 1024 * 1024, maxCacheBytes: 4 * 1024 * 1024,
  });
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

test('recall CLI: --file reads the question from a file; the skill uses it, not a heredoc', () => {
  const skill = fs.readFileSync(path.join(__dirname, '..', '..', 'skills', 'handoff-recall', 'SKILL.md'), 'utf8');
  assert.ok(!/(?<!<)<<(?!<)-?\s*['"]?[A-Za-z_]/.test(skill), 'a heredoc terminator can be closed by the question itself');
  assert.match(skill, /Write tool/);
  assert.match(skill, /--file/);
  assert.ok(!/\/tmp\/[\w.-]+\.txt/.test(skill), 'a fixed path collides between sessions and can be pre-created by another user');
  assert.match(skill, /mktemp/, 'the model gets a fresh private file');
  const { spawnSync } = require('child_process');
  const cli = path.join(__dirname, '..', '..', 'memory', 'recall-notes-cli.js');
  const q = path.join(cache, 'question.txt');
  fs.writeFileSync(q, "where does the deploy script run?\nQUESTION\nEOF\n$(not expanded) it's `fine`\n");
  const r = spawnSync(process.execPath, [cli, '--file', q, '--limit', '2'], {
    encoding: 'utf8',
    env: { ...process.env, HANDOFF_NOTES_DIR: root, HANDOFF_NOTES_CACHE: cache },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /infra\/server-deploy-path\.md:\d+/);
  const missing = spawnSync(process.execPath, [cli, '--file', path.join(cache, 'nope.txt')], {
    encoding: 'utf8',
    env: { ...process.env, HANDOFF_NOTES_DIR: root, HANDOFF_NOTES_CACHE: cache },
  });
  assert.strictEqual(missing.status, 2);
  assert.match(missing.stderr, /cannot read/);
});

test('recall CLI: a project\'s .handoff/sessions is searched even with no notesDir configured', () => {
  const { spawnSync } = require('child_process');
  const cli = path.join(__dirname, '..', '..', 'memory', 'recall-notes-cli.js');
  const sessionNotes = require(path.join(__dirname, '..', '..', 'memory', 'session-notes.js'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-sessroot-'));
  const emptyXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-noxdg-'));
  const noConfigEnv = { ...process.env, HANDOFF_NOTES_DIR: '', XDG_CONFIG_HOME: emptyXdg, HANDOFF_NOTES_CACHE: cache };

  const sdir = sessionNotes.sessionsDir(project);
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, '2026-09-20-mods-port.md'), [
    '---',
    'name: mods-port',
    'session_id: aaaa1111-x',
    'date: 2026-09-20',
    '---',
    '',
    '# mods-port',
    '',
    '- [14:02] Deploys go through the deploy script on the server; the workstation only builds.',
    '',
  ].join('\n'));
  // A lexical index scored against a corpus of one note treats every token
  // of that note as a corpus-wide "stopword" (df/n == 1) and matches
  // nothing; a second, unrelated session file gives the scorer something
  // to discriminate against, the same reason makeTree() above ships two.
  fs.writeFileSync(path.join(sdir, '2026-09-21-unrelated.md'), [
    '---',
    'name: unrelated',
    'session_id: bbbb2222-y',
    'date: 2026-09-21',
    '---',
    '',
    '# unrelated',
    '',
    '- [09:00] renamed the config loader module for clarity, no behavior change.',
    '',
  ].join('\n'));

  const r = spawnSync(process.execPath, [cli, 'where does the deploy script run?'], {
    cwd: project,
    encoding: 'utf8',
    env: noConfigEnv,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /\.handoff\/sessions\/2026-09-20-mods-port\.md:\d+/);
  assert.match(r.stdout, /from sessions/);

  const noSessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-nosessions-'));
  const empty = spawnSync(process.execPath, [cli, 'anything at all'], {
    cwd: noSessionsDir,
    encoding: 'utf8',
    env: noConfigEnv,
  });
  assert.strictEqual(empty.status, 2, 'no notesDir and no .handoff/sessions -> the configuration error, not a silent 0 hits');
  assert.match(empty.stderr, /no notes directory/);

  fs.rmSync(project, { recursive: true, force: true });
  fs.rmSync(emptyXdg, { recursive: true, force: true });
  fs.rmSync(noSessionsDir, { recursive: true, force: true });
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

// The cache filename is keyed on the resolved tree path (notes.cacheFile),
// so a test must compute `cf` after both the tree and the cache dir exist.
function freshCache() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-notes-cache-'));
  process.env.HANDOFF_NOTES_CACHE = dir;
  return dir;
}

test('the index reads at most 64 KB of a note and 8 MB in all', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bytes-'));
  const filler = 'ordinary filler words that repeat across the page\n'.repeat(2000); // ~100 KB
  fs.writeFileSync(path.join(tree, 'big.md'), '# big\nearlytoken sits near the top\n' + filler + 'latetoken sits past the cap\n');
  freshCache();
  const cf = notes.cacheFile(tree);
  const index = withStderr(() => notes.loadIndex(tree)).value;
  const tokens = new Set(index.notes[0].bodyLines.flatMap((b) => b.tokens));
  assert.ok(tokens.has('earlytoken'));
  assert.ok(!tokens.has('latetoken'), 'text past 64 KB is not read');
  for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(tree, `n${i}.md`), `# n${i}\nbody line number ${i}\n` + filler);
  const capped = withStderr(() => notes.loadIndex(tree, { limits: { maxTotalBytes: 3 * 64 * 1024 } }));
  assert.strictEqual(capped.value.notes.length, 3, 'the total byte cap stops the build');
  assert.strictEqual(capped.value.partial, true);
  assert.match(capped.err, /partial/);
  assert.ok(fs.existsSync(cf), 'a byte-capped index is deterministic, so it is cached');
  fs.rmSync(tree, { recursive: true, force: true });
});

test('the deadline also stops the stamp and the build, and a time-capped index is never cached', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-late-'));
  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(tree, `n${i}.md`), `# n${i}\nbody line number ${i}\n`);
  freshCache();
  const cf = notes.cacheFile(tree);
  // The clock stands still through the walk (one read per directory and
  // entry, ~42 here) and jumps past the deadline after that.
  let calls = 0;
  const clock = () => (calls++ < 50 ? 0 : 1e12);
  const { value } = withStderr(() => notes.loadIndex(tree, { clock }));
  assert.strictEqual(value.partial, true);
  assert.ok(value.notes.length < 40, `${value.notes.length} notes`);
  assert.strictEqual(value.stamp, null, 'no stamp for a time-capped index');
  assert.ok(!fs.existsSync(cf), 'a time-capped index is not written, so partial walks do not thrash the cache');
  fs.rmSync(tree, { recursive: true, force: true });
});

test('the cache is neither written nor parsed over 4 MB', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bigcache-'));
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(tree, `n${i}.md`), `# n${i}\nbody line number ${i} with some words\n`);
  freshCache();
  const cf = notes.cacheFile(tree);
  notes.loadIndex(tree, { limits: { maxCacheBytes: 100 } });
  assert.ok(!fs.existsSync(cf), 'an index over the cache cap is not written');
  notes.loadIndex(tree);
  assert.ok(fs.existsSync(cf));
  const cached = JSON.parse(fs.readFileSync(cf, 'utf8'));
  cached.builtAt = 'from-cache';
  fs.writeFileSync(cf, JSON.stringify(cached) + ' '.repeat(5000)); // valid JSON, over the cap below
  assert.strictEqual(notes.loadIndex(tree).builtAt, 'from-cache', 'under the default cap the cache is read');
  const capped = notes.loadIndex(tree, { limits: { maxCacheBytes: 3000 } });
  assert.notStrictEqual(capped.builtAt, 'from-cache', 'a cache file over the cap is not parsed');
  fs.rmSync(tree, { recursive: true, force: true });
});

test('two different trees indexed against the same cache dir get separate cache files and never evict each other', () => {
  const treeA = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cachekey-a-'));
  const treeB = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cachekey-b-'));
  fs.writeFileSync(path.join(treeA, 'a.md'), '# a\nnote about tree a\n');
  fs.writeFileSync(path.join(treeB, 'b.md'), '# b\nnote about tree b\n');
  freshCache();
  const cfA = notes.cacheFile(treeA);
  const cfB = notes.cacheFile(treeB);
  assert.notStrictEqual(cfA, cfB, 'each tree gets its own cache filename');

  const a1 = notes.loadIndex(treeA);
  const b1 = notes.loadIndex(treeB);
  assert.ok(fs.existsSync(cfA) && fs.existsSync(cfB), 'both cache files are written');
  // Reload both from cache (no filesystem change) — neither call may have
  // evicted the other's entry.
  const a2 = notes.loadIndex(treeA);
  const b2 = notes.loadIndex(treeB);
  assert.strictEqual(a2.stamp, a1.stamp);
  assert.strictEqual(b2.stamp, b1.stamp);
  assert.strictEqual(a2.notes[0].path, 'a.md');
  assert.strictEqual(b2.notes[0].path, 'b.md');
  fs.rmSync(treeA, { recursive: true, force: true });
  fs.rmSync(treeB, { recursive: true, force: true });
});

test('an edit that keeps the old mtime (cp -p, rsync -a) still changes the stamp', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cpp-'));
  const older = path.join(tree, 'older.md');
  const newer = path.join(tree, 'newer.md');
  fs.writeFileSync(older, '# older\nthe first version of this line\n');
  fs.writeFileSync(newer, '# newer\nanother note entirely\n');
  const past = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(older, past, past);
  freshCache();
  const a = notes.loadIndex(tree);
  fs.writeFileSync(older, '# older\nthe second, longer version of this line\n');
  fs.utimesSync(older, past, past);
  const b = notes.loadIndex(tree);
  assert.notStrictEqual(a.stamp, b.stamp, 'size is in the stamp');
  const earlier = new Date('2025-06-01T00:00:00Z');
  fs.utimesSync(older, earlier, earlier); // not the newest file, so the newest mtime is unchanged
  const c = notes.loadIndex(tree);
  assert.notStrictEqual(b.stamp, c.stamp, 'every mtime is in the stamp, not only the newest');
  fs.rmSync(tree, { recursive: true, force: true });
});

test('a missing tree yields no index, never an exception', () => {
  assert.strictEqual(notes.loadIndex('/nonexistent/notes/tree'), null);
  assert.strictEqual(notes.loadIndex(null), null);
});

fs.rmSync(root, { recursive: true, force: true });
fs.rmSync(cache, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
