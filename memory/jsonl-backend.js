#!/usr/bin/env node
'use strict';

/**
 * JSONL storage backend for the memory core — the zero-dependency fallback
 * used when node:sqlite or FTS5 is unavailable (older Node, stripped build).
 *
 * Log-structured: every write appends one JSON line to <dir>/memory.jsonl;
 * a row's current state is its LAST line; deleting an episode/pattern
 * appends an explicit tombstone line rather than rewriting the file. Load
 * is last-write-wins per id. The file grows by one line per write — at
 * personal-memory scale that is years of headroom, and the design is
 * append-only by contract, not by hope.
 *
 * Search uses an in-memory inverted index (token -> postings) persisted
 * alongside in <dir>/memory-index.json, keyed to the log's line count: on
 * open, a stale or absent index is rebuilt from the log and re-persisted.
 *
 * searchTokens() scores by query-token coverage (matched distinct tokens /
 * total distinct tokens), tie-broken by total occurrences, so a document
 * matching every query token always beats one matching a subset — the same
 * ranking-contract ordering the FTS5 backend's bm25 normalization
 * guarantees.
 */

const fs = require('fs');
const path = require('path');
const {
  SCHEMA_VERSION,
  validateEpisode,
  validateFact,
  validatePattern,
} = require('./schema.js');
const { tokenize } = require('./tokenize.js');

function searchTextFor(kind, row) {
  if (kind === 'fact') return `${row.subject}\n${row.content}`;
  if (kind === 'episode') return `${row.goal}\n${row.outcome || ''}\n${row.digest || ''}`;
  return row.content;
}

