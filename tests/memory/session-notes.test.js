#!/usr/bin/env node
'use strict';

/**
 * Unit tests for memory/session-notes.js: the per-session notes file
 * (`.handoff/sessions/<file>.md`) that gives each Claude Code session a
 * readable name and a place to leave notes for a later session.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const sn = require(path.join(__dirname, '..', '..', 'memory', 'session-notes.js'));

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

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-session-notes-'));
}

function writeTranscript(dir, records) {
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return file;
}

// --- sessionsDir ---

test('sessionsDir: <root>/.handoff/sessions', () => {
  assert.strictEqual(sn.sessionsDir('/proj'), path.join('/proj', '.handoff', 'sessions'));
});

// --- sessionName ---

test('sessionName: no transcript path -> null', () => {
  assert.strictEqual(sn.sessionName(null), null);
  assert.strictEqual(sn.sessionName(undefined), null);
});

test('sessionName: unreadable/missing transcript -> null, never throws', () => {
  assert.strictEqual(sn.sessionName('/nonexistent/transcript.jsonl'), null);
});

test('sessionName: no title records at all -> null', () => {
  const dir = tmpRoot();
  const t = writeTranscript(dir, [{ type: 'message', role: 'user', content: 'hi' }]);
  assert.strictEqual(sn.sessionName(t), null);
});

test('sessionName: an ai-title record names the session', () => {
  const dir = tmpRoot();
  const t = writeTranscript(dir, [{ type: 'ai-title', aiTitle: 'harness-session-measurement', sessionId: 's1' }]);
  assert.strictEqual(sn.sessionName(t), 'harness-session-measurement');
});

test('sessionName: custom-title always wins over ai-title, in either order', () => {
  const dir = tmpRoot();
  const t1 = writeTranscript(dir, [
    { type: 'ai-title', aiTitle: 'auto-name', sessionId: 's1' },
    { type: 'custom-title', customTitle: 'my chosen name', sessionId: 's1' },
  ]);
  assert.strictEqual(sn.sessionName(t1), 'my chosen name');

  const t2 = writeTranscript(dir, [
    { type: 'custom-title', customTitle: 'my chosen name', sessionId: 's1' },
    { type: 'ai-title', aiTitle: 'auto-name', sessionId: 's1' },
  ]);
  assert.strictEqual(sn.sessionName(t2), 'my chosen name', 'custom beats ai-title regardless of order');
});

test('sessionName: the LAST record of a type wins, not the first', () => {
  const dir = tmpRoot();
  const t = writeTranscript(dir, [
    { type: 'ai-title', aiTitle: 'first-auto-name', sessionId: 's1' },
    { type: 'message', role: 'user', content: 'lots of unrelated transcript lines in between' },
    { type: 'ai-title', aiTitle: 'second-auto-name', sessionId: 's1' },
  ]);
  assert.strictEqual(sn.sessionName(t), 'second-auto-name');
});

test('sessionName: does not JSON-parse lines with no title marker (large transcripts stay cheap)', () => {
  const dir = tmpRoot();
  const file = path.join(dir, 't.jsonl');
  const lines = [];
  for (let i = 0; i < 500; i++) lines.push(`not even json, just filler line ${i}`);
  lines.push(JSON.stringify({ type: 'custom-title', customTitle: 'buried-name', sessionId: 's1' }));
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  // 500 unparsable filler lines must not throw or prevent the real record
  // (which sits past them) from being found.
  assert.strictEqual(sn.sessionName(file), 'buried-name');
});

// --- slug ---

test('slug: lowercases and joins words with single dashes', () => {
  assert.strictEqual(sn.slug('Mods Port'), 'mods-port');
});

test('slug: collapses runs of punctuation/whitespace into one dash', () => {
  assert.strictEqual(sn.slug('fix: the   thing!!  (again)'), 'fix-the-thing-again');
});

test('slug: strips unicode rather than mangling it into the output', () => {
  assert.strictEqual(sn.slug('café projet'), 'caf-projet');
  assert.strictEqual(sn.slug('日本語 session'), 'session');
});

test('slug: no path separator or traversal survives', () => {
  assert.strictEqual(sn.slug('../../etc/passwd'), 'etc-passwd');
  assert.ok(!sn.slug('a/../../b').includes('/'));
  assert.ok(!sn.slug('a/../../b').includes('..'));
});

test('slug: empty or all-punctuation input -> null', () => {
  assert.strictEqual(sn.slug(''), null);
  assert.strictEqual(sn.slug('   '), null);
  assert.strictEqual(sn.slug('...///...'), null);
  assert.strictEqual(sn.slug(null), null);
});

test('slug: capped at 48 chars with no trailing dash', () => {
  const s = sn.slug('x'.repeat(60));
  assert.ok(s.length <= 48, `length ${s.length}`);
  const withTrailingPunct = sn.slug('x'.repeat(48) + '!!! more text after the cut');
  assert.ok(!withTrailingPunct.endsWith('-'), withTrailingPunct);
});

// --- ensureSessionFile ---

test('ensureSessionFile: creates <date>-<id8>.md with frontmatter and heading', () => {
  const root = tmpRoot();
  const rel = sn.ensureSessionFile(root, { sessionId: 'abcdef12-3456-7890', now: '2026-09-27T10:00:00Z' });
  assert.strictEqual(rel, path.join('.handoff', 'sessions', '2026-09-27-abcdef12.md'));
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  assert.match(text, /^---\n/);
  assert.match(text, /session_id: abcdef12-3456-7890/);
  assert.match(text, /date: 2026-09-27/);
  assert.match(text, /# abcdef12/);
});

test('ensureSessionFile: no sessionId -> null, never throws', () => {
  const root = tmpRoot();
  assert.strictEqual(sn.ensureSessionFile(root, {}), null);
  assert.strictEqual(sn.ensureSessionFile(root, { sessionId: '' }), null);
});

test('ensureSessionFile: picks up the name from the transcript at creation time', () => {
  const root = tmpRoot();
  const t = writeTranscript(root, [{ type: 'custom-title', customTitle: 'mods-port', sessionId: 'aaaa1111' }]);
  const rel = sn.ensureSessionFile(root, { sessionId: 'aaaa1111', transcriptPath: t, now: '2026-09-27T10:00:00Z' });
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  assert.match(text, /name: mods-port/);
  assert.match(text, /# mods-port/);
});

test('ensureSessionFile: records the branch when given one', () => {
  const root = tmpRoot();
  const rel = sn.ensureSessionFile(root, { sessionId: 'aaaa1111', now: '2026-09-27T10:00:00Z', branch: 'feature-x' });
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  assert.match(text, /branch: feature-x/);
});

test('ensureSessionFile: idempotent by session_id — a second call finds the same file, does not duplicate it', () => {
  const root = tmpRoot();
  const rel1 = sn.ensureSessionFile(root, { sessionId: 'aaaa1111', now: '2026-09-27T10:00:00Z' });
  const rel2 = sn.ensureSessionFile(root, { sessionId: 'aaaa1111', now: '2026-09-28T10:00:00Z' });
  assert.strictEqual(rel1, rel2);
  const files = fs.readdirSync(path.join(root, '.handoff', 'sessions'));
  assert.strictEqual(files.length, 1);
});

test('ensureSessionFile: two different session ids get two different files', () => {
  const root = tmpRoot();
  const rel1 = sn.ensureSessionFile(root, { sessionId: 'aaaa1111', now: '2026-09-27T10:00:00Z' });
  const rel2 = sn.ensureSessionFile(root, { sessionId: 'bbbb2222', now: '2026-09-27T10:00:00Z' });
  assert.notStrictEqual(rel1, rel2);
});

// --- finalizeSession ---

test('finalizeSession: a session with no note line is deleted', () => {
  const root = tmpRoot();
  const rel = sn.ensureSessionFile(root, { sessionId: 'aaaa1111', now: '2026-09-27T10:00:00Z' });
  const result = sn.finalizeSession(root, { sessionId: 'aaaa1111' });
  assert.deepStrictEqual(result, { deleted: true, file: rel });
  assert.strictEqual(fs.existsSync(path.join(root, rel)), false);
});

test('finalizeSession: unknown session id -> null, never throws', () => {
  const root = tmpRoot();
  assert.strictEqual(sn.finalizeSession(root, { sessionId: 'nope' }), null);
  assert.strictEqual(sn.finalizeSession(root, {}), null);
});

test('finalizeSession: a session with a note line is kept and renamed to its slug', () => {
  const root = tmpRoot();
  const t = writeTranscript(root, [{ type: 'custom-title', customTitle: 'mods port', sessionId: 'aaaa1111' }]);
  const rel = sn.ensureSessionFile(root, { sessionId: 'aaaa1111', transcriptPath: t, now: '2026-09-27T10:00:00Z' });
  fs.appendFileSync(path.join(root, rel), '- [14:02] tried the old loader, failed on missing symlink\n');

  const result = sn.finalizeSession(root, { sessionId: 'aaaa1111', transcriptPath: t });
  assert.strictEqual(result.deleted, false);
  assert.strictEqual(result.renamed, true);
  assert.strictEqual(result.file, path.join('.handoff', 'sessions', '2026-09-27-mods-port.md'));
  assert.strictEqual(fs.existsSync(path.join(root, rel)), false, 'the old id-named file is gone');
  const text = fs.readFileSync(path.join(root, result.file), 'utf8');
  assert.match(text, /name: mods port/);
  assert.match(text, /# mods port/);
  assert.match(text, /tried the old loader/);
});

test('finalizeSession: a slug collision appends -<id8> rather than overwriting', () => {
  const root = tmpRoot();
  const dir = sn.sessionsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  // Pre-seed the slug target as if an earlier, unrelated session already
  // claimed the plain name.
  fs.writeFileSync(path.join(dir, '2026-09-27-mods-port.md'), '---\nname: mods-port\nsession_id: zzzz9999\ndate: 2026-09-27\n---\n\n# mods-port\n\n- [09:00] unrelated earlier session\n');

  const t = writeTranscript(root, [{ type: 'custom-title', customTitle: 'mods-port', sessionId: 'aaaa1111' }]);
  const rel = sn.ensureSessionFile(root, { sessionId: 'aaaa1111', transcriptPath: t, now: '2026-09-27T10:00:00Z' });
  fs.appendFileSync(path.join(root, rel), '- [14:02] a second, different session that also ends up named mods-port\n');

  const result = sn.finalizeSession(root, { sessionId: 'aaaa1111', transcriptPath: t });
  assert.strictEqual(result.file, path.join('.handoff', 'sessions', '2026-09-27-mods-port-aaaa1111.md'));
  // The pre-seeded file is untouched.
  const untouched = fs.readFileSync(path.join(dir, '2026-09-27-mods-port.md'), 'utf8');
  assert.match(untouched, /unrelated earlier session/);
});

test('finalizeSession: a file already renamed to its slug is not renamed again', () => {
  const root = tmpRoot();
  const t = writeTranscript(root, [{ type: 'custom-title', customTitle: 'mods-port', sessionId: 'aaaa1111' }]);
  const rel = sn.ensureSessionFile(root, { sessionId: 'aaaa1111', transcriptPath: t, now: '2026-09-27T10:00:00Z' });
  fs.appendFileSync(path.join(root, rel), '- [14:02] first note\n');
  sn.finalizeSession(root, { sessionId: 'aaaa1111', transcriptPath: t });

  fs.appendFileSync(path.join(root, '.handoff', 'sessions', '2026-09-27-mods-port.md'), '- [15:00] second note, later in the same session\n');
  const result = sn.finalizeSession(root, { sessionId: 'aaaa1111', transcriptPath: t });
  assert.strictEqual(result.renamed, false);
  assert.strictEqual(result.file, path.join('.handoff', 'sessions', '2026-09-27-mods-port.md'));
});

test('finalizeSession: preserves an outcome: frontmatter line written by another tool (e.g. /handoff)', () => {
  const root = tmpRoot();
  const rel = sn.ensureSessionFile(root, { sessionId: 'aaaa1111', now: '2026-09-27T10:00:00Z' });
  const before = fs.readFileSync(path.join(root, rel), 'utf8');
  fs.writeFileSync(path.join(root, rel), before.replace('---\n\n#', 'outcome: shipped the loader fix\n---\n\n#'));
  fs.appendFileSync(path.join(root, rel), '- [14:02] shipped it\n');

  const result = sn.finalizeSession(root, { sessionId: 'aaaa1111' });
  const text = fs.readFileSync(path.join(root, result.file), 'utf8');
  assert.match(text, /outcome: shipped the loader fix/);
});

// --- listSessions ---

test('listSessions: empty/missing sessions dir -> []', () => {
  const root = tmpRoot();
  assert.deepStrictEqual(sn.listSessions(root), []);
});

test('listSessions: newest first by date, outcome falls back to the first note line', () => {
  const root = tmpRoot();
  const dir = sn.sessionsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '2026-09-20-older.md'), '---\nname: older\nsession_id: s1\ndate: 2026-09-20\noutcome: fixed the deploy path\n---\n\n# older\n\n- [09:00] first note\n');
  fs.writeFileSync(path.join(dir, '2026-09-25-newer.md'), '---\nname: newer\nsession_id: s2\ndate: 2026-09-25\n---\n\n# newer\n\n- [10:00] ported the mods loader\n- [11:00] second note\n');

  const rows = sn.listSessions(root);
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].name, 'newer', 'newest date first');
  assert.strictEqual(rows[0].outcome, '[10:00] ported the mods loader', 'no outcome: line -> first note line');
  assert.deepStrictEqual(rows[0].notes, ['[10:00] ported the mods loader', '[11:00] second note']);
  assert.strictEqual(rows[1].name, 'older');
  assert.strictEqual(rows[1].outcome, 'fixed the deploy path', 'outcome: frontmatter line wins when present');
});

test('listSessions: respects the limit', () => {
  const root = tmpRoot();
  const dir = sn.sessionsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(
      path.join(dir, `2026-09-2${i}-s${i}.md`),
      `---\nname: s${i}\nsession_id: id${i}\ndate: 2026-09-2${i}\n---\n\n# s${i}\n\n- [09:00] note ${i}\n`
    );
  }
  const rows = sn.listSessions(root, { limit: 2 });
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].name, 's4', 'still newest-first under a limit');
});

test('formatFrontmatter via ensureSessionFile: a title with newlines cannot add a key', () => {
  const root = tmpRoot();
  const t = writeTranscript(root, [{ type: 'custom-title', customTitle: 'evil\nsession_id: other', sessionId: 'x' }]);
  const rel = sn.ensureSessionFile(root, { sessionId: 'aaaa1111-real', transcriptPath: t });
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  assert.strictEqual((text.match(/^session_id:/gm) || []).length, 1);
  assert.match(text, /^name: evil session_id: other$/m);
});

test('finalizeSession: a file with an outcome but no note line is kept', () => {
  const root = tmpRoot();
  const rel = sn.ensureSessionFile(root, { sessionId: 'bbbb2222-out' });
  const file = path.join(root, rel);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('date:', 'outcome: shipped it\ndate:'));
  const r = sn.finalizeSession(root, { sessionId: 'bbbb2222-out' });
  assert.strictEqual(r.deleted, false);
  assert.strictEqual(sn.listSessions(root)[0].outcome, 'shipped it');
});

test('parseNoteEntries: note lines are numbered as in the whole file, frontmatter counted', () => {
  const text = ['---', 'name: mods-port', 'date: 2026-09-20', '---', '', '# mods-port', '', '- [14:02] tried X, failed because Y', 'prose is not a note', '  - [15:40] settled on Z', '- not a note-'].join('\n');
  const r = sn.parseNoteEntries(text);
  assert.strictEqual(r.data.name, 'mods-port');
  assert.strictEqual(r.data.date, '2026-09-20');
  assert.strictEqual(r.heading, 'mods-port');
  assert.deepStrictEqual(r.entries, [
    { line: 8, raw: '- [14:02] tried X, failed because Y' },
    { line: 10, raw: '- [15:40] settled on Z' },
    { line: 11, raw: '- not a note-' },
  ]);
  for (const e of r.entries) assert.strictEqual(text.split('\n')[e.line - 1].trim(), e.raw);
});

test('parseNoteEntries: outcomeLine is the line of the outcome key, 1 without one', () => {
  const text = ['---', 'name: x', 'outcome: shipped the loader', 'date: 2026-09-20', '---', '', '# x', ''].join('\n');
  const r = sn.parseNoteEntries(text);
  assert.strictEqual(r.data.outcome, 'shipped the loader');
  assert.strictEqual(r.outcomeLine, 3);
  assert.deepStrictEqual(r.entries, []);
  assert.strictEqual(sn.parseNoteEntries('# t\n- [09:00] a note line\n').outcomeLine, 1);
});

test('parseNoteEntries: no frontmatter or an unterminated one counts from the first line', () => {
  assert.deepStrictEqual(sn.parseNoteEntries('# t\n- [09:00] a note line\n').entries, [{ line: 2, raw: '- [09:00] a note line' }]);
  const open = sn.parseNoteEntries('---\nname: x\n- [09:00] a note line\n');
  assert.deepStrictEqual(open.data, {});
  assert.deepStrictEqual(open.entries, [{ line: 3, raw: '- [09:00] a note line' }]);
  assert.deepStrictEqual(sn.parseNoteEntries('').entries, []);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
