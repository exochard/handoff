#!/usr/bin/env node
'use strict';

/**
 * JSONL storage backend for the memory core — the zero-dependency fallback
 * used when node:sqlite or FTS5 is unavailable (older Node, stripped build).
 *
 * Log-structured: every write appends one JSON line to <dir>/memory.jsonl;
 * a row's current state is its LAST line; deletes and archives append
 * explicit operation lines rather than rewriting the file. Load is
 * last-write-wins per id. The file grows by one line per write — at
 * personal-memory scale that is years of headroom, and the design is
 * append-only by contract, not by hope.
 *
 * Rows are schemaless; fields added by later schema versions (bi-temporal
 * bounds, notes, verify commands) simply appear, and rows.js normalizes
 * older rows at read time. Search uses the shared token-index machinery
 * (jsonl-index.js) persisted alongside the log.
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
  validateLink,
  validatePlaybook,
} = require('./schema.js');
const {
  searchTextFor,
  rowToEpisode,
  rowToFact,
  rowToPattern,
  rowToLink,
  rowToPlaybook,
} = require('./rows.js');
const { createTokenIndex } = require('./jsonl-index.js');

function openJsonlStore(dir, reason) {
  const logFile = path.join(dir, 'memory.jsonl');
  const indexFile = path.join(dir, 'memory-index.json');

  const state = { episode: new Map(), fact: new Map(), pattern: new Map(), playbook: new Map() };
  const links = new Map();
  const archivedEpisodes = new Map();
  const deleted = new Set(); // '<kind>:<id>' tombstoned by a delete/archive line
  const seqs = new Map(); // id-prefix -> highest numeric suffix seen
  let lineCount = 0;

  const tokens = createTokenIndex(indexFile, SCHEMA_VERSION);
  const { ref, indexRow, unindexRow, persistIndex } = tokens;

  function rememberSeq(id) {
    const m = /^(ep|fact|pat|pb|link)-(\d+)$/.exec(String(id));
    if (!m) return;
    const prev = seqs.get(m[1]) || 0;
    const n = Number(m[2]);
    if (n > prev) seqs.set(m[1], n);
  }

  function appendLine(obj) {
    fs.appendFileSync(logFile, JSON.stringify(obj) + '\n', 'utf8');
    lineCount += 1;
  }

  function collectionOf(id) {
    const s = String(id);
    if (s.startsWith('ep-')) return 'episode';
    if (s.startsWith('fact-')) return 'fact';
    if (s.startsWith('pat-')) return 'pattern';
    if (s.startsWith('pb-')) return 'playbook';
    return null;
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
        const kind = collectionOf(obj.id);
        if (kind) {
          state[kind].delete(obj.id);
          deleted.add(ref(kind, obj.id));
          unindexRow(kind, obj.id);
        }
        continue;
      }
      if (obj.__op === 'archive') {
        const row = state.episode.get(obj.id);
        if (row) {
          archivedEpisodes.set(obj.id, { ...row, archived_at: obj.at });
          state.episode.delete(obj.id);
          deleted.add(ref('episode', obj.id));
          unindexRow('episode', obj.id);
        }
        continue;
      }
      if (obj.id.startsWith('link-')) {
        links.set(obj.id, obj);
        deleted.delete(ref('link', obj.id));
      } else {
        const kind = collectionOf(obj.id);
        if (!kind) continue;
        deleted.delete(ref(kind, obj.id));
        state[kind].set(obj.id, obj);
        rememberSeq(obj.id);
      }
    }
    tokens.rebuild(state, lineCount);
  }

  function nextId(kind) {
    const prefix = kind === 'episode' ? 'ep' : kind === 'fact' ? 'fact' : kind === 'pattern' ? 'pat' : kind === 'playbook' ? 'pb' : 'link';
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
    persistIndex(lineCount);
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

    close() { persistIndex(lineCount); },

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
        notes: ep.notes || '',
      };
      return rowToEpisode(upsert('episode', row));
    },

    getEpisode(id) {
      return rowToEpisode(state.episode.get(String(id)));
    },

    findEpisodes({ project, goal } = {}) {
      if (typeof project !== 'string' || typeof goal !== 'string') return [];
      const out = [];
      for (const row of state.episode.values()) {
        if (row.project === project && row.goal === goal) out.push(rowToEpisode(row));
      }
      return out;
    },

    openEpisodes({ project } = {}) {
      const out = [];
      for (const row of state.episode.values()) {
        if (row.ended_at !== null && row.ended_at !== undefined) continue;
        if (project !== undefined && row.project !== project) continue;
        out.push(rowToEpisode(row));
      }
      out.sort((a, b) => b.started_at.localeCompare(a.started_at) || b.id.localeCompare(a.id));
      return out;
    },

    appendEpisodeNote(id, text, at) {
      const existing = state.episode.get(String(id));
      if (!existing) return null;
      const next = { ...existing, notes: `${existing.notes || ''}[${at}] ${text}\n` };
      return rowToEpisode(upsert('episode', next));
    },

    archiveEpisode(id, at) {
      const existing = state.episode.get(String(id));
      if (!existing) return null;
      archivedEpisodes.set(String(id), { ...existing, archived_at: at || new Date().toISOString() });
      state.episode.delete(String(id));
      deleted.add(ref('episode', String(id)));
      unindexRow('episode', String(id));
      appendLine({ __op: 'archive', id: String(id), at: at || new Date().toISOString() });
      persistIndex(lineCount);
      return rowToEpisode(existing);
    },

    listArchivedEpisodes() {
      return [...archivedEpisodes.values()].map(rowToEpisode).sort((a, b) => a.started_at.localeCompare(b.started_at));
    },

    deleteEpisode(id) {
      const existing = store.getEpisode(id);
      if (!existing) return null;
      state.episode.delete(String(id));
      deleted.add(ref('episode', String(id)));
      unindexRow('episode', String(id));
      appendLine({ __op: 'delete', kind: 'episode', id: String(id) });
      persistIndex(lineCount);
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
        valid_from: f.valid_from || f.created_at,
        valid_to: f.valid_to !== undefined ? f.valid_to : null,
        forgotten: f.forgotten ? 1 : 0,
      };
      upsert('fact', row);
      return store.getFact(row.id);
    },

    getFact(id) {
      return rowToFact(state.fact.get(String(id)));
    },

    findFacts({ subject, project } = {}) {
      if (typeof subject !== 'string' || subject.trim() === '') return [];
      const wanted = subject.trim().toLowerCase();
      const out = [];
      for (const row of state.fact.values()) {
        if (row.subject.trim().toLowerCase() !== wanted) continue;
        if ((row.project ?? null) !== (project === undefined ? null : project)) continue;
        out.push(rowToFact(row));
      }
      return out;
    },

    updateFact(id, patch = {}) {
      const existing = store.getFact(id);
      if (!existing) return null;
      const next = { ...existing, ...patch, id: existing.id };
      next.forgotten = next.forgotten ? 1 : 0;
      next.valid_from = next.valid_from || next.created_at;
      upsert('fact', next);
      return store.getFact(id);
    },

    getPattern(id) {
      return rowToPattern(state.pattern.get(String(id)));
    },

    getPatternByFingerprint(fingerprint) {
      for (const row of state.pattern.values()) {
        if (row.fingerprint === fingerprint) return rowToPattern(row);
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
        verify_command: p.verify_command !== undefined ? p.verify_command : null,
      };
      return rowToPattern(upsert('pattern', row));
    },

    updatePattern(id, patch = {}) {
      const existing = store.getPattern(id);
      if (!existing) return null;
      const next = { ...existing, ...patch, id: existing.id, fingerprint: existing.fingerprint };
      return rowToPattern(upsert('pattern', next));
    },

    deletePattern(id) {
      const existing = store.getPattern(id);
      if (!existing) return null;
      state.pattern.delete(String(id));
      deleted.add(ref('pattern', String(id)));
      unindexRow('pattern', String(id));
      appendLine({ __op: 'delete', kind: 'pattern', id: String(id) });
      persistIndex(lineCount);
      return existing;
    },

    searchTokens({ tokens: queryTokens = [], project, kinds, cap = 50 } = {}) {
      const clean = (queryTokens || []).filter((t) => typeof t === 'string' && t.length > 0);
      if (clean.length === 0) return [];
      const kindSet = Array.isArray(kinds) && kinds.length > 0 ? new Set(kinds) : null;

      const coverage = new Map(); // ref -> matched distinct tokens
      const occurrences = new Map(); // ref -> total matched occurrences
      for (const token of clean) {
        const postings = tokens.index.get(token);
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

    allSearchTexts() {
      const out = [];
      for (const [kind, rows] of Object.entries(state)) {
        for (const row of rows.values()) {
          out.push({
            kind, id: row.id, project: row.project,
            forgotten: kind === 'fact' ? row.forgotten === 1 : false,
            label: kind === 'fact' ? row.subject
              : kind === 'episode' ? row.goal
              : kind === 'pattern' ? row.content
              : row.name,
            createdAt: kind === 'episode' ? row.started_at
              : kind === 'pattern' ? row.last_seen_at
              : row.created_at,
            text: searchTextFor(kind, row),
          });
        }
      }
      return out;
    },

    insertLink(l) {
      validateLink(l);
      const row = {
        id: l.id || nextId('link'),
        from_kind: l.from_kind, from_id: l.from_id,
        to_kind: l.to_kind, to_id: l.to_id,
        kind: l.kind || 'co-occurs',
        strength: l.strength === undefined ? 0.5 : Number(l.strength),
        created_at: l.created_at,
      };
      links.set(row.id, row);
      deleted.delete(ref('link', row.id));
      appendLine(row);
      persistIndex(lineCount);
      return rowToLink(row);
    },

    getLink(fromId, toId, kind) {
      const wanted = kind || 'co-occurs';
      for (const row of links.values()) {
        if (row.from_id === String(fromId) && row.to_id === String(toId) && row.kind === wanted) {
          return rowToLink(row);
        }
      }
      return null;
    },

    getLinksFor(id, { minStrength = 0 } = {}) {
      const out = [];
      for (const row of links.values()) {
        if (row.from_id !== String(id) && row.to_id !== String(id)) continue;
        if (row.strength < (Number(minStrength) || 0)) continue;
        out.push(rowToLink(row));
      }
      out.sort((a, b) => (b.strength - a.strength) || a.id.localeCompare(b.id));
      return out;
    },

    updateLink(id, patch = {}) {
      const row = links.get(String(id));
      if (!row) return null;
      const strength = patch.strength === undefined ? row.strength : Number(patch.strength);
      if (!Number.isFinite(strength)) return null;
      const next = { ...row, strength };
      links.set(next.id, next);
      appendLine(next);
      persistIndex(lineCount);
      return rowToLink(next);
    },

    insertPlaybook(p) {
      validatePlaybook(p);
      const row = {
        id: p.id || nextId('playbook'),
        name: p.name,
        project: p.project === undefined ? null : p.project,
        preconditions: p.preconditions || '',
        steps: p.steps,
        verify_command: p.verify_command !== undefined ? p.verify_command : null,
        success_count: Math.max(0, Math.trunc(Number(p.success_count) || 0)),
        fail_count: Math.max(0, Math.trunc(Number(p.fail_count) || 0)),
        last_applied_at: p.last_applied_at !== undefined ? p.last_applied_at : null,
        status: p.status || 'candidate',
        created_from_pattern_id: p.created_from_pattern_id || null,
        created_at: p.created_at,
      };
      return rowToPlaybook(upsert('playbook', row));
    },

    getPlaybook(id) {
      return rowToPlaybook(state.playbook.get(String(id)));
    },

    getPlaybookByPattern(patternId) {
      for (const row of state.playbook.values()) {
        if (row.created_from_pattern_id === String(patternId)) return rowToPlaybook(row);
      }
      return null;
    },

    updatePlaybook(id, patch = {}) {
      const existing = store.getPlaybook(id);
      if (!existing) return null;
      const next = { ...existing, ...patch, id: existing.id };
      return rowToPlaybook(upsert('playbook', next));
    },

    listPlaybooks({ project, status } = {}) {
      const out = [];
      for (const row of state.playbook.values()) {
        const p = rowToPlaybook(row);
        if (project !== undefined && p.project !== project) continue;
        if (status !== undefined && p.status !== status) continue;
        out.push(p);
      }
      out.sort((a, b) => a.id.localeCompare(b.id));
      return out;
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
        archivedEpisodes: archivedEpisodes.size,
        facts: state.fact.size,
        forgottenFacts: forgotten,
        supersededFacts: superseding.size,
        patterns: state.pattern.size,
        links: links.size,
        playbooks: state.playbook.size,
      };
    },

    schemaVersion() {
      return SCHEMA_VERSION;
    },
  };

  return store;
}

module.exports = { openJsonlStore };
