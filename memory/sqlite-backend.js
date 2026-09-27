#!/usr/bin/env node
'use strict';

/**
 * SQLite storage backend (node:sqlite DatabaseSync) for the memory core.
 *
 * One file, <dir>/memory.db. FTS5 virtual table memory_fts holds every
 * searchable text with kind/row_id labels for join-back and removal. Facts
 * keep their FTS row when forgotten (tombstones must stay matchable);
 * episodes and patterns lose theirs on real DELETE; archived episodes keep
 * theirs (the archive is a move, not a disappearance — old text stays
 * searchable via the archive table).
 *
 * searchTokens() returns up to `cap` candidates ranked by FTS5 bm25,
 * normalized so the best match scores 1 — the JSONL backend normalizes its
 * token-overlap scores the same way, which is the "same ranking contract"
 * both backends are pinned to: shape and ordering, not identical scores.
 */

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const {
  SCHEMA_VERSION,
  migrate,
  validateEpisode,
  validateFact,
  validatePattern,
  validateLink,
  validatePlaybook,
} = require('./schema.js');
const { createBatchBracket } = require('./batch-bracket.js');
const {
  idKind,
  searchTextFor,
  corpusEntry,
  rowToEpisode,
  rowToFact,
  rowToPattern,
  rowToLink,
  rowToPlaybook,
} = require('./rows.js');

const EPISODE_COLS = 'id, project, project_path, branch, started_at, ended_at, goal, outcome, digest, source, notes';

const BUSY_TIMEOUT_MS = 2000;

/**
 * Writers: a busy timeout, because SessionEnd hooks of parallel sessions
 * write at once and without one the loser failed with "database is locked"
 * and lost its episode; WAL so readers do not block the writer. A store
 * that cannot switch (read-only file or directory) keeps its current mode.
 *
 * Readers (SessionStart recall) never write: no pragma, no migration while
 * the schema is current. A WAL store in a directory nobody can write has no
 * -shm file and cannot get one, so a plain read-only open fails; no writer
 * can change it either, so it is opened immutable.
 */
const SQLITE_READONLY = 8;
const SQLITE_CANTOPEN = 14;

/**
 * Immutable skips all locking, so it is only safe when no writer can exist:
 * the plain read-only open failed because the store is read-only or cannot
 * be opened (a WAL store with no -shm file), and nobody can write its
 * directory. Anything else, SQLITE_BUSY above all, is a real error.
 */
function immutableFallbackAllowed(err, dir) {
  const primary = err && typeof err.errcode === 'number' ? err.errcode & 0xff : null;
  if (primary !== SQLITE_READONLY && primary !== SQLITE_CANTOPEN) return false;
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return false;
  } catch {
    return true;
  }
}

function openDatabase(dbFile, readOnly) {
  const { DatabaseSync } = require('node:sqlite');
  if (!readOnly) {
    const db = new DatabaseSync(dbFile, { timeout: BUSY_TIMEOUT_MS });
    try {
      if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal') db.exec('PRAGMA journal_mode=WAL');
    } catch {
      /* read-only store: continue in the current journal mode */
    }
    migrate(db);
    return db;
  }
  let db = null;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    db.prepare('SELECT 1 FROM schema_meta LIMIT 1').get();
  } catch (err) {
    if (db) db.close();
    if (!immutableFallbackAllowed(err, path.dirname(dbFile))) throw err;
    const url = pathToFileURL(dbFile);
    url.searchParams.set('immutable', '1');
    db = new DatabaseSync(url, { readOnly: true });
  }
  const row = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get('schema_version');
  if (Number(row ? row.value : 0) < SCHEMA_VERSION) {
    // An older schema needs its migration before reads can rely on it.
    db.close();
    return openDatabase(dbFile, false);
  }
  return db;
}

