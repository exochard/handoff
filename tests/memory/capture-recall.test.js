#!/usr/bin/env node
'use strict';

/**
 * Capture/recall round-trips and policy behavior, run against BOTH storage
 * backends so policy cannot accidentally depend on one backend's quirks:
 * supersession chains, forget tombstones, confirm refresh, FTS/token
 * ranking sanity, decayed-confidence reranking, and provenance labels.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require(path.join(__dirname, '..', '..', 'memory', 'store.js'));
const capture = require(path.join(__dirname, '..', '..', 'memory', 'capture.js'));
const { recall, formatForInjection, HALF_LIFE_DAYS } = require(path.join(__dirname, '..', '..', 'memory', 'recall.js'));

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
const DAY = 24 * 60 * 60 * 1000;

function mkdtemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `handoff-mem-cap-${process.pid}-`));
}

for (const backend of ['sqlite', 'jsonl']) {
  const makeStore = () => {
    const store = openStore({ dir: mkdtemp(), backend });
    return store;
  };

  test(`${backend}: episode capture round-trips through recall with provenance`, () => {
    const store = makeStore();
    capture.recordEpisode(store, {
      project: 'demo', branch: 'main', goal: 'Ship memory core',
      outcome: 'shipped', digest: 'SQLite store with FTS5 ranking',
      source: 'session-end', now: T0,
    });
    const { results } = recall(store, { query: 'SQLite FTS5 ranking', now: T0 });
    assert.ok(results.length >= 1, 'expected the episode back');
    const hit = results.find((r) => r.kind === 'episode');
    assert.ok(hit, 'expected an episode result');
    assert.strictEqual(hit.project, 'demo');
    // capture normalizes timestamps to canonical ISO (millis included)
    assert.strictEqual(hit.learnedAt, new Date(T0).toISOString());
    assert.strictEqual(hit.source, 'session-end');
    store.close();
  });

  test(`${backend}: fact capture → recall round-trip labels kind and project`, () => {
    const store = makeStore();
    capture.recordFact(store, {
      kind: 'decision', project: 'demo', subject: 'Search ranking',
      content: 'Use bm25 via FTS5 in sqlite, token coverage in jsonl', now: T0,
    });
    const { results } = recall(store, { query: 'bm25 token coverage ranking', now: T0 });
    assert.ok(results.length >= 1);
    const hit = results[0];
    assert.strictEqual(hit.kind, 'fact');
    assert.strictEqual(hit.factKind, 'decision');
    assert.strictEqual(hit.title, 'Search ranking');
    assert.strictEqual(hit.project, 'demo');
    store.close();
  });

  test(`${backend}: global fact (project null) is recallable from any project scope`, () => {
    const store = makeStore();
    capture.recordFact(store, {
      kind: 'fact', project: null, subject: 'Global preference',
      content: 'no subagents on config work', now: T0,
    });
    const scoped = recall(store, { query: 'subagents config preference', project: 'other', now: T0 });
    assert.ok(scoped.results.some((r) => r.title === 'Global preference'),
      'global fact should surface even when recalling within another project');
    store.close();
  });

  test(`${backend}: supersession chains never overwrite; recall returns only the latest`, () => {
    const store = makeStore();
    const v1 = capture.recordFact(store, { subject: 'Release date', content: 'September', now: T0 });
    const T1 = new Date(Date.parse(T0) + DAY).toISOString();
    const v2 = capture.recordFact(store, { subject: 'Release date', content: 'October', now: T1 });
    const T2 = new Date(Date.parse(T0) + 2 * DAY).toISOString();
    const v3 = capture.recordFact(store, { subject: 'Release date', content: 'November', now: T2 });

    assert.strictEqual(v1.superseded, null);
    assert.strictEqual(v2.superseded.id, v1.fact.id);
    assert.strictEqual(v2.fact.supersedes_id, v1.fact.id);
    assert.strictEqual(v3.fact.supersedes_id, v2.fact.id);

    // old content intact, chain inspectable
    assert.strictEqual(store.getFact(v1.fact.id).content, 'September');

    const { results } = recall(store, { query: 'release date september october november', now: T2 });
    const live = results.filter((r) => r.kind === 'fact');
    assert.strictEqual(live.length, 1, `expected exactly the latest fact, got ${live.length}`);
    assert.strictEqual(live[0].detail, 'November');
    assert.strictEqual(store.counts().supersededFacts, 2);
    store.close();
  });

  test(`${backend}: forget by id tombstones a fact; recall surfaces it as a tombstone`, () => {
    const store = makeStore();
    const { fact } = capture.recordFact(store, {
      subject: 'Temp token', content: 'rotate-me-soon', now: T0,
    });
    const report = capture.forget(store, { id: fact.id });
    assert.strictEqual(report.forgotten.length, 1);
    assert.strictEqual(store.getFact(fact.id).forgotten, true);
    assert.strictEqual(store.counts().forgottenFacts, 1);

    const { results, tombstones } = recall(store, { query: 'rotate token', now: T0 });
    assert.strictEqual(results.length, 0);
    assert.strictEqual(tombstones.length, 1);
    assert.strictEqual(tombstones[0].forgotten, true);

    const again = capture.forget(store, { id: fact.id });
    assert.strictEqual(again.forgotten.length, 0);
    assert.ok(again.alreadyForgotten, 'second forget reports itself');
    store.close();
  });

  test(`${backend}: forget by subject+project tombstones only the scoped match`, () => {
    const store = makeStore();
    capture.recordFact(store, { subject: 'Deploy window', content: 'global: avoid Fridays', project: null, now: T0 });
    capture.recordFact(store, { subject: 'Deploy window', content: 'demo: any time', project: 'demo', now: T0 });

    const report = capture.forget(store, { subject: 'Deploy window', project: 'demo' });
    assert.strictEqual(report.forgotten.length, 1);

    const stillLive = recall(store, { query: 'deploy window fridays', now: T0 });
    assert.ok(stillLive.results.some((r) => r.title === 'Deploy window'));
    store.close();
  });

  test(`${backend}: confirm refreshes last_confirmed_at and restores decayed confidence`, () => {
    const store = makeStore();
    const old = new Date(Date.parse(T0) - 2 * HALF_LIFE_DAYS * DAY).toISOString();
    const { fact } = capture.recordFact(store, {
      subject: 'Long-lived decision', content: 'SQLite for the store', confidence: 0.8, now: old,
    });
    const stale = recall(store, { query: 'sqlite store decision', now: T0 });
    const staleEff = stale.results[0].effectiveConfidence;
    assert.ok(Math.abs(staleEff - 0.2) < 0.01, `expected ~0.2 after two half-lives, got ${staleEff}`);

    capture.confirm(store, fact.id, T0);
    const fresh = recall(store, { query: 'sqlite store decision', now: T0 });
    assert.strictEqual(fresh.results[0].effectiveConfidence, 0.8);
    store.close();
  });

  test(`${backend}: confirming a forgotten fact throws with guidance`, () => {
    const store = makeStore();
    const { fact } = capture.recordFact(store, { subject: 'Gone', content: 'soon forgotten', now: T0 });
    capture.forget(store, { id: fact.id });
    assert.throws(() => capture.confirm(store, fact.id, T0), /forgotten/);
    store.close();
  });

  test(`${backend}: pattern upsert tallies counts and recomputes confidence`, () => {
    const store = makeStore();
    const first = capture.recordPattern(store, {
      fingerprint: 'tool:bash-shape:rm-rf', kind: 'avoid',
      content: 'rm -rf without path check deletes the wrong tree', success: 0, fail: 1, now: T0,
    });
    assert.strictEqual(first.confidence, 0);

    const T1 = new Date(Date.parse(T0) + DAY).toISOString();
    const second = capture.recordPattern(store, {
      fingerprint: 'tool:bash-shape:rm-rf', kind: 'avoid',
      content: 'rm -rf without path check deletes the wrong tree', success: 0, fail: 1, now: T1,
    });
    assert.strictEqual(second.id, first.id, 'upsert must reuse the fingerprint row');
    assert.strictEqual(second.fail_count, 2);
    assert.strictEqual(second.confidence, 0);
    assert.strictEqual(second.last_seen_at, T1);
    assert.strictEqual(store.counts().patterns, 1);
    store.close();
  });

  test(`${backend}: worked-pattern confidence rises with successes`, () => {
    const store = makeStore();
    const one = capture.recordPattern(store, {
      fingerprint: 'tool:test-shape:frozen-clock', kind: 'worked',
      content: 'freeze the clock in decay tests', success: 1, fail: 0, now: T0,
    });
    assert.strictEqual(one.confidence, 1);
    const T1 = new Date(Date.parse(T0) + DAY).toISOString();
    const two = capture.recordPattern(store, {
      fingerprint: 'tool:test-shape:frozen-clock', kind: 'worked',
      content: 'freeze the clock in decay tests', success: 0, fail: 1, now: T1,
    });
    assert.strictEqual(two.success_count, 1);
    assert.strictEqual(two.fail_count, 1);
    assert.strictEqual(two.confidence, 0.5);
    store.close();
  });

  test(`${backend}: ranking sanity — multi-token match beats single-token match on both backends`, () => {
    const store = makeStore();
    capture.recordFact(store, { subject: 'Coverage scoring', content: 'alpha beta gamma delta', now: T0 });
    capture.recordFact(store, { subject: 'Coverage', content: 'alpha only here', now: T0 });
    const { results } = recall(store, { query: 'alpha beta gamma', now: T0 });
    assert.ok(results.length >= 2, `expected 2 results, got ${results.length}`);
    assert.strictEqual(results[0].detail, 'alpha beta gamma delta');
    store.close();
  });

  test(`${backend}: decayed reranking — a fresh lower-text-match fact can beat a stale one`, () => {
    const store = makeStore();
    const ancient = new Date(Date.parse(T0) - 4 * HALF_LIFE_DAYS * DAY).toISOString();
    // Ancient fact matches 2 of 3 query tokens; fresh fact matches all 3.
    capture.recordFact(store, { subject: 'Auth approach', content: 'token refresh alpha beta', confidence: 0.9, now: ancient });
    capture.recordFact(store, { subject: 'Auth approach two', content: 'token refresh alpha beta gamma', confidence: 0.9, now: T0 });
    const { results } = recall(store, { query: 'token refresh alpha beta gamma', now: T0 });
    assert.strictEqual(results[0].title, 'Auth approach two');
    assert.ok(results[0].effectiveConfidence > results.find((r) => r.title === 'Auth approach').effectiveConfidence);
    store.close();
  });

  test(`${backend}: injection format labels every memory with where/when/confidence`, () => {
    const store = makeStore();
    capture.recordFact(store, { kind: 'decision', project: 'demo', subject: 'Injection format', content: 'label provenance always', now: T0 });
    capture.recordEpisode(store, { project: 'demo', goal: 'Build memory core', source: 'manual', now: T0 });
    const out = recall(store, { query: 'provenance label memory', now: T0 });
    const text = formatForInjection(out);
    assert.ok(text.includes('[memory recall:'), 'expected a recall header');
    assert.ok(text.includes('project: demo'), 'expected project provenance');
    assert.ok(text.includes('learned: 2026-09-01'), 'expected date provenance');
    assert.ok(/confidence: \d+%/.test(text), 'expected confidence provenance');
    assert.ok(text.includes('[decision]'), 'expected kind label');
    store.close();
  });

  test(`${backend}: injection format renders tombstones under an explicit forgotten heading`, () => {
    const store = makeStore();
    const { fact } = capture.recordFact(store, { subject: 'Retired idea', content: 'weekly archive file', now: T0 });
    capture.forget(store, { id: fact.id });
    const out = recall(store, { query: 'weekly archive', now: T0 });
    assert.strictEqual(out.results.length, 0);
    const text = formatForInjection(out);
    assert.ok(text.includes('forgotten at your request'), 'expected the tombstone heading');
    assert.ok(text.includes('Retired idea'));
    store.close();
  });

  test(`${backend}: empty query recalls nothing and formats honestly`, () => {
    const store = makeStore();
    const out = recall(store, { query: '   ', now: T0 });
    assert.deepStrictEqual(out.results, []);
    assert.strictEqual(formatForInjection(out), '[memory recall: no matching memories]');
    store.close();
  });

  test(`${backend}: bi-temporal recall — supersession closes valid_to; as_of returns what was true then`, () => {
    const store = makeStore();
    const t1 = '2026-08-01T12:00:00Z';
    const t2 = '2026-09-01T12:00:00Z';
    const v1 = capture.recordFact(store, { subject: 'Release target', content: 'ship in August', now: t1 });
    const v2 = capture.recordFact(store, { subject: 'Release target', content: 'ship in September', now: t2 });

    // the chain is wired in BOTH directions
    assert.strictEqual(v2.fact.supersedes_id, v1.fact.id);
    assert.strictEqual(store.getFact(v1.fact.id).valid_to, v2.fact.valid_from);

    // now: only the September fact is true
    const nowOut = recall(store, { query: 'release target ship', now: t2 });
    const liveFacts = nowOut.results.filter((r) => r.kind === 'fact');
    assert.strictEqual(liveFacts.length, 1);
    assert.strictEqual(liveFacts[0].detail, 'ship in September');

    // as_of mid-August: the August fact was true then
    const asOfOut = recall(store, { query: 'release target ship', now: t2, as_of: '2026-08-15T00:00:00Z' });
    const thenFacts = asOfOut.results.filter((r) => r.kind === 'fact');
    assert.strictEqual(thenFacts.length, 1, `expected exactly the August fact, got ${JSON.stringify(thenFacts.map((f) => f.detail))}`);
    assert.strictEqual(thenFacts[0].detail, 'ship in August');
    store.close();
  });

  test(`${backend}: as_of supports bare dates (end of that UTC day) and explicit valid_from`, () => {
    const store = makeStore();
    capture.recordFact(store, {
      subject: 'Free tier', content: 'a free tier exists for hobby users',
      now: '2026-08-20T09:00:00Z', valid_from: '2026-06-01T00:00:00Z',
    });
    // true since June, so a bare-date as_of in July sees it
    const july = recall(store, { query: 'free tier hobby', now: T0, as_of: '2026-07-04' });
    assert.strictEqual(july.results.filter((r) => r.kind === 'fact').length, 1);
    // explicit valid_from in the future excludes it from earlier as_of queries
    capture.recordFact(store, {
      subject: 'Billing', content: 'paid plans only from launch',
      now: '2026-08-20T09:00:00Z', valid_from: '2026-09-01T00:00:00Z',
    });
    const august = recall(store, { query: 'billing paid plans', now: T0, as_of: '2026-08-15T00:00:00Z' });
    assert.strictEqual(august.results.filter((r) => r.kind === 'fact').length, 0);
    const september = recall(store, { query: 'billing paid plans', now: T0, as_of: '2026-09-15T00:00:00Z' });
    assert.strictEqual(september.results.filter((r) => r.kind === 'fact').length, 1);
    assert.throws(() => recall(store, { query: 'billing', as_of: 'not a date' }), /as_of/);
    store.close();
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
