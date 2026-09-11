#!/usr/bin/env node
'use strict';

/**
 * Associative links (A-MEM-style) between memories. Two halves:
 *
 * 1. Mechanical seeding at write time (seedFor): given the row just
 *    written, scan the corpus (personal scale — hundreds of rows, so an
 *    O(N) scan per write is nothing) and link it to rows that share:
 *      - rare terms: idf-weighted token overlap, where
 *        idf(t) = ln((1+N)/(1+df(t))) + 1 over the live corpus. Common
 *        words carry df ~ N and idf ~ 1, so they can never float a link
 *        past the threshold on their own — no stoplist needed.
 *      - file paths: path-like strings (hooks/scripts/session-start.js,
 *        README.md) extracted mechanically and substring-matched.
 *      - entities: camelCase / PascalCase / UPPER_SNAKE identifiers.
 *    One link per pair per write, best reason wins (file > entity >
 *    co-occurs). Fully deterministic: same corpus state, same links.
 *
 * 2. Traversal (traverse): strength-decayed multi-hop expansion used by
 *    recall — from seed hits, follow links up to maxDepth (default 2) and
 *    maxFanout (default 8) per node, multiplying strengths along the path.
 *
 * Agent-curated links (memory_link tool, kind 'curated', strength default
 * 1) are stronger than anything seeding produces and are never weakened by
 * it: seeded upserts only ever raise a same-kind link's strength to the
 * new value if higher, and never touch 'curated' links at all.
 */

const { tokenize } = require('./tokenize.js');
const { searchTextFor, idKind } = require('./rows.js');

const MASS_NORMALIZER = 6; // idf mass at which a co-occurs link hits strength 1
const MIN_IDF_MASS = 2.0; // below this, shared terms are too common to mean anything
const SAME_FILE_STRENGTH = 0.8;
const SAME_ENTITY_STRENGTH = 0.6;
const MAX_SEED_LINKS = 10; // fan-out cap per write at seed time

