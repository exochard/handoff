#!/usr/bin/env node
'use strict';

/**
 * Shared storage-contract suite for the memory core: runs the identical
 * interface assertions against stores produced by every backend.
 * tests/memory/store.test.js invokes this twice (sqlite + jsonl) so the
 * two backends cannot drift apart.
 *
 * Each test opens a FRESH throwaway directory unless a test explicitly
 * reopens one, so assertions about counts and ids never see another
 * test's rows. Never touches the real ~/.local/share.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require(path.join(__dirname, '..', '..', 'memory', 'store.js'));

function mkdtemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `handoff-mem-contract-${process.pid}-`));
}

function runStoreContractSuite(label, backend, test) {
  const T0 = '2026-09-01T12:00:00Z';
  const makeStore = (dir) => openStore({ dir: dir || mkdtemp(), backend });

  test(`${label}: init creates a usable store and reports its backend`, () => {
    const store = makeStore();
    assert.strictEqual(store.backend, label);
    assert.strictEqual(store.schemaVersion(), 2);
    assert.deepStrictEqual(store.counts(), {
      episodes: 0, archivedEpisodes: 0, facts: 0, forgottenFacts: 0, supersededFacts: 0,
      patterns: 0, links: 0, playbooks: 0,
    });
    store.close();
  });

  test(`${label}: episode insert/get/delete round-trip; delete is real`, () => {
    const store = makeStore();
    const ep = store.insertEpisode({
      project: 'demo', project_path: '/tmp/demo', branch: 'main',
      started_at: T0, ended_at: T0, goal: 'Ship the thing', outcome: 'shipped',
      digest: 'did the work', source: 'session-end',
    });
    assert.ok(ep.id.startsWith('ep-'));
    const got = store.getEpisode(ep.id);
    assert.strictEqual(got.goal, 'Ship the thing');
    assert.strictEqual(got.source, 'session-end');
    const deleted = store.deleteEpisode(ep.id);
    assert.strictEqual(deleted.id, ep.id);
    assert.strictEqual(store.getEpisode(ep.id), null);
    assert.strictEqual(store.deleteEpisode(ep.id), null);
    assert.strictEqual(store.counts().episodes, 0);
    store.close();
  });

  test(`${label}: episode insert rejects bad source enum`, () => {
    const store = makeStore();
    assert.throws(
      () => store.insertEpisode({ project: 'demo', started_at: T0, goal: 'g', source: 'bogus' }),
      /source/
    );
    store.close();
  });

  test(`${label}: fact insert/get; findFacts matches subject case-insensitively and project exactly`, () => {
    const store = makeStore();
    const fact = store.insertFact({
      project: null, kind: 'decision', subject: 'Store backend', content: 'SQLite over JSONL',
      confidence: 0.9, created_at: T0, last_confirmed_at: T0,
    });
    assert.ok(fact.id.startsWith('fact-'));
    assert.strictEqual(fact.forgotten, false);
    assert.strictEqual(store.getFact(fact.id).kind, 'decision');

    // case-insensitive subject, null project = global only
    assert.strictEqual(store.findFacts({ subject: 'store BACKEND' }).length, 1);
    assert.strictEqual(store.findFacts({ subject: 'Store backend', project: null }).length, 1);
    assert.strictEqual(store.findFacts({ subject: 'Store backend', project: 'other' }).length, 0);

    // a scoped fact with the same subject does not collide with the global one
    store.insertFact({
      project: 'demo', kind: 'fact', subject: 'Store backend', content: 'scoped copy',
      confidence: 0.5, created_at: T0, last_confirmed_at: T0,
    });
    assert.strictEqual(store.findFacts({ subject: 'Store backend' }).length, 1);
    assert.strictEqual(store.findFacts({ subject: 'Store backend', project: 'demo' }).length, 1);
    store.close();
  });

  test(`${label}: fact insert rejects bad kind and out-of-range confidence`, () => {
    const store = makeStore();
    assert.throws(
      () => store.insertFact({ subject: 's', content: 'c', kind: 'opinion', created_at: T0 }),
      /kind/
    );
    assert.throws(
      () => store.insertFact({ subject: 's', content: 'c', confidence: 1.5, created_at: T0 }),
      /confidence/
    );
    store.close();
  });

  test(`${label}: updateFact patches last_confirmed_at and forgotten; null for unknown id`, () => {
    const store = makeStore();
    const fact = store.insertFact({ subject: 's', content: 'c', created_at: T0 });
    const confirmed = store.updateFact(fact.id, { last_confirmed_at: '2026-09-05T00:00:00Z' });
    assert.strictEqual(confirmed.last_confirmed_at, '2026-09-05T00:00:00Z');
    assert.strictEqual(confirmed.forgotten, false);
    const tombstoned = store.updateFact(fact.id, { forgotten: true });
    assert.strictEqual(tombstoned.forgotten, true);
    assert.strictEqual(store.updateFact('fact-999', { forgotten: true }), null);
    store.close();
  });

  test(`${label}: pattern insert, fingerprint lookup, update, real delete`, () => {
    const store = makeStore();
    const pat = store.insertPattern({
      project: 'demo', fingerprint: 'fp-1', kind: 'avoid', content: 'Never force-push main',
      success_count: 0, fail_count: 3, last_seen_at: T0, confidence: 0,
    });
    assert.ok(pat.id.startsWith('pat-'));
    assert.strictEqual(store.getPatternByFingerprint('fp-1').id, pat.id);
    const updated = store.updatePattern(pat.id, { fail_count: 4, confidence: 0.1 });
    assert.strictEqual(updated.fail_count, 4);
    const deleted = store.deletePattern(pat.id);
    assert.strictEqual(deleted.id, pat.id);
    assert.strictEqual(store.getPattern(pat.id), null);
    assert.strictEqual(store.getPatternByFingerprint('fp-1'), null);
    store.close();
  });

  test(`${label}: pattern insert rejects bad kind`, () => {
    const store = makeStore();
    assert.throws(
      () => store.insertPattern({ fingerprint: 'fp', content: 'c', kind: 'maybe', last_seen_at: T0 }),
      /kind/
    );
    store.close();
  });

  test(`${label}: searchTokens ranks documents matching every query token first`, () => {
    const store = makeStore();
    const full = store.insertFact({ subject: 'Alpha beta', content: 'gamma delta everything', created_at: T0, last_confirmed_at: T0 });
    store.insertFact({ subject: 'Alpha', content: 'beta unrelated', created_at: T0, last_confirmed_at: T0 });
    store.insertFact({ subject: 'Nothing', content: 'else entirely', created_at: T0, last_confirmed_at: T0 });

    const hits = store.searchTokens({ tokens: ['alpha', 'beta', 'gamma'], cap: 10 });
    assert.ok(hits.length >= 2, `expected at least 2 hits, got ${hits.length}`);
    assert.strictEqual(hits[0].id, full.id);
    for (const hit of hits) {
      assert.ok(hit.score > 0 && hit.score <= 1, `score ${hit.score} outside (0,1]`);
    }
    // token with no matches yields nothing
    assert.deepStrictEqual(store.searchTokens({ tokens: ['nonexistenttoken'], cap: 10 }), []);
    store.close();
  });

  test(`${label}: searchTokens filters by project and kinds`, () => {
    const store = makeStore();
    store.insertFact({ project: 'demo', subject: 'Scoped token', content: 'matchme', created_at: T0, last_confirmed_at: T0 });
    store.insertFact({ project: 'other', subject: 'Other token', content: 'matchme', created_at: T0, last_confirmed_at: T0 });
    store.insertEpisode({ project: 'demo', started_at: T0, goal: 'matchme goal', source: 'manual' });

    const demoOnly = store.searchTokens({ tokens: ['matchme'], project: 'demo', cap: 10 });
    assert.ok(demoOnly.length >= 1);
    assert.ok(demoOnly.every((h) => {
      const row = h.kind === 'fact' ? store.getFact(h.id) : store.getEpisode(h.id);
      return row.project === 'demo';
    }));
    const factsOnly = store.searchTokens({ tokens: ['matchme'], kinds: ['fact'], cap: 10 });
    assert.ok(factsOnly.length >= 1);
    assert.ok(factsOnly.every((h) => h.kind === 'fact'));
    store.close();
  });

  test(`${label}: counts track forgotten and superseded facts`, () => {
    const store = makeStore();
    const a = store.insertFact({ subject: 'Chain', content: 'v1', created_at: T0 });
    const b = store.insertFact({ subject: 'Chain', content: 'v2', created_at: T0, supersedes_id: a.id });
    store.updateFact(b.id, { forgotten: true });
    const counts = store.counts();
    assert.strictEqual(counts.facts, 2);
    assert.strictEqual(counts.forgottenFacts, 1);
    assert.strictEqual(counts.supersededFacts, 1);
    store.close();
  });

  test(`${label}: findEpisodes matches project+goal exactly (migrator idempotency lookup)`, () => {
    const store = makeStore();
    store.insertEpisode({ project: 'demo', started_at: T0, goal: 'Ship it', source: 'manual' });
    store.insertEpisode({ project: 'demo', started_at: T0, goal: 'Ship it later', source: 'manual' });
    const hits = store.findEpisodes({ project: 'demo', goal: 'Ship it' });
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(store.findEpisodes({ project: 'other', goal: 'Ship it' }).length, 0);
    store.close();
  });

  test(`${label}: openEpisodes returns only unended episodes, newest first, project-scopable`, () => {
    const store = makeStore();
    store.insertEpisode({ project: 'demo', started_at: T0, goal: 'closed', source: 'manual', ended_at: T0 });
    store.insertEpisode({ project: 'demo', started_at: '2026-09-01T10:00:00Z', goal: 'open-a', source: 'manual' });
    store.insertEpisode({ project: 'demo', started_at: '2026-09-01T11:00:00Z', goal: 'open-b', source: 'manual' });
    store.insertEpisode({ project: 'other', started_at: '2026-09-01T12:00:00Z', goal: 'open-other', source: 'manual' });
    assert.deepStrictEqual(store.openEpisodes({ project: 'demo' }).map((e) => e.goal), ['open-b', 'open-a']);
    assert.strictEqual(store.openEpisodes().length, 3);
    store.close();
  });

  test(`${label}: reopening a persisted store keeps rows and keeps ids monotonic`, () => {
    const dir = mkdtemp();
    const first = makeStore(dir);
    const fact = first.insertFact({ subject: 'Reopen probe', content: 'id continuity', created_at: T0 });
    first.close();

    const second = makeStore(dir);
    const reread = second.getFact(fact.id);
    assert.ok(reread, 'fact written before close must survive reopen');
    assert.strictEqual(reread.subject, 'Reopen probe');
    const after = second.insertFact({ subject: 'Reopen probe 2', content: 'after reopen', created_at: T0 });
    assert.notStrictEqual(after.id, fact.id);
    second.close();
  });

  test(`${label}: facts are bi-temporal: valid_from defaults to created_at, valid_to closes`, () => {
    const store = makeStore();
    const fact = store.insertFact({ subject: 'Temporal', content: 'bounds', created_at: T0 });
    assert.strictEqual(fact.valid_from, T0);
    assert.strictEqual(fact.valid_to, null);
    const closed = store.updateFact(fact.id, { valid_to: '2026-09-05T00:00:00Z' });
    assert.strictEqual(closed.valid_to, '2026-09-05T00:00:00Z');
    const explicit = store.insertFact({
      subject: 'Temporal 2', content: 'explicit bounds', created_at: T0,
      valid_from: '2026-08-01T00:00:00Z',
    });
    assert.strictEqual(explicit.valid_from, '2026-08-01T00:00:00Z');
    store.close();
  });

  test(`${label}: episodes carry notes; appendEpisodeNote accumulates timestamped lines`, () => {
    const store = makeStore();
    const ep = store.insertEpisode({ project: 'demo', started_at: T0, goal: 'g', source: 'manual' });
    assert.strictEqual(ep.notes, '');
    const noted = store.appendEpisodeNote(ep.id, 'first note', T0);
    assert.ok(noted.notes.includes(`[${T0}] first note`));
    const twice = store.appendEpisodeNote(ep.id, 'second note', T0);
    assert.ok(twice.notes.includes('first note'));
    assert.ok(twice.notes.includes('second note'));
    assert.strictEqual(store.appendEpisodeNote('ep-999', 'x', T0), null);
    store.close();
  });

  test(`${label}: archiveEpisode moves out of live set; listArchivedEpisodes shows it`, () => {
    const store = makeStore();
    const ep = store.insertEpisode({ project: 'demo', started_at: T0, goal: 'archive me', source: 'manual' });
    const archived = store.archiveEpisode(ep.id, T0);
    assert.strictEqual(archived.id, ep.id);
    assert.strictEqual(store.getEpisode(ep.id), null);
    assert.strictEqual(store.counts().episodes, 0);
    assert.strictEqual(store.counts().archivedEpisodes, 1);
    const listed = store.listArchivedEpisodes();
    assert.strictEqual(listed.length, 1);
    assert.strictEqual(listed[0].id, ep.id);
    assert.strictEqual(store.archiveEpisode('ep-999', T0), null);
    store.close();
  });

  test(`${label}: links round-trip with kind validation and bidirectional lookup`, () => {
    const store = makeStore();
    const a = store.insertFact({ subject: 'Link A', content: 'alpha', created_at: T0 });
    const b = store.insertFact({ subject: 'Link B', content: 'beta', created_at: T0 });
    const link = store.insertLink({
      from_kind: 'fact', from_id: a.id, to_kind: 'fact', to_id: b.id,
      kind: 'curated', strength: 0.9, created_at: T0,
    });
    assert.ok(link.id.startsWith('link-'));
    assert.strictEqual(store.getLink(a.id, b.id, 'curated').id, link.id);
    // traversal is symmetric: b sees the link back to a
    const forB = store.getLinksFor(b.id);
    assert.strictEqual(forB.length, 1);
    assert.strictEqual(forB[0].id, link.id);
    assert.strictEqual(store.getLinksFor(a.id, { minStrength: 0.95 }).length, 0);
    assert.throws(
      () => store.insertLink({ from_kind: 'fact', from_id: a.id, to_kind: 'fact', to_id: b.id, kind: 'bogus', created_at: T0 }),
      /kind/
    );
    assert.throws(
      () => store.insertLink({ from_kind: 'fact', from_id: a.id, to_kind: 'fact', to_id: a.id, kind: 'curated', created_at: T0 }),
      /differ/
    );
    store.close();
  });

  test(`${label}: updateLink adjusts strength`, () => {
    const store = makeStore();
    const a = store.insertFact({ subject: 'S', content: 'c', created_at: T0 });
    const b = store.insertFact({ subject: 'S2', content: 'c2', created_at: T0 });
    const link = store.insertLink({
      from_kind: 'fact', from_id: a.id, to_kind: 'fact', to_id: b.id, kind: 'co-occurs', created_at: T0,
    });
    const updated = store.updateLink(link.id, { strength: 0.7 });
    assert.strictEqual(updated.strength, 0.7);
    assert.strictEqual(store.updateLink('link-999', { strength: 0.1 }), null);
    store.close();
  });

  test(`${label}: playbooks round-trip with status filters and pattern lookup`, () => {
    const store = makeStore();
    const pat = store.insertPattern({
      fingerprint: 'fp-pb', kind: 'worked', content: 'run the checks',
      success_count: 3, fail_count: 0, last_seen_at: T0, confidence: 1,
      verify_command: 'test -f package.json',
    });
    assert.strictEqual(pat.verify_command, 'test -f package.json');
    const pb = store.insertPlaybook({
      name: 'Run the checks', project: 'demo', steps: 'run the checks',
      verify_command: 'test -f package.json', status: 'candidate',
      created_from_pattern_id: pat.id, created_at: T0,
    });
    assert.ok(pb.id.startsWith('pb-'));
    assert.strictEqual(store.getPlaybook(pb.id).name, 'Run the checks');
    assert.strictEqual(store.getPlaybookByPattern(pat.id).id, pb.id);
    const promoted = store.updatePlaybook(pb.id, { status: 'verified', success_count: 1, last_applied_at: T0 });
    assert.strictEqual(promoted.status, 'verified');
    assert.deepStrictEqual(store.listPlaybooks({ status: 'verified' }).map((p) => p.id), [pb.id]);
    assert.deepStrictEqual(store.listPlaybooks({ project: 'other' }), []);
    assert.throws(() => store.insertPlaybook({ name: 'x', steps: 'y', status: 'bogus', created_at: T0 }), /status/);
    store.close();
  });

  test(`${label}: allSearchTexts returns the full corpus for link seeding`, () => {
    const store = makeStore();
    store.insertFact({ subject: 'Corpus', content: 'alpha beta', created_at: T0 });
    store.insertEpisode({ project: 'demo', started_at: T0, goal: 'corpus episode', source: 'manual' });
    const texts = store.allSearchTexts();
    assert.strictEqual(texts.length, 2);
    assert.ok(texts.every((t) => typeof t.text === 'string' && t.text.length > 0));
    const factText = texts.find((t) => t.kind === 'fact');
    assert.strictEqual(factText.forgotten, false);
    store.close();
  });
}

module.exports = { runStoreContractSuite };
