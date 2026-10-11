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
    maxSessionLines: 200, maxSessionNotes: 15000,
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

test('formatHits cuts a long title and skips a line that does not fit instead of ending the list', () => {
  const hit = (title, excerpt) => ({ title, excerpt, path: 'a/b.md', line: 3, date: '2026-09-01' });
  const long = hit('T'.repeat(5000), 'x'.repeat(140));
  const short = hit('short', 'fits');
  const text = notes.formatHits([long, short], { budget: 200, heading: '[x]' });
  assert.ok(text.length <= 200, `length ${text.length}`);
  assert.deepStrictEqual(text.split('\n').slice(1).map((l) => l.startsWith('- short: fits')), [true], 'the short line is quoted');
  const cut = notes.formatHits([long], { budget: 600, heading: '[x]' });
  assert.ok(cut.startsWith('[x]\n- ' + 'T'.repeat(80) + ': x'), 'the title stops at 80 characters');
  assert.ok(!cut.includes('T'.repeat(81)));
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

// --- vault and session notes in one index ---

const { makeRecallFixture } = require(path.join(__dirname, '..', 'helpers', 'recall-fixture.js'));

function fixtureCli(fx, question, extra = []) {
  const { spawnSync } = require('child_process');
  const cli = path.join(__dirname, '..', '..', 'memory', 'recall-notes-cli.js');
  const r = spawnSync(process.execPath, [cli, question, ...extra], {
    cwd: fx.project,
    encoding: 'utf8',
    env: { ...process.env, HANDOFF_NOTES_DIR: fx.notesRoot, HANDOFF_NOTES_CACHE: fx.cache },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout;
}

test('recall CLI: a session line naming rare words outranks vault notes that share only a common one', () => {
  const fx = makeRecallFixture();
  try {
    const out = fixtureCli(fx, 'clock_nanosleep SIGCONT');
    const first = out.split('\n').find((l) => l.startsWith('- '));
    const lineNo = fs.readFileSync(fx.sessionFile, 'utf8').split('\n').findIndex((l) => l.includes('SIGCONT')) + 1;
    assert.ok(lineNo > 1);
    assert.ok(first.includes('SIGCONT resumes clock_nanosleep'), `first hit: ${first}`);
    assert.ok(first.includes(` · ${fx.sessionRel}:${lineNo} · 2026-09-27`), `first hit: ${first}`);
    assert.match(out.split('\n')[0], /^\[handoff:recall\] 5 of \d+ notes \(confidence 1\.00\), from vault, sessions,/);
    // The same line is found by its rare word alone, as before.
    assert.ok(fixtureCli(fx, 'SIGCONT').includes(`${fx.sessionRel}:${lineNo}`));
  } finally {
    fx.cleanup();
  }
});

test('loadCombinedIndex: one note per session line, idf and note count shared across both sides', () => {
  const fx = makeRecallFixture();
  const saved = process.env.HANDOFF_NOTES_CACHE;
  process.env.HANDOFF_NOTES_CACHE = fx.cache;
  try {
    const index = notes.loadCombinedIndex({ dir: fx.notesRoot, root: fx.project });
    assert.strictEqual(index.notes.length, fx.noteCount + fx.sessionLineCount);
    const vault = notes.loadIndex(fx.notesRoot);
    const sessions = notes.loadIndex(path.join(fx.project, '.handoff', 'sessions'), { kind: 'sessions' });
    assert.strictEqual(vault.notes.length, fx.noteCount);
    assert.strictEqual(sessions.notes.length, fx.sessionLineCount);
    assert.strictEqual(index.docCount, fx.noteCount + 3, 'a session file is one document (three files in the fixture)');
    assert.strictEqual(index.df.clock, vault.df.clock + (sessions.fileDf.clock || 0));
    assert.strictEqual(index.df.sigcont, 1);
    const bullet = index.notes.find((n) => n.bodyLines[0] && n.bodyLines[0].text.includes('SIGCONT'));
    assert.strictEqual(bullet.path, fx.sessionRel);
    assert.strictEqual(bullet.title, 'syscall-hunt', 'the session title is for display');
    assert.strictEqual(bullet.date, '2026-09-27');
    assert.deepStrictEqual(bullet.titleTokens, [], 'a session title adds no title-weight tokens');
    assert.strictEqual(bullet.bodyLines[0].text, fx.sigcontLine.slice(0, 140));
    // A second load reads each side back from its own cache.
    assert.ok(fs.existsSync(notes.cacheFile(fx.notesRoot)));
    assert.ok(fs.existsSync(notes.cacheFile(path.join(fx.project, '.handoff', 'sessions'), 'sessions')));
    const again = notes.loadCombinedIndex({ dir: fx.notesRoot, root: fx.project });
    assert.strictEqual(again.notes.length, index.notes.length);
    // Either side may be absent.
    assert.strictEqual(notes.loadCombinedIndex({ dir: fx.notesRoot, root: path.join(fx.base, 'no-project') }).notes.length, fx.noteCount);
    const only = notes.loadCombinedIndex({ dir: null, root: fx.project });
    assert.strictEqual(only.notes.length, fx.sessionLineCount);
    assert.ok(only.notes.every((n) => n.path.startsWith(fx.sessionRel.replace(/[^/]+$/, ''))));
    assert.strictEqual(notes.loadCombinedIndex({ dir: null, root: path.join(fx.base, 'no-project') }), null);
    assert.strictEqual(notes.loadCombinedIndex({}), null);
  } finally {
    process.env.HANDOFF_NOTES_CACHE = saved;
    fx.cleanup();
  }
});

test('a session title word alone scores none of its lines; the vault note titled with it ranks alone', () => {
  const fx = makeRecallFixture();
  const saved = process.env.HANDOFF_NOTES_CACHE;
  process.env.HANDOFF_NOTES_CACHE = fx.cache;
  try {
    const index = notes.loadCombinedIndex({ dir: fx.notesRoot, root: fx.project });
    const r = notes.query(index, 'zephyr rollout checklist', { limit: 10 });
    assert.strictEqual(r.hits[0].path, 'zephyr-rollout-checklist.md');
    assert.deepStrictEqual(r.hits.filter((h) => h.path.startsWith('.handoff/sessions/')), [],
      'the title is shared by every line of the session, so it says nothing about any one of them');
  } finally {
    process.env.HANDOFF_NOTES_CACHE = saved;
    fx.cleanup();
  }
});

test('a token counts once per note: a common word in every field loses to a line matching two words', () => {
  const fx = makeRecallFixture();
  const saved = process.env.HANDOFF_NOTES_CACHE;
  process.env.HANDOFF_NOTES_CACHE = fx.cache;
  try {
    const index = notes.loadCombinedIndex({ dir: fx.notesRoot, root: fx.project });
    const r = notes.query(index, 'getpriority referee', { limit: 10 });
    const lineNo = fs.readFileSync(fx.sessionFile, 'utf8').split('\n').findIndex((l) => l.includes('getpriority')) + 1;
    assert.strictEqual(r.hits[0].path, fx.sessionRel);
    assert.strictEqual(r.hits[0].line, lineNo);
    assert.match(r.hits[0].excerpt, /getpriority on the referee child/);
    const vault = r.hits.findIndex((h) => h.path === 'referee-helper-idiom.md');
    assert.ok(vault > 0, 'the note with "referee" in title, description, heading and body is still a hit, below the line');
    assert.ok(r.hits[vault].score < r.hits[0].score);
  } finally {
    process.env.HANDOFF_NOTES_CACHE = saved;
    fx.cleanup();
  }
});

test('field order is kept: a token in the title beats the same token in the body only', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-fields-'));
  const saved = process.env.HANDOFF_NOTES_CACHE;
  process.env.HANDOFF_NOTES_CACHE = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-fields-cache-'));
  try {
    const write = (name, lines) => fs.writeFileSync(path.join(tree, name), lines.join('\n'));
    write('rotation.md', ['---', 'title: Umpire rotation', '---', 'Crews swap every second week.', '']);
    write('mentions.md', ['---', 'description: crew rules', '---', 'The umpire decides every disputed call on the field.', '']);
    write('deploys.md', ['---', 'description: how releases go out', '---', 'Releases go out through the pipeline.', '']);
    write('backups.md', ['---', 'description: how snapshots run', '---', 'Snapshots run every six hours.', '']);
    write('logging.md', ['---', 'description: how logs are shaped', '---', 'Logs are single-line JSON records.', '']);
    const r = notes.query(notes.loadIndex(tree), 'umpire', { limit: 5 });
    assert.deepStrictEqual(r.hits.map((h) => h.path), ['rotation.md', 'mentions.md']);
    assert.ok(r.hits[0].score > r.hits[1].score);
  } finally {
    process.env.HANDOFF_NOTES_CACHE = saved;
    fs.rmSync(tree, { recursive: true, force: true });
  }
});

test('a symlinked .handoff/sessions or .handoff is never read, by the index or the CLI', () => {
  const { spawnSync } = require('child_process');
  const cli = path.join(__dirname, '..', '..', 'memory', 'recall-notes-cli.js');
  const fx = makeRecallFixture();
  const saved = process.env.HANDOFF_NOTES_CACHE;
  process.env.HANDOFF_NOTES_CACHE = fx.cache;
  try {
    assert.strictEqual(notes.safeSessionsDir(fx.project), fx.sessionsDir, 'a real sessions directory is read');
    assert.strictEqual(notes.safeSessionsDir(path.join(fx.base, 'nowhere')), null);
    const emptyXdg = fs.mkdtempSync(path.join(fx.base, 'xdg-'));
    for (const kind of ['sessions', 'handoff']) {
      const proj = fx.linkedProject(kind);
      assert.strictEqual(notes.safeSessionsDir(proj), null, `${kind}: refused`);
      assert.strictEqual(notes.loadCombinedIndex({ dir: null, root: proj }), null, `${kind}: no index from the link alone`);
      assert.strictEqual(notes.loadCombinedIndex({ dir: fx.notesRoot, root: proj }).notes.length, fx.noteCount, `${kind}: vault only`);
      const withVault = spawnSync(process.execPath, [cli, 'SIGCONT'], {
        cwd: proj, encoding: 'utf8', env: { ...process.env, HANDOFF_NOTES_DIR: fx.notesRoot, HANDOFF_NOTES_CACHE: fx.cache },
      });
      assert.strictEqual(withVault.status, 0, withVault.stderr);
      assert.strictEqual(withVault.stdout, '', `${kind}: the linked notes are not quoted`);
      const alone = spawnSync(process.execPath, [cli, 'SIGCONT'], {
        cwd: proj, encoding: 'utf8', env: { ...process.env, HANDOFF_NOTES_DIR: '', XDG_CONFIG_HOME: emptyXdg, HANDOFF_NOTES_CACHE: fx.cache },
      });
      assert.strictEqual(alone.status, 2, `${kind}: with nothing else configured it is the "no notes" error`);
    }
  } finally {
    process.env.HANDOFF_NOTES_CACHE = saved;
    fx.cleanup();
  }
});

function sessionFile(dir, name, bullets, fm = ['name: ' + name]) {
  const lines = ['---', ...fm, 'date: 2026-09-01', '---', '', `# ${name}`, '', ...bullets, ''];
  fs.writeFileSync(path.join(dir, `${name}.md`), lines.join('\n'));
}

test('session notes are bounded: 200 newest lines a file, 15,000 an index, newest files first', () => {
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-sesscap-'));
  freshCache();
  try {
    for (let f = 0; f < 130; f++) {
      const name = `s-${String(f).padStart(3, '0')}`;
      sessionFile(sdir, name, Array.from({ length: 300 }, (_, b) => `- [10:00] line ${b + 1} of ${name} about topic${b % 7}`));
    }
    const { value: index, err } = withStderr(() => notes.loadIndex(sdir, { kind: 'sessions' }));
    assert.strictEqual(index.notes.length, 15000);
    assert.strictEqual(index.partial, true);
    assert.match(err, /stopped at the 15000-note cap/);
    const perFile = {};
    for (const n of index.notes) (perFile[n.path] = perFile[n.path] || []).push(n.bodyLines[0].text);
    assert.deepStrictEqual(Object.keys(perFile).length, 75, 'the 75 newest files fill the cap');
    assert.ok(perFile['s-129.md'] && perFile['s-055.md'] && !perFile['s-054.md'], 'the newest files are kept, the oldest dropped');
    assert.strictEqual(perFile['s-129.md'].length, 200);
    assert.ok(perFile['s-129.md'][0].includes('line 101 of s-129'), 'the newest 200 lines of a file: 101..300');
    assert.ok(perFile['s-129.md'][199].includes('line 300 of s-129'));
  } finally {
    fs.rmSync(sdir, { recursive: true, force: true });
  }
});

test('the deadline is checked between session lines, and such an index is never cached', () => {
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-sesslate-'));
  freshCache();
  try {
    sessionFile(sdir, 'one', Array.from({ length: 200 }, (_, b) => `- [10:00] line ${b} of one file`));
    // The clock stands still through the walk and the stamp, then runs on
    // by a millisecond a call, so the deadline passes inside the file.
    let calls = 0;
    const clock = () => (calls++ < 12 ? 0 : (calls - 12) * 100);
    const { value } = withStderr(() => notes.loadIndex(sdir, { kind: 'sessions', clock, limits: { maxMs: 1500 } }));
    assert.strictEqual(value.partial, true);
    assert.ok(value.notes.length > 0 && value.notes.length < 200, `${value.notes.length} notes`);
    assert.strictEqual(value.stamp, null);
    assert.ok(!fs.existsSync(notes.cacheFile(sdir, 'sessions')));
  } finally {
    fs.rmSync(sdir, { recursive: true, force: true });
  }
});

test('a long session repeating a note\'s words does not push them over the stopword cut', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-df-tree-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-df-proj-'));
  const saved = process.env.HANDOFF_NOTES_CACHE;
  process.env.HANDOFF_NOTES_CACHE = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-df-cache-'));
  try {
    const topics = ['deploys', 'backups', 'logging', 'billing', 'routing', 'caching', 'search', 'mailing', 'imports', 'exports'];
    for (const t of topics) fs.writeFileSync(path.join(tree, `${t}.md`), `---\ndescription: how ${t} work here\n---\nThe ${t} setup is described in the runbook.\n`);
    fs.writeFileSync(path.join(tree, 'quokka-habitat.md'), '---\ndescription: quokka habitat notes\n---\nWhere the quokka habitat survey data lives.\n');
    const sdir = path.join(project, '.handoff', 'sessions');
    fs.mkdirSync(sdir, { recursive: true });
    sessionFile(sdir, 'repeat', Array.from({ length: 12 }, (_, i) => `- [10:${String(i).padStart(2, '0')}] step ${i} of the quokka habitat check`));
    const index = notes.loadCombinedIndex({ dir: tree, root: project });
    const r = notes.query(index, 'quokka habitat', { limit: 20 });
    assert.ok(r.hits.some((h) => h.path === 'quokka-habitat.md'), `hits: ${r.hits.map((h) => h.path)}`);
    assert.ok(r.hits.some((h) => h.path.startsWith('.handoff/sessions/')));
    assert.strictEqual(index.df.quokka, 2, 'the vault note and the one session file');
  } finally {
    process.env.HANDOFF_NOTES_CACHE = saved;
    fs.rmSync(tree, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('eighty session files mentioning a word do not make it a stopword of a 40-note tree', () => {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cut-tree-'));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cut-proj-'));
  const saved = process.env.HANDOFF_NOTES_CACHE;
  process.env.HANDOFF_NOTES_CACHE = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cut-cache-'));
  try {
    for (let i = 0; i < 38; i++) fs.writeFileSync(path.join(tree, `topic-${i}.md`), `---\ndescription: notes on subject${i} handling\n---\nDetails of subject${i} live in the runbook.\n`);
    for (const k of ['a', 'b']) fs.writeFileSync(path.join(tree, `zephyr-${k}.md`), `---\ndescription: zephyr board notes ${k}\n---\n# Zephyr ${k}\n\nThe zephyr support package for board ${k}.\n`);
    const sdir = path.join(project, '.handoff', 'sessions');
    fs.mkdirSync(sdir, { recursive: true });
    for (let i = 0; i < 80; i++) sessionFile(sdir, `2026-01-${String((i % 28) + 1).padStart(2, '0')}-s${String(i).padStart(2, '0')}`, [`- [10:00] worked on the zephyr port, step ${i}`]);
    const index = notes.loadCombinedIndex({ dir: tree, root: project });
    assert.ok(index.df.zephyr / index.docCount > 0.5, 'the word is common over both sources');
    const r = notes.query(index, 'zephyr', { limit: 10 });
    const paths = r.hits.map((h) => h.path);
    assert.ok(paths.includes('zephyr-a.md') && paths.includes('zephyr-b.md'), `hits: ${paths}`);
    // A word only the sessions have is not a stopword either, and no tree means their own counts.
    assert.ok(notes.query(index, 'port step').hits.length > 0);
    assert.strictEqual(notes.query(notes.loadCombinedIndex({ dir: null, root: project }), 'zephyr').hits.length, 0, 'without a tree, a word in every session is a stopword of them');
  } finally {
    process.env.HANDOFF_NOTES_CACHE = saved;
    fs.rmSync(tree, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('session notes alone keep per-line counts: one session file is still searchable', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-df-solo-'));
  const saved = process.env.HANDOFF_NOTES_CACHE;
  process.env.HANDOFF_NOTES_CACHE = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-df-solo-cache-'));
  try {
    const sdir = path.join(project, '.handoff', 'sessions');
    fs.mkdirSync(sdir, { recursive: true });
    sessionFile(sdir, 'only', ['- [10:00] traced the marmot allocator to a stale arena', '- [10:30] rebuilt the arena with a smaller page size', '- [11:00] wrote up the results for review']);
    const r = notes.query(notes.loadCombinedIndex({ dir: null, root: project }), 'marmot allocator arena');
    assert.ok(r.hits.length > 0 && r.hits[0].excerpt.includes('marmot'), 'a single-file project is not all stopwords');
  } finally {
    process.env.HANDOFF_NOTES_CACHE = saved;
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('a session with an outcome and no note lines is found by its outcome; with lines, both are', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-outcome-'));
  const saved = process.env.HANDOFF_NOTES_CACHE;
  process.env.HANDOFF_NOTES_CACHE = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-outcome-cache-'));
  try {
    const sdir = path.join(project, '.handoff', 'sessions');
    fs.mkdirSync(sdir, { recursive: true });
    sessionFile(sdir, 'loader-port', [], ['name: loader-port', 'outcome: ported the mods loader to the plugin api']);
    sessionFile(sdir, 'lint-pass', ['- [10:00] fixed the shadowed variable in the parser'], ['name: lint-pass', 'outcome: lint is clean again']);
    sessionFile(sdir, 'empty-one', []);
    const index = notes.loadCombinedIndex({ dir: null, root: project });
    assert.strictEqual(index.notes.length, 3, 'one outcome note, one outcome and one line, none for a bare file');
    const r = notes.query(index, 'ported mods loader plugin');
    assert.strictEqual(r.hits[0].path, '.handoff/sessions/loader-port.md');
    assert.strictEqual(r.hits[0].title, 'loader-port');
    assert.strictEqual(r.hits[0].excerpt, 'outcome: ported the mods loader to the plugin api');
    assert.strictEqual(r.hits[0].line, 3, 'the line of the outcome key in the file');
    assert.strictEqual(r.hits[0].date, '2026-09-01');
    assert.strictEqual(notes.query(index, 'shadowed variable parser').hits[0].excerpt.startsWith('- [10:00]'), true);
    assert.strictEqual(notes.query(index, 'lint clean').hits[0].excerpt, 'outcome: lint is clean again');
  } finally {
    process.env.HANDOFF_NOTES_CACHE = saved;
    fs.rmSync(project, { recursive: true, force: true });
  }
});

test('9,000 session lines fit the cache, which serves them back whole', () => {
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-sesscache-'));
  freshCache();
  try {
    for (let f = 0; f < 50; f++) {
      const name = `2026-09-${String((f % 28) + 1).padStart(2, '0')}-session-number-${f}`;
      sessionFile(sdir, name, Array.from({ length: 180 }, (_, i) => `- [10:${String(i % 60).padStart(2, '0')}] traced the worker${i % 40} allocator to a stale arena in shard ${i}, then rebuilt it with a smaller page size`),
        [`name: session-number-${f}`, `outcome: settled the arena sizing for shard group ${f}`]);
    }
    const built = notes.loadIndex(sdir, { kind: 'sessions' });
    assert.strictEqual(built.notes.length, 50 * 181, '180 lines and the outcome of each file');
    const cf = notes.cacheFile(sdir, 'sessions');
    assert.ok(fs.existsSync(cf), 'the cache is written');
    assert.ok(fs.statSync(cf).size <= notes.WALK_LIMITS.maxCacheBytes, `cache ${fs.statSync(cf).size} bytes`);
    const cached = notes.loadIndex(sdir, { kind: 'sessions' });
    assert.strictEqual(cached.builtAt, built.builtAt, 'the second load is the cache');
    assert.deepStrictEqual(cached.notes, built.notes, 'nothing is lost or reshaped by the cache');
    assert.strictEqual(cached.notes[5].bodyLines[0].tokens, cached.notes[5].descTokens, 'one token array, as when built');
    const r = notes.query(cached, 'arena sizing shard group 7');
    assert.ok(r.hits.length > 0 && r.hits[0].excerpt.startsWith('outcome:'));
  } finally {
    fs.rmSync(sdir, { recursive: true, force: true });
  }
});

test('a session file longer than the read cap is read from its end, with true line numbers', () => {
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-sesstail-'));
  freshCache();
  try {
    const bullets = Array.from({ length: 1300 }, (_, i) => `- [10:${String(i % 60).padStart(2, '0')}] entry ${i} of the long session with some filler words to pad the line`);
    bullets.push('- [23:59] newest entry mentions the quetzal exporter');
    sessionFile(sdir, 'long', bullets, ['name: long-run', 'outcome: settled the exporter format']);
    const file = path.join(sdir, 'long.md');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.length > 100 * 1024, `${text.length} bytes`);
    const lines = text.split('\n');
    const index = notes.loadIndex(sdir, { kind: 'sessions' });
    const newest = index.notes.find((n) => n.bodyLines[0].text.includes('quetzal'));
    assert.ok(newest, 'the newest line is indexed');
    assert.strictEqual(newest.bodyLines[0].line, lines.findIndex((l) => l.includes('quetzal')) + 1, 'with its true line number');
    assert.strictEqual(newest.title, 'long-run', 'the name comes from the head');
    assert.ok(index.notes.some((n) => n.bodyLines[0].text === 'outcome: settled the exporter format' && n.bodyLines[0].line === 3));
    let lineNotes = 0;
    for (const n of index.notes) {
      const b = n.bodyLines[0];
      if (b.text.startsWith('outcome:')) continue;
      lineNotes++;
      assert.strictEqual(lines[b.line - 1].trim().slice(0, 140), b.text, `line ${b.line} is quoted whole and where it says`);
    }
    assert.strictEqual(lineNotes, 199, 'the newest 199 lines, and the outcome makes 200');
    assert.ok(index.notes.every((n) => n.bodyLines[0].text.startsWith('outcome:') || n.bodyLines[0].line > 1000), 'none of the lines from the start of the file');
    // A file too long to count lines in is skipped, not guessed at.
    freshCache();
    const skipped = notes.loadIndex(sdir, { kind: 'sessions', limits: { maxNoteBytes: 4096, maxTotalBytes: 50000 } });
    assert.strictEqual(skipped.notes.length, 0);
  } finally {
    fs.rmSync(sdir, { recursive: true, force: true });
  }
});

test('the file cap drops the oldest session files, whatever order the directory lists them in', () => {
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-sessorder-'));
  freshCache();
  try {
    // Written in a scrambled order, so neither creation order nor name order is the listing order.
    const names = Array.from({ length: 100 }, (_, i) => `2026-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}-day`);
    for (const i of Array.from({ length: 100 }, (_, k) => (k * 37) % 100)) sessionFile(sdir, names[i], [`- [10:00] work of ${names[i]}`]);
    const { value: index } = withStderr(() => notes.loadIndex(sdir, { kind: 'sessions', limits: { maxFiles: 50 } }));
    const kept = new Set(index.notes.map((n) => n.path));
    assert.strictEqual(kept.size, 50);
    assert.deepStrictEqual([...kept].sort(), names.slice(50).map((n) => `${n}.md`).sort(), 'the 50 newest');
    assert.strictEqual(index.partial, true);
  } finally {
    fs.rmSync(sdir, { recursive: true, force: true });
  }
});

function bulkSessions(sdir, files, lines) {
  for (let f = 0; f < files; f++) {
    const name = `2026-09-${String((f % 28) + 1).padStart(2, '0')}-session-number-${String(f).padStart(3, '0')}`;
    sessionFile(sdir, name, Array.from({ length: lines }, (_, i) => `- [10:${String(i % 60).padStart(2, '0')}] traced the worker${i % 40} allocator to a stale arena in shard ${i}, then rebuilt it with a smaller page size`));
  }
}

test('a session index at its 15,000-note cap still fits the cache', () => {
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-sesscap-cache-'));
  freshCache();
  try {
    bulkSessions(sdir, 100, 200);
    const { value: built } = withStderr(() => notes.loadIndex(sdir, { kind: 'sessions' }));
    assert.strictEqual(built.notes.length, 15000);
    const cf = notes.cacheFile(sdir, 'sessions');
    assert.ok(fs.existsSync(cf), 'the cache is written at the cap');
    assert.ok(fs.statSync(cf).size <= notes.WALK_LIMITS.maxCacheBytes, `cache ${fs.statSync(cf).size} bytes`);
    assert.strictEqual(notes.loadIndex(sdir, { kind: 'sessions' }).builtAt, built.builtAt, 'the next load is the cache');
  } finally {
    fs.rmSync(sdir, { recursive: true, force: true });
  }
});

test('a session cache file of the wrong shape is rebuilt, never trusted or thrown on', () => {
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-sesscorrupt-'));
  freshCache();
  try {
    bulkSessions(sdir, 3, 20);
    const built = notes.loadIndex(sdir, { kind: 'sessions' });
    const cf = notes.cacheFile(sdir, 'sessions');
    const good = fs.readFileSync(cf, 'utf8');
    const broken = {
      'no files': (c) => { delete c.files; c.notes = []; },
      'a null lines array': (c) => { c.files[1].lines = null; },
      'no fileDf': (c) => { delete c.fileDf; },
      'a token that is not a string': (c) => { c.files[0].lines[0][2] = [1, 2]; },
      'tokens that are not an array': (c) => { c.files[2].lines[3][2] = 'arena'; },
      'a line that is not a triple': (c) => { c.files[0].lines[1] = 'not a line'; },
      'a file that is not an object': (c) => { c.files[0] = null; },
      'a fileCount that is not a number': (c) => { c.fileCount = '3'; },
    };
    for (const [what, mutate] of Object.entries(broken)) {
      const c = JSON.parse(good);
      mutate(c);
      const bad = JSON.stringify(c);
      fs.writeFileSync(cf, bad);
      const again = notes.loadIndex(sdir, { kind: 'sessions' });
      assert.notStrictEqual(fs.readFileSync(cf, 'utf8'), bad, `${what}: rebuilt and written back`);
      assert.strictEqual(again.notes.length, built.notes.length, `${what}: whole`);
      assert.ok(notes.query(again, 'worker7').hits.length > 0, `${what}: answers`);
      assert.strictEqual(notes.loadIndex(sdir, { kind: 'sessions' }).builtAt, again.builtAt, `${what}: the rebuilt cache is good again`);
    }
    fs.writeFileSync(cf, '{"truncated": ');
    assert.strictEqual(notes.loadIndex(sdir, { kind: 'sessions' }).notes.length, built.notes.length, 'unparseable JSON');
  } finally {
    fs.rmSync(sdir, { recursive: true, force: true });
  }
});

test('the outcome note counts inside the per-file and per-index caps', () => {
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-outcomecap-'));
  freshCache();
  try {
    sessionFile(sdir, 'busy', Array.from({ length: 300 }, (_, i) => `- [10:00] line ${i + 1} of the busy session`), ['name: busy', 'outcome: settled the busy question']);
    const whole = notes.loadIndex(sdir, { kind: 'sessions' });
    assert.strictEqual(whole.notes.length, 200, 'the outcome and the newest 199 lines');
    assert.ok(whole.notes[0].bodyLines[0].text.startsWith('outcome:'));
    assert.ok(whole.notes.some((n) => n.bodyLines[0].text.includes('line 300 of')));
    assert.ok(!whole.notes.some((n) => n.bodyLines[0].text.includes('line 101 of')));
    freshCache();
    const { value: capped } = withStderr(() => notes.loadIndex(sdir, { kind: 'sessions', limits: { maxSessionNotes: 120 } }));
    assert.strictEqual(capped.notes.length, 120, 'never more than the index cap');
    assert.ok(capped.notes[0].bodyLines[0].text.startsWith('outcome:') && capped.notes.some((n) => n.bodyLines[0].text.includes('line 300 of')));
  } finally {
    fs.rmSync(sdir, { recursive: true, force: true });
  }
});

test('the tail of a session file just over the cap never starts inside its frontmatter', () => {
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-sessfm-'));
  freshCache();
  try {
    const cap = notes.WALK_LIMITS.maxNoteBytes;
    const fm = ['name: listy', 'tags:', '- alpha-tag', '- beta-tag', 'owners:', '- first-owner', 'outcome: shipped the list handling'];
    const bullets = [];
    const build = () => ['---', ...fm, 'date: 2026-09-01', '---', '', '# listy', '', ...bullets, ''].join('\n');
    // Long lines, so the tail holds fewer than the 200 notes a file may keep and the oldest are not cut anyway.
    while (build().length < cap - 550) bullets.push(`- [10:00] entry ${bullets.length} of the listy session ${'and some padding '.repeat(25)}`);
    // Pad the last line so the whole file is a few bytes over the cap: the tail window then starts inside the frontmatter.
    bullets.push(`- [23:59] final entry ${'x'.repeat(Math.max(0, cap + 12 - build().length - 22))}`);
    fs.writeFileSync(path.join(sdir, 'listy.md'), build());
    const text = fs.readFileSync(path.join(sdir, 'listy.md'), 'utf8');
    assert.ok(text.length > cap && text.length < cap + 40, `${text.length} bytes, cap ${cap}`);
    const lines = text.split('\n');
    const index = notes.loadIndex(sdir, { kind: 'sessions' });
    const texts = index.notes.map((n) => n.bodyLines[0].text);
    assert.deepStrictEqual(texts.filter((t) => /tag|owner/.test(t)), [], 'list items of the frontmatter are not notes');
    assert.ok(texts.some((t) => t.startsWith('outcome: shipped')), 'the outcome still comes from the head');
    assert.ok(texts.some((t) => t.startsWith('- [23:59] final entry')));
    for (const n of index.notes) {
      const b = n.bodyLines[0];
      if (!b.text.startsWith('outcome:')) assert.strictEqual(lines[b.line - 1].trim().slice(0, 140), b.text, `line ${b.line}`);
    }
    assert.ok(index.notes.every((n) => n.bodyLines[0].line >= 9 || n.bodyLines[0].text.startsWith('outcome:')), 'none from the frontmatter');
  } finally {
    fs.rmSync(sdir, { recursive: true, force: true });
  }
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

function withTree(files, fn) {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cov-'));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cov-cache-'));
  const saved = process.env.HANDOFF_NOTES_CACHE;
  process.env.HANDOFF_NOTES_CACHE = cacheDir;
  try {
    for (const [name, lines] of Object.entries(files)) fs.writeFileSync(path.join(tree, name), lines.join('\n'));
    fn(notes.loadIndex(tree));
  } finally {
    if (saved === undefined) delete process.env.HANDOFF_NOTES_CACHE; else process.env.HANDOFF_NOTES_CACHE = saved;
    fs.rmSync(tree, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
}

const COV_FILLER = {
  'f1.md': ['---', 'description: release pipeline', '---', 'Releases go out through the pipeline.', ''],
  'f2.md': ['---', 'description: snapshot schedule', '---', 'Snapshots run every six hours.', ''],
  'f3.md': ['---', 'description: log format', '---', 'Logs are single-line JSON records.', ''],
};

test('coverage: tokens spread over separate body lines do not cover; all on one line do', () => {
  withTree({
    ...COV_FILLER,
    'spread.md': ['---', 'description: lab log', '---', 'The zephyr came up.', 'Later the quasar flapped.', 'Then the nimbus drained.', ''],
    'single.md': ['---', 'description: lab notes', '---', 'The zephyr quasar nimbus triple failed together.', ''],
  }, (index) => {
    const r = notes.query(index, 'zephyr quasar nimbus', { limit: 10 });
    const by = Object.fromEntries(r.hits.map((h) => [h.path, h]));
    assert.ok(by['spread.md'].coverage < 1, `spread coverage ${by['spread.md'].coverage}`);
    assert.ok(by['spread.md'].matched < 3);
    assert.strictEqual(by['single.md'].coverage, 1);
    assert.strictEqual(by['single.md'].matched, 3);
    assert.strictEqual(r.confidence, 1);
  });
});

test('coverage: title, description and heading matches still count', () => {
  withTree({
    ...COV_FILLER,
    'fields.md': ['---', 'title: Zephyr rollout', 'description: quasar handling', '---', '# Nimbus drain', 'Unrelated body text here.', ''],
  }, (index) => {
    const r = notes.query(index, 'zephyr quasar nimbus', { limit: 10 });
    assert.strictEqual(r.hits[0].path, 'fields.md');
    assert.strictEqual(r.hits[0].coverage, 1);
    assert.strictEqual(r.hits[0].matched, 3);
  });
});

test('coverage: scattered body lines still add to score, so ranking is unchanged', () => {
  withTree({
    ...COV_FILLER,
    'spread.md': ['---', 'description: lab log', '---', 'The zephyr came up.', 'Later the quasar flapped.', 'Then the nimbus drained.', ''],
    'one.md': ['---', 'description: lab notes', '---', 'Only the zephyr was seen.', ''],
    'none.md': ['---', 'description: lab misc', '---', 'Nothing relevant.', ''],
  }, (index) => {
    const r = notes.query(index, 'zephyr quasar nimbus', { limit: 10 });
    assert.deepStrictEqual(r.hits.map((h) => h.path), ['spread.md', 'one.md']);
    assert.ok(r.hits[0].score > r.hits[1].score);
  });
});

fs.rmSync(root, { recursive: true, force: true });
fs.rmSync(cache, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
