#!/usr/bin/env node
'use strict';

/**
 * Schema constants and migrations, shared by both storage backends so the
 * sqlite DDL, the JSONL record shapes, and the write-path validators can
 * never drift apart.
 *
 * Four layers, per the memory-core design:
 *   - episodes  (episodic): one row per captured work session / segment.
 *   - facts     (semantic): individual remembered statements, project-scoped
 *                or global (project IS NULL). Supersession is a chain: the
 *                replacement row carries supersedes_id pointing at the row it
 *                replaces; a row is "superseded" iff some row points at it.
 *                Forgetting sets forgotten=1 — a tombstone kept so recall
 *                can say "you asked to forget this", never silently dropped.
 *   - patterns  (procedural): upserted by content fingerprint; worked/avoid
 *                stance with success/fail tallies.
 *   - working   memory is NOT here: the existing .handoff/checkpoint.json
 *                contract is untouched by the memory core.
 *
 * schema_meta holds the migration version for the sqlite backend; the JSONL
 * backend records the same version inside its index file, so both backends
 * answer schemaVersion() from one source of truth.
 */

const SCHEMA_VERSION = 1;

const EPISODE_SOURCES = ['session-end', 'pre-compact', 'post-compact', 'manual'];
const FACT_KINDS = ['fact', 'decision', 'entity'];
const PATTERN_KINDS = ['worked', 'avoid'];

const EPISODE_DDL = `
CREATE TABLE IF NOT EXISTS episodes (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  project_path TEXT,
  branch TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  goal TEXT NOT NULL,
  outcome TEXT,
  digest TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual'
);
`;

const FACTS_DDL = `
CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY,
  project TEXT,
  kind TEXT NOT NULL DEFAULT 'fact',
  subject TEXT NOT NULL,
  content TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.8,
  created_at TEXT NOT NULL,
  last_confirmed_at TEXT NOT NULL,
  source_episode_id TEXT,
  supersedes_id TEXT,
  forgotten INTEGER NOT NULL DEFAULT 0
);
`;

const PATTERNS_DDL = `
CREATE TABLE IF NOT EXISTS patterns (
  id TEXT PRIMARY KEY,
  project TEXT,
  fingerprint TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT 'worked',
  content TEXT NOT NULL,
  success_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  last_seen_at TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.5
);
`;

// One FTS5 table over every searchable text: facts (subject + content),
// episodes (goal + outcome + digest), patterns (content). kind/row_id are
// UNINDEXED labels used to join back to the base table and to remove rows
// when episodes/patterns are really deleted (facts keep their FTS row when
// forgotten — tombstones must stay matchable so recall can report them).
const FTS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  text,
  kind UNINDEXED,
  row_id UNINDEXED,
  tokenize='porter unicode61'
);
`;

const MIGRATIONS = [
  {
    version: 1,
    statements: [EPISODE_DDL, FACTS_DDL, PATTERNS_DDL, FTS_DDL],
  },
];

/**
 * Apply pending migrations to an open DatabaseSync handle. Idempotent:
 * each migration records its version in schema_meta before running, so a
 * crash mid-migration is not re-run (DDL here is all IF NOT EXISTS; the
 * version gate exists for future non-idempotent migrations).
 */
function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT)');
  const row = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get('schema_version');
  const current = row ? Number(row.value) : 0;
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    for (const statement of migration.statements) db.exec(statement);
    db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?)')
      .run('schema_version', String(migration.version));
  }
  return SCHEMA_VERSION;
}

// --- Validators: write paths reject bad enums loudly instead of storing
// them, so a typo in a hook integration fails in tests, not in recall.

function validateEnum(name, value, allowed) {
  if (!allowed.includes(value)) {
    throw new Error(`${name} must be one of ${allowed.join('|')}; got ${JSON.stringify(value)}`);
  }
}

function validateEpisode(ep) {
  if (!ep || typeof ep !== 'object') throw new Error('episode must be an object');
  if (typeof ep.goal !== 'string' || ep.goal.trim() === '') throw new Error('episode.goal is required');
  validateEnum('episode.source', ep.source || 'manual', EPISODE_SOURCES);
  if (typeof ep.project !== 'string' || ep.project.trim() === '') {
    throw new Error('episode.project is required');
  }
}

function validateFact(f) {
  if (!f || typeof f !== 'object') throw new Error('fact must be an object');
  if (typeof f.subject !== 'string' || f.subject.trim() === '') throw new Error('fact.subject is required');
  if (typeof f.content !== 'string' || f.content.trim() === '') throw new Error('fact.content is required');
  validateEnum('fact.kind', f.kind || 'fact', FACT_KINDS);
  const confidence = f.confidence === undefined ? 0.8 : Number(f.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new Error(`fact.confidence must be within [0, 1]; got ${JSON.stringify(f.confidence)}`);
  }
}

function validatePattern(p) {
  if (!p || typeof p !== 'object') throw new Error('pattern must be an object');
  if (typeof p.fingerprint !== 'string' || p.fingerprint.trim() === '') {
    throw new Error('pattern.fingerprint is required');
  }
  if (typeof p.content !== 'string' || p.content.trim() === '') throw new Error('pattern.content is required');
  validateEnum('pattern.kind', p.kind || 'worked', PATTERN_KINDS);
}

module.exports = {
  SCHEMA_VERSION,
  EPISODE_SOURCES,
  FACT_KINDS,
  PATTERN_KINDS,
  MIGRATIONS,
  migrate,
  validateEpisode,
  validateFact,
  validatePattern,
};