function openJsonlStore(dir, reason) {
  const logFile = path.join(dir, 'memory.jsonl');
  const indexFile = path.join(dir, 'memory-index.json');

  const state = { episode: new Map(), fact: new Map(), pattern: new Map() };
  const deleted = new Set(); // '<kind>:<id>' tombstoned by a delete line
  const rowTokens = new Map(); // '<kind>:<id>' -> Map<token, occurrences>
  const index = new Map(); // token -> Map<'<kind>:<id>', occurrences>
  const seqs = new Map(); // id-prefix -> highest numeric suffix seen
  let lineCount = 0;

  function ref(kind, id) { return `${kind}:${id}`; }

  function rememberSeq(id) {
    const m = /^(ep|fact|pat)-(\d+)$/.exec(String(id));
    if (!m) return;
    const prev = seqs.get(m[1]) || 0;
    const n = Number(m[2]);
    if (n > prev) seqs.set(m[1], n);
  }

  function computeRowTokens(kind, row) {
    const tokens = new Map();
    for (const token of tokenize(searchTextFor(kind, row))) {
      tokens.set(token, (tokens.get(token) || 0) + 1);
    }
    return tokens;
  }

  function indexRow(kind, row) {
    const key = ref(kind, row.id);
    const tokens = computeRowTokens(kind, row);
    rowTokens.set(key, tokens);
    for (const [token, occurrences] of tokens) {
      if (!index.has(token)) index.set(token, new Map());
      index.get(token).set(key, occurrences);
    }
  }

  function unindexRow(kind, id) {
    const key = ref(kind, id);
    const tokens = rowTokens.get(key);
    if (!tokens) return;
    for (const token of tokens.keys()) {
      const postings = index.get(token);
      if (!postings) continue;
      postings.delete(key);
      if (postings.size === 0) index.delete(token);
    }
    rowTokens.delete(key);
  }

  function appendLine(obj) {
    fs.appendFileSync(logFile, JSON.stringify(obj) + '\n', 'utf8');
    lineCount += 1;
  }

  function persistIndex() {
    const tokens = {};
    for (const [token, postings] of index) {
      tokens[token] = [...postings.entries()].map(([key, occurrences]) => {
        const [kind, ...rest] = key.split(':');
        return [kind, rest.join(':'), occurrences];
      });
    }
    const payload = { schemaVersion: SCHEMA_VERSION, lineCount, tokens };
    fs.writeFileSync(indexFile, JSON.stringify(payload), 'utf8');
  }

  function loadIndex() {
    let saved = null;
    try {
      saved = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    } catch {
      return false;
    }
    if (!saved || saved.lineCount !== lineCount || !saved.tokens) return false;
    for (const [token, postings] of Object.entries(saved.tokens)) {
      const map = new Map();
      for (const [kind, id, occurrences] of postings) {
        map.set(ref(kind, id), occurrences);
      }
      index.set(token, map);
    }
    return true;
  }

  function load() {
    let lines = [];
    try {
      lines = fs.readFileSync(logFile, 'utf8').split('\n').filter((l) => l.trim() !== '');
    } catch {
      lines = [];
    }
    lineCount = lines.length;
    for (const line of lines) {
      let obj;
      try { obj = JSON.parse(line); } catch { continue; } // skip corrupt line, keep loading
      if (!obj || typeof obj !== 'object') continue;
      if (obj.__op === 'delete') {
        state[obj.kind].delete(obj.id);
        deleted.add(ref(obj.kind, obj.id));
        unindexRow(obj.kind, obj.id);
        continue;
      }
      const kind = obj.id.startsWith('ep-') ? 'episode' : obj.id.startsWith('fact-') ? 'fact' : 'pattern';
      deleted.delete(ref(kind, obj.id));
      state[kind].set(obj.id, obj);
      rememberSeq(obj.id);
    }
    // rowTokens (the reverse map used by unindexRow) is always rebuilt from
    // the rows themselves — the persisted index restores only the postings
    // direction, and trusting a half-reconstructed reverse map would leave
    // stale postings behind after deletes.
    rowTokens.clear();
    for (const [kind, rows] of Object.entries(state)) {
      for (const row of rows.values()) rowTokens.set(ref(kind, row.id), computeRowTokens(kind, row));
    }
    if (!loadIndex()) {
      index.clear();
      for (const [kind, rows] of Object.entries(state)) {
        for (const row of rows.values()) indexRow(kind, row);
      }
    }
    persistIndex();
  }

  function nextId(kind) {
    const prefix = kind === 'episode' ? 'ep' : kind === 'fact' ? 'fact' : 'pat';
    const n = (seqs.get(prefix) || 0) + 1;
    seqs.set(prefix, n);
    return `${prefix}-${n}`;
  }

  function upsert(kind, row) {
    state[kind].set(row.id, row);
    deleted.delete(ref(kind, row.id));
    unindexRow(kind, row.id);
    indexRow(kind, row);
    appendLine(row);
    persistIndex();
    return row;
  }

  load();

  const store = {
    backend: 'jsonl',
    dir,
    logFile,
    indexFile,
    reason,

    init() { /* state loaded at open */ },

    close() { persistIndex(); },

    insertEpisode(ep) {
      validateEpisode(ep);
      const row = {
        id: ep.id || nextId('episode'),
        project: ep.project,
        project_path: ep.project_path || null,
        branch: ep.branch || null,
        started_at: ep.started_at,
        ended_at: ep.ended_at || null,
        goal: ep.goal,
        outcome: ep.outcome || null,
        digest: ep.digest || '',
        source: ep.source || 'manual',
      };
      return upsert('episode', row);
    },

    getEpisode(id) {
      return state.episode.get(String(id)) || null;
    },

    findEpisodes({ project, goal } = {}) {
      if (typeof project !== 'string' || typeof goal !== 'string') return [];
      const out = [];
      for (const row of state.episode.values()) {
        if (row.project === project && row.goal === goal) out.push(row);
      }
      return out;
    },

    deleteEpisode(id) {
      const existing = store.getEpisode(id);
      if (!existing) return null;
      state.episode.delete(String(id));
      deleted.add(ref('episode', String(id)));
      unindexRow('episode', String(id));
      appendLine({ __op: 'delete', kind: 'episode', id: String(id) });
      persistIndex();
      return existing;
    },

    insertFact(f) {
      validateFact(f);
      const row = {
        id: f.id || nextId('fact'),
        project: f.project === undefined ? null : f.project,
        kind: f.kind || 'fact',
        subject: f.subject,
        content: f.content,
        confidence: f.confidence === undefined ? 0.8 : Number(f.confidence),
        created_at: f.created_at,
        last_confirmed_at: f.last_confirmed_at || f.created_at,
        source_episode_id: f.source_episode_id || null,
        supersedes_id: f.supersedes_id || null,
        forgotten: f.forgotten ? 1 : 0,
      };
      upsert('fact', row);
      return store.getFact(row.id);
    },

    getFact(id) {
      const row = state.fact.get(String(id));
      if (!row) return null;
      return { ...row, forgotten: row.forgotten === 1 };
    },

    findFacts({ subject, project } = {}) {
      if (typeof subject !== 'string' || subject.trim() === '') return [];
      const wanted = subject.trim().toLowerCase();
      const out = [];
      for (const row of state.fact.values()) {
        if (row.subject.trim().toLowerCase() !== wanted) continue;
        if ((row.project ?? null) !== (project === undefined ? null : project)) continue;
        out.push({ ...row, forgotten: row.forgotten === 1 });
      }
      return out;
    },

    updateFact(id, patch = {}) {
      const existing = store.getFact(id);
      if (!existing) return null;
      const next = { ...existing, ...patch, id: existing.id };
      next.forgotten = next.forgotten ? 1 : 0;
      upsert('fact', next);
      return store.getFact(id);
    },

    getPattern(id) {
      return state.pattern.get(String(id)) || null;
    },

    getPatternByFingerprint(fingerprint) {
      for (const row of state.pattern.values()) {
        if (row.fingerprint === fingerprint) return row;
      }
      return null;
    },

    insertPattern(p) {
      validatePattern(p);
      const row = {
        id: p.id || nextId('pattern'),
        project: p.project === undefined ? null : p.project,
        fingerprint: p.fingerprint,
        kind: p.kind || 'worked',
        content: p.content,
        success_count: Math.max(0, Math.trunc(Number(p.success_count) || 0)),
        fail_count: Math.max(0, Math.trunc(Number(p.fail_count) || 0)),
        last_seen_at: p.last_seen_at,
        confidence: p.confidence === undefined ? 0.5 : Number(p.confidence),
      };
      return upsert('pattern', row);
    },

    updatePattern(id, patch = {}) {
      const existing = store.getPattern(id);
      if (!existing) return null;
      const next = { ...existing, ...patch, id: existing.id, fingerprint: existing.fingerprint };
      return upsert('pattern', next);
    },

    deletePattern(id) {
      const existing = store.getPattern(id);
      if (!existing) return null;
      state.pattern.delete(String(id));
      deleted.add(ref('pattern', String(id)));
      unindexRow('pattern', String(id));
      appendLine({ __op: 'delete', kind: 'pattern', id: String(id) });
      persistIndex();
      return existing;
    },

    searchTokens({ tokens = [], project, kinds, cap = 50 } = {}) {
      const clean = (tokens || []).filter((t) => typeof t === 'string' && t.length > 0);
      if (clean.length === 0) return [];
      const kindSet = Array.isArray(kinds) && kinds.length > 0 ? new Set(kinds) : null;

      const coverage = new Map(); // ref -> matched distinct tokens
      const occurrences = new Map(); // ref -> total matched occurrences
      for (const token of clean) {
        const postings = index.get(token);
        if (!postings) continue;
        for (const [key, count] of postings) {
          coverage.set(key, (coverage.get(key) || 0) + 1);
          occurrences.set(key, (occurrences.get(key) || 0) + count);
        }
      }

      const scored = [];
      for (const [key, matched] of coverage) {
        const [kind, ...rest] = key.split(':');
        const id = rest.join(':');
        if (kindSet && !kindSet.has(kind)) continue;
        if (project !== undefined && project !== null) {
          const row = state[kind].get(id);
          // Project filter includes global (NULL-project) rows: recalling
          // within one project still benefits from global memories.
          if (!row || (row.project !== project && row.project !== null)) continue;
        }
        scored.push({ kind, id, score: matched / clean.length, occ: occurrences.get(key) || 0 });
      }
      // coverage desc, then total occurrences desc, then id for determinism
      scored.sort((a, b) => (b.score - a.score) || (b.occ - a.occ) || a.id.localeCompare(b.id));
      return scored.slice(0, Math.max(cap, 1)).map(({ kind, id, score }) => ({ kind, id, score }));
    },

    counts() {
      let forgotten = 0;
      const superseding = new Set();
      for (const row of state.fact.values()) {
        if (row.forgotten === 1) forgotten += 1;
        if (row.supersedes_id) superseding.add(row.supersedes_id);
      }
      return {
        episodes: state.episode.size,
        facts: state.fact.size,
        forgottenFacts: forgotten,
        supersededFacts: superseding.size,
        patterns: state.pattern.size,
      };
    },

    schemaVersion() {
      return SCHEMA_VERSION;
    },
  };

  return store;
}

module.exports = { openJsonlStore };