const FILE_PATH_RE = /(?:[\w~.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,4}\b|\b[\w.-]+\.(?:js|ts|tsx|jsx|mjs|cjs|json|md|py|sh|bash|sql|html|css|scss|toml|ya?ml|txt|lock)\b/g;
const ENTITY_RE = /\b[A-Z][a-z]+(?:[A-Z][a-z0-9]*)+\b|\b[A-Z][A-Z0-9_]{2,}\b/g;

function extractFilePaths(text) {
  const found = String(text || '').match(FILE_PATH_RE) || [];
  return [...new Set(found.map((f) => f.trim()).filter((f) => f.length > 1))];
}

function extractEntities(text) {
  const found = String(text || '').match(ENTITY_RE) || [];
  return [...new Set(found)];
}

function smoothIdf(df, n) {
  return Math.log((1 + n) / (1 + df)) + 1;
}

/**
 * Seed links for the row just written. Returns the links it created (or
 * strengthened) so callers/tests can inspect. Deterministic: results
 * depend only on corpus state, not on call order within a state.
 */
function seedFor(store, { kind, row }, now) {
  if (!row || !row.id) return [];
  const corpus = store.allSearchTexts().filter((c) => c.id !== row.id && !c.forgotten);
  const n = corpus.length + 1; // +1 for the new row itself
  const newText = searchTextFor(kind, row);
  const newTokens = tokenize(newText);
  const newFiles = extractFilePaths(newText);
  const newEntities = extractEntities(newText);

  const df = new Map();
  const corpusTokens = new Map();
  for (const entry of corpus) {
    const toks = tokenize(entry.text);
    corpusTokens.set(entry.id, toks);
    for (const t of new Set(toks)) df.set(t, (df.get(t) || 0) + 1);
  }
  for (const t of newTokens) {
    // the new row contributes to its own token document frequency
    df.set(t, (df.get(t) || 0) + 1);
  }

  const candidates = new Map(); // id -> { score, reason, mass }
  for (const entry of corpus) {
    const toks = corpusTokens.get(entry.id);
    let mass = 0;
    for (const t of newTokens) {
      if (toks.includes(t)) mass += smoothIdf(df.get(t) || 1, n);
    }
    const sharedFiles = newFiles.filter((f) => entry.text.includes(f)).length;
    const sharedEntities = newEntities.filter((e) => entry.text.includes(e)).length;

    let reason = null;
    let score = 0;
    if (sharedFiles > 0) {
      reason = 'same-file';
      score = SAME_FILE_STRENGTH + Math.min(0.2, (sharedFiles - 1) * 0.05);
    } else if (sharedEntities > 0) {
      reason = 'same-entity';
      score = SAME_ENTITY_STRENGTH + Math.min(0.2, (sharedEntities - 1) * 0.05);
    } else if (mass >= MIN_IDF_MASS) {
      reason = 'co-occurs';
      score = Math.min(1, mass / MASS_NORMALIZER);
    }
    if (!reason) continue;

    const prev = candidates.get(entry.id);
    if (!prev || prev.score < score) {
      candidates.set(entry.id, { score: Math.min(1, score), reason });
    }
  }

  const picked = [...candidates.entries()]
    .sort((a, b) => (b[1].score - a[1].score) || a[0].localeCompare(b[0]))
    .slice(0, MAX_SEED_LINKS);

  const created = [];
  for (const [otherId, { score, reason }] of picked) {
    const kindName = reason;
    const existing = store.getLink(row.id, otherId, kindName);
    if (existing) {
      if (score > existing.strength) {
        created.push(store.updateLink(existing.id, { strength: Math.round(score * 10000) / 10000 }));
      }
      continue;
    }
    created.push(store.insertLink({
      from_kind: kind,
      from_id: row.id,
      to_kind: idKind(otherId) || 'fact',
      to_id: otherId,
      kind: kindName,
      strength: Math.round(score * 10000) / 10000,
      created_at: now,
    }));
  }
  return created;
}

/**
 * Batch link seeding: the fast path for bulk imports. Calling seedFor once
 * per written row re-tokenizes the whole corpus every time — O(N) with a
 * fat constant per write, O(N^2) for an N-row import. seedForBatch
 * tokenizes the corpus ONCE and seeds every given row against the FINAL
 * corpus state (self excluded) — arithmetically identical to running
 * seedFor for each row after all rows are written: same df (a row's own
 * tokens are already in the corpus), same n, same strengths. Deterministic
 * and order-independent: same final corpus, same links. The equivalence is
 * pinned by tests/memory/links.test.js.
 *
 * Precondition: every row in `items` must already be in the store (the
 * batch reads the corpus via allSearchTexts()).
 */
function seedForBatch(store, items, now) {
  const corpus = store.allSearchTexts().filter((c) => !c.forgotten);
  const corpusTokens = new Map(); // id -> Set<token>
  const df = new Map();
  for (const entry of corpus) {
    const toks = new Set(tokenize(entry.text));
    corpusTokens.set(entry.id, toks);
    for (const t of toks) df.set(t, (df.get(t) || 0) + 1);
  }
  // seedFor excludes the row from its corpus count then adds 1 for the row
  // itself — over the full corpus (which includes the row) that is exactly
  // corpus.length.
  const n = corpus.length;
  const created = [];

  for (const { kind, row } of items) {
    if (!row || !row.id) continue;
    const newText = searchTextFor(kind, row);
    const newTokens = tokenize(newText);
    const newFiles = extractFilePaths(newText);
    const newEntities = extractEntities(newText);

    const candidates = new Map();
    for (const entry of corpus) {
      if (entry.id === row.id) continue; // never link a row to itself
      const toks = corpusTokens.get(entry.id);
      let mass = 0;
      for (const t of newTokens) {
        if (toks.has(t)) mass += smoothIdf(df.get(t) || 1, n);
      }
      const sharedFiles = newFiles.filter((f) => entry.text.includes(f)).length;
      const sharedEntities = newEntities.filter((e) => entry.text.includes(e)).length;

      let reason = null;
      let score = 0;
      if (sharedFiles > 0) {
        reason = 'same-file';
        score = SAME_FILE_STRENGTH + Math.min(0.2, (sharedFiles - 1) * 0.05);
      } else if (sharedEntities > 0) {
        reason = 'same-entity';
        score = SAME_ENTITY_STRENGTH + Math.min(0.2, (sharedEntities - 1) * 0.05);
      } else if (mass >= MIN_IDF_MASS) {
        reason = 'co-occurs';
        score = Math.min(1, mass / MASS_NORMALIZER);
      }
      if (!reason) continue;

      const prev = candidates.get(entry.id);
      if (!prev || prev.score < score) {
        candidates.set(entry.id, { score: Math.min(1, score), reason });
      }
    }

    const picked = [...candidates.entries()]
      .sort((a, b) => (b[1].score - a[1].score) || a[0].localeCompare(b[0]))
      .slice(0, MAX_SEED_LINKS);

    for (const [otherId, { score, reason }] of picked) {
      const kindName = reason;
      const existing = store.getLink(row.id, otherId, kindName);
      if (existing) {
        if (score > existing.strength) {
          created.push(store.updateLink(existing.id, { strength: Math.round(score * 10000) / 10000 }));
        }
        continue;
      }
      created.push(store.insertLink({
        from_kind: kind,
        from_id: row.id,
        to_kind: idKind(otherId) || 'fact',
        to_id: otherId,
        kind: kindName,
        strength: Math.round(score * 10000) / 10000,
        created_at: now,
      }));
    }
  }
  return created;
}

/**
 * Strength-decayed multi-hop traversal from seed ids. Returns
 * Map<id, {id, kind, depth, strength}> where strength is the product of
 * link strengths along the best path found. Depth and fan-out are hard
 * caps; links below minStrength are not followed.
 */
function traverse(store, seedIds, { maxDepth = 2, maxFanout = 8, minStrength = 0.2 } = {}) {
  const seen = new Set(seedIds.map(String));
  const found = new Map();
  let frontier = seedIds.map((id) => ({ id: String(id), depth: 0, acc: 1 }));

  while (frontier.length > 0) {
    const next = [];
    for (const node of frontier) {
      if (node.depth >= maxDepth) continue;
      const edges = store.getLinksFor(node.id, { minStrength }).slice(0, maxFanout);
      for (const edge of edges) {
        const neighborId = edge.from_id === node.id ? edge.to_id : edge.from_id;
        if (seen.has(neighborId)) continue;
        seen.add(neighborId);
        const strength = node.acc * edge.strength;
        const prev = found.get(neighborId);
        if (!prev || prev.strength < strength) {
          found.set(neighborId, {
            id: neighborId,
            kind: edge.from_id === node.id ? edge.to_kind : edge.from_kind,
            depth: node.depth + 1,
            strength,
            viaLinkKind: edge.kind,
          });
        }
        next.push({ id: neighborId, depth: node.depth + 1, acc: strength });
      }
    }
    frontier = next;
  }
  return found;
}

/**
 * Curated link (the memory_link tool path). Oriented from a to b;
 * idempotent — an existing (a, b, kind) link is strengthened, never duplicated.
 */
function curate(store, a, b, { kind = 'curated', strength = 1, now } = {}) {
  const existing = store.getLink(a, b, kind);
  if (existing) {
    return store.updateLink(existing.id, { strength: Math.max(existing.strength, strength) });
  }
  return store.insertLink({
    from_kind: idKind(a) || 'fact',
    from_id: String(a),
    to_kind: idKind(b) || 'fact',
    to_id: String(b),
    kind,
    strength,
    created_at: now || new Date().toISOString(),
  });
}

module.exports = {
  seedFor,
  seedForBatch,
  traverse,
  curate,
  extractFilePaths,
  extractEntities,
  smoothIdf,
  MASS_NORMALIZER,
  MIN_IDF_MASS,
  MAX_SEED_LINKS,
};
