#!/usr/bin/env node
'use strict';

/**
 * SQLite storage backend (node:sqlite DatabaseSync) for the memory core.
 *
 * One file, <dir>/memory.db. FTS5 virtual table memory_fts holds every
 * searchable text (facts: subject + content; episodes: goal + outcome +
 * digest; patterns: content) with kind/row_id labels for join-back and
 * removal. Facts keep their FTS row when forgotten (tombstones must stay
 * matchable); episodes and patterns lose theirs on real DELETE.
 *
 * searchTokens() returns up to `cap` candidates ranked by FTS5 bm25,
 * normalized so the best match scores 1 — the JSONL backend normalizes its
 * token-overlap scores the same way, which is the "same ranking contract"
 * both backends are pinned to: shape and ordering, not identical scores.
 */

const path = require('path');
const {
  SCHEMA_VERSION,
  migrate,
  validateEpisode,
  validateFact,
  validatePattern,
} = require('./schema.js');
const { tokenize } = require('./tokenize.js');

function ftsTextFor(kind, row) {
  if (kind === 'fact') return `${row.subject}\n${row.content}`;
  if (kind === 'episode') return `${row.goal}\n${row.outcome || ''}\n${row.digest || ''}`;
  return row.content;
}

function rowToEpisode(r) {
  if (!r) return null;
  return {
    id: r.id, project: r.project, project_path: r.project_path, branch: r.branch,
    started_at: r.started_at, ended_at: r.ended_at, goal: r.goal, outcome: r.outcome,
    digest: r.digest, source: r.source,
  };
}

function rowToFact(r) {
  if (!r) return null;
  return {
    id: r.id, project: r.project, kind: r.kind, subject: r.subject, content: r.content,
    confidence: r.confidence, created_at: r.created_at, last_confirmed_at: r.last_confirmed_at,
    source_episode_id: r.source_episode_id, supersedes_id: r.supersedes_id,
    forgotten: r.forgotten === 1,
  };
}

function rowToPattern(r) {
  if (!r) return null;
  return {
    id: r.id, project: r.project, fingerprint: r.fingerprint, kind: r.kind,
    content: r.content, success_count: r.success_count, fail_count: r.fail_count,
    last_seen_at: r.last_seen_at, confidence: r.confidence,
  };
}