function openSqliteStore(dir, reason, { readOnly = false } = {}) {
  const dbFile = path.join(dir, 'memory.db');
  const db = openDatabase(dbFile, readOnly);

  const stmts = {
    nextSeq: db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1 RETURNING value'),
    insertEpisode: db.prepare(
      `INSERT INTO episodes (${EPISODE_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ),
    getEpisode: db.prepare('SELECT * FROM episodes WHERE id = ?'),
    findEpisodes: db.prepare('SELECT * FROM episodes WHERE project = ? AND goal = ?'),
    openEpisodesAny: db.prepare('SELECT * FROM episodes WHERE ended_at IS NULL ORDER BY started_at DESC, id DESC'),
    openEpisodesForProject: db.prepare('SELECT * FROM episodes WHERE ended_at IS NULL AND project = ? ORDER BY started_at DESC, id DESC'),
    deleteEpisode: db.prepare('DELETE FROM episodes WHERE id = ?'),
    appendEpisodeNote: db.prepare('UPDATE episodes SET notes = notes || ? WHERE id = ? RETURNING *'),
    archiveEpisode: db.prepare('DELETE FROM episodes WHERE id = ? RETURNING *'),
    insertArchivedEpisode: db.prepare(
      `INSERT INTO archived_episodes (${EPISODE_COLS}, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ),
    listArchivedEpisodes: db.prepare('SELECT * FROM archived_episodes ORDER BY started_at'),
    insertFact: db.prepare(
      'INSERT INTO facts (id, project, kind, subject, content, confidence, created_at, last_confirmed_at, source_episode_id, supersedes_id, forgotten, valid_from, valid_to) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)'
    ),
    getFact: db.prepare('SELECT * FROM facts WHERE id = ?'),
    findFactsBySubject: db.prepare('SELECT * FROM facts WHERE lower(subject) = lower(?) AND project IS ?'),
    updateFact: db.prepare(
      'UPDATE facts SET last_confirmed_at = ?, forgotten = ?, confidence = ?, content = ?, valid_from = ?, valid_to = ? WHERE id = ? RETURNING *'
    ),
    insertPattern: db.prepare(
      'INSERT INTO patterns (id, project, fingerprint, kind, content, success_count, fail_count, last_seen_at, confidence, verify_command) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    getPattern: db.prepare('SELECT * FROM patterns WHERE id = ?'),
    getPatternByFingerprint: db.prepare('SELECT * FROM patterns WHERE fingerprint = ?'),
    updatePattern: db.prepare(
      'UPDATE patterns SET kind = ?, content = ?, success_count = ?, fail_count = ?, last_seen_at = ?, confidence = ?, project = ?, verify_command = ? WHERE id = ? RETURNING *'
    ),
    deletePattern: db.prepare('DELETE FROM patterns WHERE id = ?'),
    insertLink: db.prepare(
      'INSERT INTO links (id, from_kind, from_id, to_kind, to_id, kind, strength, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    getLinkById: db.prepare('SELECT * FROM links WHERE id = ?'),
    getLink: db.prepare('SELECT * FROM links WHERE from_id = ? AND to_id = ? AND kind = ?'),
    getLinksFor: db.prepare('SELECT * FROM links WHERE (from_id = ? OR to_id = ?) AND strength >= ? ORDER BY strength DESC, id'),
    updateLink: db.prepare('UPDATE links SET strength = ? WHERE id = ? RETURNING *'),
    insertPlaybook: db.prepare(
      'INSERT INTO playbooks (id, name, project, preconditions, steps, verify_command, success_count, fail_count, last_applied_at, status, created_from_pattern_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    getPlaybook: db.prepare('SELECT * FROM playbooks WHERE id = ?'),
    getPlaybookByPattern: db.prepare('SELECT * FROM playbooks WHERE created_from_pattern_id = ?'),
    updatePlaybook: db.prepare(
      'UPDATE playbooks SET name = ?, project = ?, preconditions = ?, steps = ?, verify_command = ?, success_count = ?, fail_count = ?, last_applied_at = ?, status = ? WHERE id = ? RETURNING *'
    ),
    listPlaybooks: db.prepare('SELECT * FROM playbooks ORDER BY id'),
    ftsInsert: db.prepare('INSERT INTO memory_fts (text, kind, row_id) VALUES (?, ?, ?)'),
    ftsDelete: db.prepare('DELETE FROM memory_fts WHERE kind = ? AND row_id = ?'),
    countEpisodes: db.prepare('SELECT COUNT(*) AS n FROM episodes'),
    countArchivedEpisodes: db.prepare('SELECT COUNT(*) AS n FROM archived_episodes'),
    countFacts: db.prepare('SELECT COUNT(*) AS n FROM facts'),
    countForgottenFacts: db.prepare('SELECT COUNT(*) AS n FROM facts WHERE forgotten = 1'),
    countSupersededFacts: db.prepare(
      'SELECT COUNT(*) AS n FROM facts f WHERE EXISTS (SELECT 1 FROM facts s WHERE s.supersedes_id = f.id)'
    ),
    countPatterns: db.prepare('SELECT COUNT(*) AS n FROM patterns'),
    countLinks: db.prepare('SELECT COUNT(*) AS n FROM links'),
    countPlaybooks: db.prepare('SELECT COUNT(*) AS n FROM playbooks'),
    allFactsText: db.prepare('SELECT id, project, forgotten, subject AS label, created_at AS createdAt FROM facts'),
    allEpisodesText: db.prepare('SELECT id, project, goal AS label, started_at AS createdAt FROM episodes'),
    allPatternsText: db.prepare('SELECT id, project, content AS label, last_seen_at AS createdAt FROM patterns'),
    allPlaybooksText: db.prepare('SELECT id, project, name AS label, created_at AS createdAt FROM playbooks'),
  };

  function nextId(kind) {
    const key = `seq:${kind}`;
    // RETURNING requires .get() (run() only reports changes/lastInsertRowid).
    const row = stmts.nextSeq.get(key, '1');
    return `${kind}-${Number(row.value)}`;
  }

  function getRaw(kind, id) {
    if (kind === 'episode') return stmts.getEpisode.get(id);
    if (kind === 'fact') return stmts.getFact.get(id);
    if (kind === 'pattern') return stmts.getPattern.get(id);
    if (kind === 'playbook') return stmts.getPlaybook.get(id);
    return null;
  }

  function projectOf(kind, id) {
    const row = getRaw(kind, id);
    return row ? row.project : undefined;
  }

  function reindex(kind, row) {
    stmts.ftsDelete.run(kind, row.id);
    stmts.ftsInsert.run(searchTextFor(kind, row), kind, row.id);
  }

  // Bulk writes (the importer) run in one transaction instead of
  // autocommitting (and fsyncing) every statement; the outermost endBatch
  // commits, or rolls everything back if any bracketed section failed.
  const batch = createBatchBracket({
    onFirstBegin: () => db.exec('BEGIN'),
    onLastEnd: (failed) => db.exec(failed ? 'ROLLBACK' : 'COMMIT'),
  });

  const store = {
    backend: 'sqlite',
    dir,
    dbFile,
    reason,

    init() { /* schema created at open */ },

    beginBatch() {
      batch.begin();
    },

    endBatch({ failed = false } = {}) {
      batch.end(failed);
    },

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
        notes: ep.notes || '',
      };
      stmts.insertEpisode.run(
        row.id, row.project, row.project_path, row.branch, row.started_at,
        row.ended_at, row.goal, row.outcome, row.digest, row.source, row.notes
      );
      stmts.ftsInsert.run(searchTextFor('episode', row), 'episode', row.id);
      return rowToEpisode(stmts.getEpisode.get(row.id));
    },

    getEpisode(id) {
      return rowToEpisode(stmts.getEpisode.get(String(id)));
    },

    findEpisodes({ project, goal } = {}) {
      if (typeof project !== 'string' || typeof goal !== 'string') return [];
      return stmts.findEpisodes.all(project, goal).map(rowToEpisode);
    },

    openEpisodes({ project } = {}) {
      const rows = project === undefined
        ? stmts.openEpisodesAny.all()
        : stmts.openEpisodesForProject.all(project);
      return rows.map(rowToEpisode);
    },

    appendEpisodeNote(id, text, at) {
      const line = `[${at}] ${text}\n`;
      const row = stmts.appendEpisodeNote.get(line, String(id));
      if (!row) return null;
      // notes are part of the searchable text — keep FTS in sync
      reindex('episode', rowToEpisode(row));
      return rowToEpisode(row);
    },

    archiveEpisode(id, at) {
      const row = stmts.archiveEpisode.get(String(id));
      if (!row) return null;
      stmts.insertArchivedEpisode.run(
        row.id, row.project, row.project_path, row.branch, row.started_at,
        row.ended_at, row.goal, row.outcome, row.digest, row.source, row.notes || '',
        at || new Date().toISOString()
      );
      stmts.ftsDelete.run('episode', String(id));
      return rowToEpisode(row);
    },

    listArchivedEpisodes() {
      return stmts.listArchivedEpisodes.all().map(rowToEpisode);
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
        valid_from: f.valid_from || f.created_at,
        valid_to: f.valid_to !== undefined ? f.valid_to : null,
      };
      stmts.insertFact.run(
        row.id, row.project, row.kind, row.subject, row.content, row.confidence,
        row.created_at, row.last_confirmed_at, row.source_episode_id, row.supersedes_id,
        row.valid_from, row.valid_to
      );
      stmts.ftsInsert.run(searchTextFor('fact', row), 'fact', row.id);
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
        valid_from: patch.valid_from !== undefined ? patch.valid_from : existing.valid_from,
        valid_to: patch.valid_to !== undefined ? patch.valid_to : (existing.valid_to ?? null),
      };
      const row = stmts.updateFact.get(
        next.last_confirmed_at, next.forgotten, next.confidence, next.content,
        next.valid_from, next.valid_to, String(id)
      );
      if (patch.content !== undefined) reindex('fact', rowToFact(row));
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
        verify_command: p.verify_command !== undefined ? p.verify_command : null,
      };
      stmts.insertPattern.run(
        row.id, row.project, row.fingerprint, row.kind, row.content,
        row.success_count, row.fail_count, row.last_seen_at, row.confidence, row.verify_command
      );
      stmts.ftsInsert.run(searchTextFor('pattern', row), 'pattern', row.id);
      return rowToPattern(stmts.getPattern.get(row.id));
    },

    updatePattern(id, patch = {}) {
      const existing = store.getPattern(id);
      if (!existing) return null;
      const next = { ...existing, ...patch, id: existing.id, fingerprint: existing.fingerprint };
      const row = stmts.updatePattern.get(
        next.kind, next.content, next.success_count, next.fail_count,
        next.last_seen_at, next.confidence, next.project, next.verify_command, String(id)
      );
      reindex('pattern', rowToPattern(row));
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

    allSearchTexts() {
      const out = [];
      for (const kind of ['fact', 'episode', 'pattern', 'playbook']) {
        const table = kind === 'fact' ? stmts.allFactsText
          : kind === 'episode' ? stmts.allEpisodesText
          : kind === 'pattern' ? stmts.allPatternsText
          : stmts.allPlaybooksText;
        for (const r of table.all()) {
          const row = getRaw(kind, r.id);
          if (!row) continue;
          out.push(corpusEntry(kind, row, searchTextFor(kind, row)));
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
      stmts.insertLink.run(
        row.id, row.from_kind, row.from_id, row.to_kind, row.to_id,
        row.kind, row.strength, row.created_at
      );
      return rowToLink(stmts.getLinkById.get(row.id));
    },

    getLink(fromId, toId, kind) {
      return rowToLink(stmts.getLink.get(String(fromId), String(toId), kind || 'co-occurs'));
    },

    getLinksFor(id, { minStrength = 0 } = {}) {
      return stmts.getLinksFor.all(String(id), String(id), Number(minStrength) || 0).map(rowToLink);
    },

    updateLink(id, patch = {}) {
      const strength = patch.strength === undefined ? null : Number(patch.strength);
      if (strength === null || !Number.isFinite(strength)) return null;
      return rowToLink(stmts.updateLink.get(strength, String(id)));
    },

    insertPlaybook(p) {
      validatePlaybook(p);
      const row = {
        id: p.id || nextId('pb'),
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
      stmts.insertPlaybook.run(
        row.id, row.name, row.project, row.preconditions, row.steps, row.verify_command,
        row.success_count, row.fail_count, row.last_applied_at, row.status,
        row.created_from_pattern_id, row.created_at
      );
      return rowToPlaybook(stmts.getPlaybook.get(row.id));
    },

    getPlaybook(id) {
      return rowToPlaybook(stmts.getPlaybook.get(String(id)));
    },

    getPlaybookByPattern(patternId) {
      return rowToPlaybook(stmts.getPlaybookByPattern.get(String(patternId)));
    },

    updatePlaybook(id, patch = {}) {
      const existing = store.getPlaybook(id);
      if (!existing) return null;
      const next = { ...existing, ...patch, id: existing.id };
      const row = stmts.updatePlaybook.get(
        next.name, next.project, next.preconditions, next.steps, next.verify_command,
        next.success_count, next.fail_count, next.last_applied_at, next.status, String(id)
      );
      reindex('playbook', rowToPlaybook(row));
      return rowToPlaybook(row);
    },

    listPlaybooks({ project, status } = {}) {
      return stmts.listPlaybooks.all()
        .map(rowToPlaybook)
        .filter((p) => (project === undefined || p.project === project) &&
                       (status === undefined || p.status === status));
    },

    counts() {
      return {
        episodes: stmts.countEpisodes.get().n,
        archivedEpisodes: stmts.countArchivedEpisodes.get().n,
        facts: stmts.countFacts.get().n,
        forgottenFacts: stmts.countForgottenFacts.get().n,
        supersededFacts: stmts.countSupersededFacts.get().n,
        patterns: stmts.countPatterns.get().n,
        links: stmts.countLinks.get().n,
        playbooks: stmts.countPlaybooks.get().n,
      };
    },

    schemaVersion() {
      return SCHEMA_VERSION;
    },
  };

  return store;
}

module.exports = { openSqliteStore, immutableFallbackAllowed };
