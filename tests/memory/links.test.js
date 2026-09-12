#!/usr/bin/env node
'use strict';

/**
 * Associative-link layer tests, run against BOTH backends: mechanical
 * seeding determinism (idf-weighted rare terms, file paths, entities),
 * fan-out caps, curated links, strength-decayed traversal with depth and
 * fan-out caps, and recall's one multi-hop expansion with association
 * marking. Corpus rows are inserted via store.insertFact directly (which
 * does not seed) so seeding is exercised exactly where intended.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require(path.join(__dirname, '..', '..', 'memory', 'store.js'));
const capture = require(path.join(__dirname, '..', '..', 'memory', 'capture.js'));
const links = require(path.join(__dirname, '..', '..', 'memory', 'links.js'));
const { recall, formatForInjection } = require(path.join(__dirname, '..', '..', 'memory', 'recall.js'));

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

function mkdtemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `handoff-mem-links-${process.pid}-`));
}

for (const backend of ['sqlite', 'jsonl']) {
  const makeStore = () => openStore({ dir: mkdtemp(), backend });

  test(`${backend}: rare shared terms seed a co-occurs link; common terms alone do not`, () => {
    const store = makeStore();
    store.insertFact({ subject: 'A', content: 'zeppelin navigation corridors', created_at: T0 });
    store.insertFact({ subject: 'B', content: 'zeppelin hangar dimensions', created_at: T0 });
    // C shares only "store" with the whole corpus — df is high, idf ~ 1
    for (let i = 0; i < 8; i += 1) {
      store.insertFact({ subject: `Filler ${i}`, content: 'store operations', created_at: T0 });
    }
    store.insertFact({ subject: 'C', content: 'store zeppelin parts', created_at: T0 });

    const a = store.findFacts({ subject: 'A' })[0];
    const b = store.findFacts({ subject: 'B' })[0];
    const seededB = links.seedFor(store, { kind: 'fact', row: b }, T0);
    assert.ok(seededB.some((l) => l.to_id === a.id && l.kind === 'co-occurs'),
      'A and B share the rare term zeppelin');

    // C vs the fillers: shared "store" has df 9 of 10 — mass far below threshold
    const filler = store.findFacts({ subject: 'Filler 0' })[0];
    const seededC = links.seedFor(store, { kind: 'fact', row: store.getFact(store.findFacts({ subject: 'C' })[0].id) }, T0);
    const cToFiller = seededC.filter((l) => l.to_id === filler.id);
    assert.ok(!cToFiller.some((l) => l.kind === 'co-occurs'),
      'a common term cannot float a co-occurs link on its own');
    store.close();
  });

  test(`${backend}: shared file paths seed same-file; shared entities seed same-entity`, () => {
    const store = makeStore();
    store.insertFact({ subject: 'Hook doc', content: 'see hooks/scripts/session-start.js for the injection', created_at: T0 });
    store.insertFact({ subject: 'Hook doc two', content: 'also hooks/scripts/session-start.js handles titles', created_at: T0 });
    store.insertFact({ subject: 'Entity one', content: 'SessionStart runs at boot', created_at: T0 });
    store.insertFact({ subject: 'Entity two', content: 'SessionStart also sets the title', created_at: T0 });

    const hookDoc = store.findFacts({ subject: 'Hook doc' })[0];
    const seededFile = links.seedFor(store, { kind: 'fact', row: store.getFact(store.findFacts({ subject: 'Hook doc two' })[0].id) }, T0);
    assert.ok(seededFile.some((l) => l.to_id === hookDoc.id && l.kind === 'same-file'),
      'rows sharing a file path get a same-file link');

    const entityOne = store.findFacts({ subject: 'Entity one' })[0];
    const seededEntity = links.seedFor(store, { kind: 'fact', row: store.getFact(store.findFacts({ subject: 'Entity two' })[0].id) }, T0);
    assert.ok(seededEntity.some((l) => l.to_id === entityOne.id && l.kind === 'same-entity'),
      'rows sharing a CamelCase entity get a same-entity link');
    store.close();
  });

  test(`${backend}: seeding is deterministic — identical corpus, identical links`, () => {
    const build = () => {
      const store = makeStore();
      capture.recordFact(store, { subject: 'Alpha topic', content: 'quixotic zeppelin routes', now: T0 });
      capture.recordFact(store, { subject: 'Beta topic', content: 'zeppelin maintenance windows', now: T0 });
      capture.recordEpisode(store, { project: 'demo', goal: 'zeppelin planning', source: 'manual', now: T0 });
      return store;
    };
    const shape = (store) => store.getLinksFor('fact-1').map((l) => `${l.to_id}:${l.kind}:${l.strength}`).sort();
    const s1 = build();
    const s2 = build();
    assert.deepStrictEqual(shape(s1), shape(s2), 'same writes must seed the same links');
    s1.close();
    s2.close();
  });

  test(`${backend}: seedForBatch matches per-row seedFor against the final corpus`, () => {
    const ROWS = [
      { subject: 'Batch A', content: 'quixotic zeppelin alpha', kind: 'fact' },
      { subject: 'Batch B', content: 'zeppelin maintenance beta', kind: 'fact' },
      { subject: 'Batch C', content: 'hooks/scripts/session-start.js quixotic', kind: 'fact' },
      { subject: 'Batch D', content: 'hooks/scripts/session-start.js beta', kind: 'fact' },
    ];
    const build = () => {
      const store = makeStore();
      const items = ROWS.map((r) => ({
        kind: 'fact',
        row: capture.recordFact(store, { subject: r.subject, content: r.content, now: T0, seedLinks: false }).fact,
      }));
      return { store, items };
    };
    const shape = (store) => [...new Set(store.getLinksFor('fact-1').concat(
      store.getLinksFor('fact-2'), store.getLinksFor('fact-3'), store.getLinksFor('fact-4'),
    ).map((l) => `${l.from_id}->${l.to_id}:${l.kind}:${l.strength}`))].sort();

    const seq = build();
    for (const { kind, row } of seq.items) links.seedFor(seq.store, { kind, row }, T0);

    const batch = build();
    links.seedForBatch(batch.store, batch.items, T0);

    assert.deepStrictEqual(shape(batch.store), shape(seq.store),
      'batch seeding must produce the same links as per-row seeding against the final corpus');
    assert.ok(shape(batch.store).length > 0, 'the fixture must actually seed links');
    seq.store.close();
    batch.store.close();
  });

  test(`${backend}: write-time seeding happens through capture, capped per write`, () => {
    const store = makeStore();
    // Dilute the corpus so the hub/spoke term is genuinely rare in idf
    // terms — a term every row shares is common by definition.
    for (let i = 0; i < 30; i += 1) {
      capture.recordFact(store, { subject: `Diluter ${i}`, content: `unrelated matter ${i} sapphire`, now: T0 });
    }
    capture.recordFact(store, { subject: 'Hub', content: 'quixotic alpha', now: T0 });
    for (let i = 0; i < links.MAX_SEED_LINKS + 5; i += 1) {
      capture.recordFact(store, { subject: `Spoke ${i}`, content: `quixotic spoke${i}token`, now: T0 });
    }
    const hub = store.findFacts({ subject: 'Hub' })[0];
    const hubLinks = store.getLinksFor(hub.id);
    assert.ok(hubLinks.length > 0, 'hub links to spokes sharing the rare term');
    assert.ok(hubLinks.length <= links.MAX_SEED_LINKS,
      `seed fan-out capped at ${links.MAX_SEED_LINKS}, got ${hubLinks.length}`);
    store.close();
  });

  test(`${backend}: curated links are idempotent and never weakened by seeding`, () => {
    const store = makeStore();
    const a = capture.recordFact(store, { subject: 'Curated A', content: 'quixotic alpha', now: T0 });
    const b = capture.recordFact(store, { subject: 'Curated B', content: 'quixotic beta', now: T0 });
    const first = links.curate(store, a.fact.id, b.fact.id, { now: T0 });
    assert.strictEqual(first.kind, 'curated');
    assert.strictEqual(first.strength, 1);
    // re-curating with lower strength keeps the maximum
    const again = links.curate(store, a.fact.id, b.fact.id, { strength: 0.4, now: T0 });
    assert.strictEqual(again.id, first.id, 'curate must not duplicate');
    assert.strictEqual(again.strength, 1);
    // a later write touching both rows must not create a second parallel link
    capture.recordFact(store, { subject: 'Curated C', content: 'quixotic alpha beta gamma', now: T0 });
    const all = store.getLinksFor(a.fact.id);
    assert.strictEqual(all.filter((l) => l.to_id === b.fact.id).length, 1);
    store.close();
  });

  test(`${backend}: traversal is strength-decayed, depth-capped, and fan-out-capped`, () => {
    const store = makeStore();
    const rows = ['N0', 'N1', 'N2', 'N3'].map((name) =>
      capture.recordFact(store, { subject: name, content: `${name} isolatedcontent`, now: T0 }).fact
    );
    // chain: N0 -0.9-> N1 -0.5-> N2 ; N0 -0.1-> N3 (below minStrength)
    links.curate(store, rows[0].id, rows[1].id, { strength: 0.9, now: T0 });
    links.curate(store, rows[1].id, rows[2].id, { strength: 0.5, now: T0 });
    links.curate(store, rows[0].id, rows[3].id, { strength: 0.1, now: T0 });

    const depth1 = links.traverse(store, [rows[0].id], { maxDepth: 1, minStrength: 0.2 });
    assert.ok(depth1.has(rows[1].id));
    assert.ok(!depth1.has(rows[2].id), 'depth 1 must not reach the two-hop neighbor');

    const depth2 = links.traverse(store, [rows[0].id], { maxDepth: 2, minStrength: 0.2 });
    assert.ok(depth2.has(rows[2].id), 'depth 2 reaches the chained neighbor');
    assert.ok(Math.abs(depth2.get(rows[2].id).strength - 0.45) < 1e-9,
      'strengths multiply along the path (0.9 * 0.5)');
    assert.ok(!depth2.has(rows[3].id), 'links below minStrength are not followed');

    // fan-out cap: N1 links to 5 nodes; only the strongest 2 are followed
    const hub = capture.recordFact(store, { subject: 'HubNode', content: 'hub unique', now: T0 }).fact;
    for (let i = 0; i < 5; i += 1) {
      const leaf = capture.recordFact(store, { subject: `Leaf ${i}`, content: `leaf${i} unique`, now: T0 }).fact;
      links.curate(store, hub.id, leaf.id, { strength: 0.3 + i * 0.1, now: T0 });
    }
    const capped = links.traverse(store, [hub.id], { maxDepth: 1, maxFanout: 2, minStrength: 0.2 });
    assert.strictEqual(capped.size, 2, 'fan-out cap keeps only the strongest edges');
    const strengths = [...capped.values()].map((v) => v.strength).sort((a, b) => b - a);
    assert.ok(Math.abs(strengths[0] - 0.7) < 1e-9 && Math.abs(strengths[1] - 0.6) < 1e-9,
      'the strongest links survive the cap');
    store.close();
  });

  test(`${backend}: recall expands one multi-hop and marks association provenance`, () => {
    const store = makeStore();
    const a = capture.recordFact(store, { subject: 'Query anchor', content: 'zeppelinanchor unique', now: T0 }).fact;
    const b = capture.recordFact(store, { subject: 'Middle', content: 'middle isolatedcontent', now: T0 }).fact;
    const c = capture.recordFact(store, { subject: 'Far end', content: 'farend isolatedcontent', now: T0 }).fact;
    links.curate(store, a.id, b.id, { strength: 0.9, now: T0 });
    links.curate(store, b.id, c.id, { strength: 0.8, now: T0 });

    const out = recall(store, { query: 'zeppelinanchor', now: T0 });
    const ids = out.results.map((r) => r.id);
    assert.ok(ids.includes(a.id));
    assert.ok(ids.includes(b.id), 'one-hop neighbor merges into results');
    assert.ok(ids.includes(c.id), 'two-hop neighbor merges into results');
    const viaB = out.results.find((r) => r.id === b.id);
    assert.strictEqual(viaB.viaAssociation, true);
    assert.strictEqual(viaB.associationDepth, 1);
    assert.ok(Math.abs(viaB.score - 0.9) < 1e-9, 'depth-1 association keeps the link strength');
    const viaC = out.results.find((r) => r.id === c.id);
    assert.ok(Math.abs(viaC.score - 0.72) < 1e-9, 'depth-2 strength decays (0.9 * 0.8)');
    assert.ok(viaC.score < viaB.score, 'deeper associations rank below shallower ones');
    const text = formatForInjection(out);
    assert.ok(text.includes('via association'), 'injection labels associated memories');

    // expand:false disables the pass entirely
    const directOnly = recall(store, { query: 'zeppelinanchor', now: T0, expand: false });
    assert.deepStrictEqual(directOnly.results.map((r) => r.id), [a.id]);
    store.close();
  });

  test(`${backend}: direct hits always rank above association neighbors`, () => {
    const store = makeStore();
    // A weak direct match (one rare token in common with the query) must
    // still outrank a strong same-file association neighbor — a link is
    // proximity, never relevance (observed live 2026-09-12: hub episodes
    // outranked topical matches in unrelated queries). The direct hit is
    // the traversal seed, so the neighbor must be reachable FROM it.
    const direct = capture.recordFact(store, { subject: 'Direct relevance', content: 'zeppelindirect hooks/scripts/session-start.js', now: T0 }).fact;
    const neighbor = capture.recordFact(store, { subject: 'Proximity neighbor', content: 'also hooks/scripts/session-start.js nothingelse', now: T0 }).fact;
    links.seedFor(store, { kind: 'fact', row: neighbor }, T0);
    const out = recall(store, { query: 'zeppelindirect', now: T0, limit: 10 });
    const ids = out.results.map((r) => r.id);
    assert.ok(ids.includes(direct.id) && ids.includes(neighbor.id),
      'both the direct hit and its association neighbor are present');
    assert.ok(ids.indexOf(direct.id) < ids.indexOf(neighbor.id),
      'the direct hit ranks above the association regardless of link strength');
    assert.strictEqual(out.results[ids.indexOf(neighbor.id)].viaAssociation, true);
    store.close();
  });

  test(`${backend}: project-scoped recall excludes other-project association neighbors`, () => {
    const store = makeStore();
    // Project A's rows link to a project-B row. Scoped recall for A must
    // not pull B's row in through association expansion — the same
    // project + global rule direct search applies (live fix 2026-09-12).
    const a1 = capture.recordFact(store, { subject: 'A one', content: 'quixotic zeppelina', project: 'proj-a', now: T0 }).fact;
    const b1 = capture.recordFact(store, { subject: 'B one', content: 'quixotic zeppelinb sharedfile.js', project: 'proj-b', now: T0 }).fact;
    const a2 = capture.recordFact(store, { subject: 'A two', content: 'also quixotic sharedfile.js', project: 'proj-a', now: T0 }).fact;
    links.seedFor(store, { kind: 'fact', row: a2 }, T0);
    links.seedFor(store, { kind: 'fact', row: b1 }, T0);
    const out = recall(store, { query: 'zeppelina', project: 'proj-a', now: T0, limit: 20 });
    const ids = out.results.map((r) => r.id);
    assert.ok(ids.includes(a1.id), 'the scoped direct hit is present');
    assert.ok(!ids.includes(b1.id), 'other-project rows must not leak in via association');
    store.close();
  });

  test(`${backend}: associations never resurrect forgotten facts or demoted playbooks`, () => {
    const store = makeStore();
    const a = capture.recordFact(store, { subject: 'Anchor two', content: 'zeppelinanchor2 unique', now: T0 }).fact;
    const dead = capture.recordFact(store, { subject: 'Dead end', content: 'deadend isolatedcontent', now: T0 }).fact;
    const pb = capture.recordFact(store, { subject: 'Pb source', content: 'pbsource isolatedcontent', now: T0 });
    const playbook = store.insertPlaybook({
      name: 'Retired procedure', steps: 'do the retired thing',
      status: 'demoted', created_at: T0,
    });
    links.curate(store, a.id, dead.id, { strength: 1, now: T0 });
    links.curate(store, a.id, playbook.id, { strength: 1, now: T0 });
    capture.forget(store, { id: dead.id });

    const out = recall(store, { query: 'zeppelinanchor2', now: T0, limit: 20 });
    const ids = out.results.map((r) => r.id);
    assert.ok(!ids.includes(dead.id), 'forgotten rows stay out even via links');
    assert.ok(!ids.includes(playbook.id), 'demoted playbooks stay out even via links');
    assert.ok(ids.includes(a.id));
    store.close();
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