function openSqliteStore(dir, reason) {
  const { DatabaseSync } = require('node:sqlite');
  const dbFile = path.join(dir, 'memory.db');
  const db = new DatabaseSync(dbFile);
  migrate(db);

  const stmts = {
    nextSeq: db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 RETURNING value'),
    getSeq: db.prepare('SELECT value FROM schema_meta WHERE key = ?'),
    insertEpisode: db.prepare(
      'INSERT INTO episodes (id, project, project_path, branch, started_at, ended_at, goal, outcome, digest, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    getEpisode: db.prepare('SELECT * FROM episodes WHERE id = ?'),
    findEpisodes: db.prepare('SELECT * FROM episodes WHERE project = ? AND goal = ?'),
    deleteEpisode: db.prepare('DELETE FROM episodes WHERE id = ?'),
    insertFact: db.prepare(
      'INSERT INTO facts (id, project, kind, subject, content, confidence, created_at, last_confirmed_at, source_episode_id, supersedes_id, forgotten) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)'
    ),
    getFact: db.prepare('SELECT * FROM facts WHERE id = ?'),
    findFactsBySubject: db.prepare('SELECT * FROM facts WHERE lower(subject) = lower(?) AND project IS ?'),
    updateFact: db.prepare(
      'UPDATE facts SET last_confirmed_at = ?, forgotten = ?, confidence = ?, content = ? WHERE id = ? RETURNING *'
    ),
    insertPattern: db.prepare(
      'INSERT INTO patterns (id, project, fingerprint, kind, content, success_count, fail_count, last_seen_at, confidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    getPattern: db.prepare('SELECT * FROM patterns WHERE id = ?'),
    getPatternByFingerprint: db.prepare('SELECT * FROM patterns WHERE fingerprint = ?'),
    updatePattern: db.prepare(
      'UPDATE patterns SET kind = ?, content = ?, success_count = ?, fail_count = ?, last_seen_at = ?, confidence = ?, project = ? WHERE id = ? RETURNING *'
    ),
    deletePattern: db.prepare('DELETE FROM patterns WHERE id = ?'),
    ftsInsert: db.prepare('INSERT INTO memory_fts (text, kind, row_id) VALUES (?, ?, ?)'),
    ftsDelete: db.prepare('DELETE FROM memory_fts WHERE kind = ? AND row_id = ?'),
    countEpisodes: db.prepare('SELECT COUNT(*) AS n FROM episodes'),
    countFacts: db.prepare('SELECT COUNT(*) AS n FROM facts'),
    countForgottenFacts: db.prepare('SELECT COUNT(*) AS n FROM facts WHERE forgotten = 1'),
    countSupersededFacts: db.prepare(
      'SELECT COUNT(*) AS n FROM facts f WHERE EXISTS (SELECT 1 FROM facts s WHERE s.supersedes_id = f.id)'
    ),
    countPatterns: db.prepare('SELECT COUNT(*) AS n FROM patterns'),
  };

  // Separately-cached prepared statements keyed by table, for project
  // filtering of FTS hits (joining the FTS table per kind is simpler as a
  // plain per-table lookup via getEpisode/getFact/getPattern).
  function nextId(kind) {
    const key = `seq:${kind}`;
    // RETURNING requires .get() (run() only reports changes/lastInsertRowid).
    const row = stmts.nextSeq.get(key, '1');
    // schema_meta.value is TEXT; normalize whatever SQLite's affinity
    // handed back so ids stay numeric-sorted strings.
    return `${kind}-${Number(row.value)}`;
  }

  function projectOf(kind, id) {
    const row =
      kind === 'episode' ? stmts.getEpisode.get(id)
      : kind === 'fact' ? stmts.getFact.get(id)
      : stmts.getPattern.get(id);
    return row ? row.project : undefined;
  }

  const store = {
    backend: 'sqlite',
    dir,
    dbFile,
    reason,

    init() { /* schema created at open */ },

    close() {
      try { db.close(); } catch { /* already closed */ }
    },

    insertEpisode(ep) {
      validateEpisode(ep);
      const row = {
        id: ep.id || nextId('ep'),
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
      stmts.insertEpisode.run(
        row.id, row.project, row.project_path, row.branch, row.started_at,
        row.ended_at, row.goal, row.outcome, row.digest, row.source
      );
      stmts.ftsInsert.run(ftsTextFor('episode', row), 'episode', row.id);
      return row;
    },

    getEpisode(id) {
      return rowToEpisode(stmts.getEpisode.get(String(id)));
    },

    findEpisodes({ project, goal } = {}) {
      if (typeof project !== 'string' || typeof goal !== 'string') return [];
      return stmts.findEpisodes.all(project, goal).map(rowToEpisode);
    },

    deleteEpisode(id) {
      const existing = store.getEpisode(id);
      if (!existing) return null;
      stmts.deleteEpisode.run(String(id));
      stmts.ftsDelete.run('episode', String(id));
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
      };
      stmts.insertFact.run(
        row.id, row.project, row.kind, row.subject, row.content, row.confidence,
        row.created_at, row.last_confirmed_at, row.source_episode_id, row.supersedes_id
      );
      stmts.ftsInsert.run(ftsTextFor('fact', row), 'fact', row.id);
      return rowToFact(stmts.getFact.get(row.id));
    },

    getFact(id) {
      return rowToFact(stmts.getFact.get(String(id)));
    },

    findFacts({ subject, project } = {}) {
      if (typeof subject !== 'string' || subject.trim() === '') return [];
      const rows = stmts.findFactsBySubject.all(subject, project === undefined ? null : project);
      return rows.map(rowToFact);
    },

    updateFact(id, patch = {}) {
      const existing = store.getFact(id);
      if (!existing) return null;
      const next = {
        last_confirmed_at: patch.last_confirmed_at !== undefined ? patch.last_confirmed_at : existing.last_confirmed_at,
        forgotten: patch.forgotten !== undefined ? (patch.forgotten ? 1 : 0) : (existing.forgotten ? 1 : 0),
        confidence: patch.confidence !== undefined ? Number(patch.confidence) : existing.confidence,
        content: patch.content !== undefined ? patch.content : existing.content,
      };
      const row = stmts.updateFact.get(
        next.last_confirmed_at, next.forgotten, next.confidence, next.content, String(id)
      );
      if (patch.content !== undefined) {
        stmts.ftsDelete.run('fact', String(id));
        stmts.ftsInsert.run(ftsTextFor('fact', rowToFact(row)), 'fact', String(id));
      }
      return rowToFact(row);
    },

    getPattern(id) {
      return rowToPattern(stmts.getPattern.get(String(id)));
    },

    getPatternByFingerprint(fingerprint) {
      return rowToPattern(stmts.getPatternByFingerprint.get(String(fingerprint)));
    },

    insertPattern(p) {
      validatePattern(p);
      const row = {
        id: p.id || nextId('pat'),
        project: p.project === undefined ? null : p.project,
        fingerprint: p.fingerprint,
        kind: p.kind || 'worked',
        content: p.content,
        success_count: Math.max(0, Math.trunc(Number(p.success_count) || 0)),
        fail_count: Math.max(0, Math.trunc(Number(p.fail_count) || 0)),
        last_seen_at: p.last_seen_at,
        confidence: p.confidence === undefined ? 0.5 : Number(p.confidence),
      };
      stmts.insertPattern.run(
        row.id, row.project, row.fingerprint, row.kind, row.content,
        row.success_count, row.fail_count, row.last_seen_at, row.confidence
      );
      stmts.ftsInsert.run(ftsTextFor('pattern', row), 'pattern', row.id);
      return rowToPattern(stmts.getPattern.get(row.id));
    },

    updatePattern(id, patch = {}) {
      const existing = store.getPattern(id);
      if (!existing) return null;
      const next = { ...existing, ...patch, id: existing.id, fingerprint: existing.fingerprint };
      const row = stmts.updatePattern.get(
        next.kind, next.content, next.success_count, next.fail_count,
        next.last_seen_at, next.confidence, next.project, String(id)
      );
      stmts.ftsDelete.run('pattern', String(id));
      stmts.ftsInsert.run(ftsTextFor('pattern', rowToPattern(row)), 'pattern', String(id));
      return rowToPattern(row);
    },

    deletePattern(id) {
      const existing = store.getPattern(id);
      if (!existing) return null;
      stmts.deletePattern.run(String(id));
      stmts.ftsDelete.run('pattern', String(id));
      return existing;
    },

    searchTokens({ tokens = [], project, kinds, cap = 50 } = {}) {
      const clean = (tokens || []).filter((t) => typeof t === 'string' && t.length > 0);
      if (clean.length === 0) return [];
      // Quote every token so arbitrary query text cannot inject FTS5
      // operators; OR keeps recall-oriented behavior (more tokens matched =
      // better, not mandatory).
      const match = clean.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
      const rows = db.prepare(
        'SELECT kind, row_id AS id, bm25(memory_fts) AS rank FROM memory_fts WHERE memory_fts MATCH ? ORDER BY rank LIMIT ?'
      ).all(match, Math.max(cap, 1) * 4);

      const kindSet = Array.isArray(kinds) && kinds.length > 0 ? new Set(kinds) : null;
      // Project filter includes global (NULL-project) rows: recalling within
      // one project still benefits from memories recorded as global.
      const filtered = rows.filter((r) => {
        if (kindSet && !kindSet.has(r.kind)) return false;
        if (project !== undefined && project !== null) {
          const rowProject = projectOf(r.kind, r.id);
          if (rowProject !== project && rowProject !== null) return false;
        }
        return true;
      });

      const n = Math.min(filtered.length, cap);
      // Rank-normalized into (0, 1]: best match = 1, worst of the window =
      // 1/n. Same contract as the JSONL backend's coverage scores.
      return filtered.slice(0, n).map((r, i) => ({
        kind: r.kind,
        id: r.id,
        score: (n - i) / n,
      }));
    },

    counts() {
      const superseded = stmts.countSupersededFacts.get().n;
      return {
        episodes: stmts.countEpisodes.get().n,
        facts: stmts.countFacts.get().n,
        forgottenFacts: stmts.countForgottenFacts.get().n,
        supersededFacts: superseded,
        patterns: stmts.countPatterns.get().n,
      };
    },

    schemaVersion() {
      return SCHEMA_VERSION;
    },
  };

  return store;
}

module.exports = { openSqliteStore };
