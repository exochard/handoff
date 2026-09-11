#!/usr/bin/env node
'use strict';

/**
 * Consolidation engine tests, both backends: each detector
 * (exact/similar duplicates, contradictions, vague-time refs, cap
 * archiving), the safe-apply vs report-only boundary, dry-run purity, and
 * idempotency of the applied operations. Corpus rows use store.insert*
 * directly so capture's supersession policy does not mask the detectors.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require(path.join(__dirname, '..', '..', 'memory', 'store.js'));
const { consolidate } = require(path.join(__dirname, '..', '..', 'memory', 'consolidate.js'));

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
  return fs.mkdtempSync(path.join(os.tmpdir(), `handoff-mem-cons-${process.pid}-`));
}

for (const backend of ['sqlite', 'jsonl']) {
  const makeStore = () => openStore({ dir: mkdtemp(), backend });

  test(`${backend}: exact duplicate facts merge on apply; dry-run and idempotency hold`, () => {
    const store = makeStore();
    store.insertFact({ subject: 'Dup', content: 'identical zeppelin cargo manifest', project: 'demo', created_at: T0 });
    store.insertFact({ subject: 'Dup', content: 'identical zeppelin cargo manifest', project: 'demo', created_at: T1 });

    const dry = consolidate(store, { dryRun: true, now: T1 });
    assert.strictEqual(dry.duplicates.exact.length, 1);
    assert.strictEqual(dry.applied.mergedFacts, 0, 'dry run applies nothing');
    assert.strictEqual(store.counts().forgottenFacts, 0, 'dry run mutates nothing');

    const applied = consolidate(store, { dryRun: false, now: T1 });
    assert.strictEqual(applied.applied.mergedFacts, 1);
    assert.strictEqual(store.counts().forgottenFacts, 1, 'the older copy is tombstoned');
    const survivors = store.findFacts({ subject: 'Dup', project: 'demo' });
    assert.strictEqual(survivors.filter((f) => !f.forgotten).length, 1, 'exactly one live copy remains');
    assert.strictEqual(survivors.find((f) => !f.forgotten).created_at, T1, 'the NEWEST copy survives');

    const again = consolidate(store, { dryRun: false, now: T1 });
    assert.strictEqual(again.applied.mergedFacts, 0, 'idempotent: nothing left to merge');
    store.close();
  });

  test(`${backend}: exact duplicate episodes archive the older copy on apply`, () => {
    const store = makeStore();
    store.insertEpisode({ project: 'demo', started_at: T0, goal: 'Same goal', digest: 'same digest zeppelin', source: 'manual' });
    store.insertEpisode({ project: 'demo', started_at: T1, goal: 'Same goal', digest: 'same digest zeppelin', source: 'manual' });
    const dry = consolidate(store, { dryRun: true, now: T1 });
    assert.strictEqual(dry.duplicates.exact.length, 1);
    assert.strictEqual(dry.applied.archivedEpisodes, 0);

    consolidate(store, { dryRun: false, now: T1 });
    assert.strictEqual(store.counts().episodes, 1);
    assert.strictEqual(store.counts().archivedEpisodes, 1);
    const archived = store.listArchivedEpisodes();
    assert.strictEqual(archived[0].started_at, T0, 'the OLDEST episode is archived');
    store.close();
  });

  test(`${backend}: near-duplicates are reported, never auto-merged`, () => {
    const store = makeStore();
    const a = 'The zeppelin hangar must be inspected before every flight because the envelopes leak at the seams';
    const b = 'The zeppelin hangar must be inspected before every flight because the envelopes tear at the seams';
    // same subject keeps the sketch focused on the one-word content delta
    store.insertFact({ subject: 'Hangar rule', content: a, project: 'demo', created_at: T0 });
    store.insertFact({ subject: 'Hangar rule', content: b, project: 'demo', created_at: T1 });

    const dry = consolidate(store, { dryRun: true, now: T1 });
    assert.strictEqual(dry.duplicates.similar.length, 1, 'near-duplicate pair surfaces');
    assert.ok(dry.duplicates.similar[0].similarity >= 0.6);
    assert.ok(dry.reportOnly.includes('duplicates.similar'), 'the report names it report-only');

    const applied = consolidate(store, { dryRun: false, now: T1 });
    assert.strictEqual(applied.applied.mergedFacts, 0, 'similar pairs are NOT merged');
    assert.strictEqual(store.counts().forgottenFacts, 0, 'both rows stay live');
    store.close();
  });

  test(`${backend}: contradiction candidates report same-subject live facts without superseding`, () => {
    const store = makeStore();
    // bypass capture (which would supersede) to construct the pathology
    store.insertFact({ subject: 'Deploy window', content: 'deploys on Friday', project: 'demo', created_at: T0 });
    store.insertFact({ subject: 'Deploy window', content: 'deploys on Tuesday', project: 'demo', created_at: T1 });

    const dry = consolidate(store, { dryRun: true, now: T1 });
    assert.strictEqual(dry.contradictions.length, 1);
    assert.strictEqual(dry.contradictions[0].subject, 'deploy window');
    assert.strictEqual(dry.contradictions[0].ids.length, 2);
    assert.ok(/supersede/.test(dry.contradictions[0].suggestion));

    consolidate(store, { dryRun: false, now: T1 });
    const both = store.findFacts({ subject: 'Deploy window', project: 'demo' });
    assert.strictEqual(both.filter((f) => !f.forgotten).length, 2, 'which row is true is a judgment call — untouched');
    store.close();
  });

  test(`${backend}: vague-time references are anchored to the memory's own date`, () => {
    const store = makeStore();
    store.insertFact({ subject: 'Process note', content: 'we recently switched to pnpm', project: 'demo', created_at: T0 });
    store.insertEpisode({ project: 'demo', started_at: T1, goal: 'g', digest: 'yesterday the build broke', source: 'manual' });

    const dry = consolidate(store, { dryRun: true, now: T1 });
    const refs = dry.vagueTimeRefs;
    assert.strictEqual(refs.length, 2);
    const recent = refs.find((r) => r.matched === 'recently');
    assert.strictEqual(recent.anchorDate, '2026-09-01', 'anchored to created date');
    assert.ok(/2026-09-01/.test(recent.suggestion));
    const yday = refs.find((r) => r.matched === 'yesterday');
    assert.strictEqual(yday.kind, 'episode');
    store.close();
  });

  test(`${backend}: episode cap archives the oldest live episodes; dry-run plans without touching`, () => {
    const store = makeStore();
    for (let i = 0; i < 3; i += 1) {
      store.insertEpisode({
        project: 'demo',
        started_at: new Date(Date.parse(T0) + i * 86400000).toISOString(),
        goal: `Episode ${i}`,
        digest: `digest ${i} zeppelin`,
        source: 'manual',
      });
    }
    const dry = consolidate(store, { dryRun: true, episodeCap: 2, now: T1 });
    assert.strictEqual(dry.cap.before, 3);
    assert.strictEqual(dry.cap.after, 2);
    assert.strictEqual(dry.cap.archived, 1, 'dry run PLANS the archive');
    assert.strictEqual(store.counts().archivedEpisodes, 0, 'but performs nothing');

    consolidate(store, { dryRun: false, episodeCap: 2, now: T1 });
    assert.strictEqual(store.counts().episodes, 2);
    assert.strictEqual(store.counts().archivedEpisodes, 1);
    const remaining = store.allSearchTexts().filter((e) => e.kind === 'episode').map((e) => e.label).sort();
    assert.deepStrictEqual(remaining, ['Episode 1', 'Episode 2'], 'the newest survive');

    const again = consolidate(store, { dryRun: false, episodeCap: 2, now: T1 });
    assert.strictEqual(again.applied.archivedEpisodes, 0, 'idempotent at the cap');
    store.close();
  });

  test(`${backend}: a healthy store consolidates to an honest empty report`, () => {
    const store = makeStore();
    store.insertFact({ subject: 'Healthy', content: 'one unique zeppelin fact', project: 'demo', created_at: T0 });
    store.insertEpisode({ project: 'demo', started_at: T0, goal: 'Unique goal', digest: 'unique digest', source: 'manual' });
    const dry = consolidate(store, { dryRun: true, now: T1 });
    assert.strictEqual(dry.duplicates.exact.length, 0);
    assert.strictEqual(dry.duplicates.similar.length, 0);
    assert.strictEqual(dry.contradictions.length, 0);
    assert.strictEqual(dry.vagueTimeRefs.length, 0);
    assert.strictEqual(dry.cap.archived, 0);
    store.close();
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
