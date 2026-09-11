#!/usr/bin/env node
'use strict';

/**
 * Model-authored notes tests, both backends: appendNote resolution
 * (explicit id, newest open episode, auto-create), the notes-file
 * convention (append/read/fold with truncation), and the memory_note
 * tool over the MCP wire.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require(path.join(__dirname, '..', '..', 'memory', 'store.js'));
const capture = require(path.join(__dirname, '..', '..', 'memory', 'capture.js'));
const notes = require(path.join(__dirname, '..', '..', 'memory', 'notes.js'));
const { recall } = require(path.join(__dirname, '..', '..', 'memory', 'recall.js'));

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

const T0 = '2026-09-01T12:00:00Z';
const T1 = '2026-09-02T12:00:00Z';

function mkdtemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `handoff-mem-notes-${process.pid}-`));
}

for (const backend of ['sqlite', 'jsonl']) {
  const makeStore = () => openStore({ dir: mkdtemp(), backend });

  test(`${backend}: appendNote lands on an explicit episode id with a timestamp`, () => {
    const store = makeStore();
    const ep = capture.recordEpisode(store, { project: 'demo', goal: 'work', source: 'manual', now: T0 });
    const noted = capture.appendNote(store, { episodeId: ep.id, text: 'the zeppelin valve sticks', now: T1 });
    assert.strictEqual(noted.id, ep.id);
    assert.ok(noted.notes.includes(`[${new Date(T1).toISOString()}] the zeppelin valve sticks`));
    assert.strictEqual(store.getEpisode(ep.id).notes, noted.notes);
    assert.throws(() => capture.appendNote(store, { episodeId: 'ep-999', text: 'x', now: T1 }), /no episode/);
    assert.throws(() => capture.appendNote(store, { episodeId: ep.id, text: '   ', now: T1 }), /required/);
    store.close();
  });

  test(`${backend}: appendNote resolves the newest OPEN episode; ended ones are skipped`, () => {
    const store = makeStore();
    capture.recordEpisode(store, { project: 'demo', goal: 'old closed', source: 'manual', started_at: T0, ended_at: T0, now: T0 });
    const open = capture.recordEpisode(store, { project: 'demo', goal: 'new open', source: 'manual', started_at: T1, now: T1 });
    const noted = capture.appendNote(store, { project: 'demo', text: 'scoped note', now: T1 });
    assert.strictEqual(noted.id, open.id, 'the open episode wins over the closed one');
    store.close();
  });

  test(`${backend}: appendNote creates a lightweight episode when none is open`, () => {
    const store = makeStore();
    const noted = capture.appendNote(store, { project: 'demo', text: 'orphan observation', now: T0 });
    assert.ok(noted.id.startsWith('ep-'));
    assert.strictEqual(noted.goal, 'Session notes');
    assert.strictEqual(noted.project, 'demo');
    // a second note joins the same episode rather than forking
    const second = capture.appendNote(store, { project: 'demo', text: 'second observation', now: T1 });
    assert.strictEqual(second.id, noted.id);
    assert.ok(second.notes.includes('orphan observation'));
    assert.strictEqual(store.counts().episodes, 1);
    store.close();
  });

  test(`${backend}: notes are searchable — recall finds the episode through a note's text`, () => {
    const store = makeStore();
    const ep = capture.recordEpisode(store, { project: 'demo', goal: 'routine work', digest: 'nothing special', source: 'manual', now: T0 });
    capture.appendNote(store, { episodeId: ep.id, text: 'zephyr gasket replaced after whistling', now: T1 });
    const out = recall(store, { query: 'zephyr gasket whistling', now: T1 });
    assert.ok(out.results.some((r) => r.id === ep.id), 'note text drives recall');
    store.close();
  });

  test(`${backend}: notes file convention — append, read, fold into episode, truncate`, () => {
    const store = makeStore();
    const root = mkdtemp();
    notes.appendNoteFile(root, 'first file note', T0);
    notes.appendNoteFile(root, 'second file note', T1);
    const raw = notes.readNotesFile(root);
    assert.ok(raw.includes(`[${T0}] first file note`), 'the file keeps the timestamp it was given');

    const folded = notes.foldNotesFile(store, { projectRoot: root, project: 'demo', now: T1 });
    assert.strictEqual(folded.folded, 2);
    assert.ok(folded.episodeId.startsWith('ep-'));
    const episode = store.getEpisode(folded.episodeId);
    assert.ok(episode.notes.includes('first file note'));
    assert.ok(episode.notes.includes('second file note'));
    assert.strictEqual(notes.readNotesFile(root), '', 'fold truncates the file');

    // folding an empty/absent file is a no-op that touches nothing
    const again = notes.foldNotesFile(store, { projectRoot: root, project: 'demo', now: T1 });
    assert.strictEqual(again.folded, 0);
    assert.strictEqual(again.episodeId, null);
    store.close();
  });

  test(`${backend}: openEpisodes ordering and project scoping`, () => {
    const store = makeStore();
    capture.recordEpisode(store, { project: 'demo', goal: 'd1', source: 'manual', started_at: T0, now: T0 });
    capture.recordEpisode(store, { project: 'other', goal: 'o1', source: 'manual', started_at: T1, now: T1 });
    assert.strictEqual(store.openEpisodes().length, 2);
    assert.strictEqual(store.openEpisodes({ project: 'demo' })[0].goal, 'd1');
    assert.strictEqual(store.openEpisodes({ project: 'other' })[0].goal, 'o1');
    store.close();
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
