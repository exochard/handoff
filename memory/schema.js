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

const SCHEMA_VERSION = 2;

const EPISODE_SOURCES = ['session-end', 'pre-compact', 'post-compact', 'manual'];
const FACT_KINDS = ['fact', 'decision', 'entity'];
const PATTERN_KINDS = ['worked', 'avoid'];
const LINK_KINDS = ['same-entity', 'same-file', 'co-occurs', 'curated'];
const PLAYBOOK_STATUSES = ['candidate', 'verified', 'demoted'];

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

// --- v2: bi-temporal facts, episode notes, pattern verify commands, and
// the compounding-layer tables (links, playbooks, episode archive). ---

const LINKS_DDL = `
CREATE TABLE IF NOT EXISTS links (
  id TEXT PRIMARY KEY,
  from_kind TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_kind TEXT NOT NULL,
  to_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'co-occurs',
  strength REAL NOT NULL DEFAULT 0.5,
  created_at TEXT NOT NULL
);
`;

const PLAYBOOKS_DDL = `
CREATE TABLE IF NOT EXISTS playbooks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  project TEXT,
  preconditions TEXT NOT NULL DEFAULT '',
  steps TEXT NOT NULL,
  verify_command TEXT,
  success_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  last_applied_at TEXT,
  status TEXT NOT NULL DEFAULT 'candidate',
  created_from_pattern_id TEXT,
  created_at TEXT NOT NULL
);
`;

const ARCHIVED_EPISODES_DDL = `
CREATE TABLE IF NOT EXISTS archived_episodes (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  project_path TEXT,
  branch TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  goal TEXT NOT NULL,
  outcome TEXT,
  digest TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  notes TEXT NOT NULL DEFAULT '',
  archived_at TEXT NOT NULL
);
`;

const MIGRATIONS = [
  {
    version: 1,
    statements: [EPISODE_DDL, FACTS_DDL, PATTERNS_DDL, FTS_DDL],
  },
  {
    version: 2,
    statements: [
      // Bi-temporal facts: valid_from/valid_to bracket WHEN the fact is
      // true (valid interval [valid_from, valid_to), null = open). Falls
      // out of, and is wired into, the supersession chain.
      'ALTER TABLE facts ADD COLUMN valid_from TEXT',
      'ALTER TABLE facts ADD COLUMN valid_to TEXT',
      'UPDATE facts SET valid_from = created_at WHERE valid_from IS NULL',
      // Model-authored notes ride on episodes.
      "ALTER TABLE episodes ADD COLUMN notes TEXT NOT NULL DEFAULT ''",
      // Playbook promotion needs somewhere to carry a verify command.
      'ALTER TABLE patterns ADD COLUMN verify_command TEXT',
      LINKS_DDL,
      PLAYBOOKS_DDL,
      ARCHIVED_EPISODES_DDL,
    ],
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
    db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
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

function validateLink(l) {
  if (!l || typeof l !== 'object') throw new Error('link must be an object');
  for (const key of ['from_id', 'to_id', 'from_kind', 'to_kind']) {
    if (typeof l[key] !== 'string' || l[key].trim() === '') throw new Error(`link.${key} is required`);
  }
  if (l.from_id === l.to_id) throw new Error('link.from_id and link.to_id must differ');
  validateEnum('link.kind', l.kind || 'co-occurs', LINK_KINDS);
  const strength = l.strength === undefined ? 0.5 : Number(l.strength);
  if (!Number.isFinite(strength) || strength < 0 || strength > 1) {
    throw new Error(`link.strength must be within [0, 1]; got ${JSON.stringify(l.strength)}`);
  }
}

function validatePlaybook(p) {
  if (!p || typeof p !== 'object') throw new Error('playbook must be an object');
  if (typeof p.name !== 'string' || p.name.trim() === '') throw new Error('playbook.name is required');
  if (typeof p.steps !== 'string' || p.steps.trim() === '') throw new Error('playbook.steps is required');
  validateEnum('playbook.status', p.status || 'candidate', PLAYBOOK_STATUSES);
}

module.exports = {
  SCHEMA_VERSION,
  EPISODE_SOURCES,
  FACT_KINDS,
  PATTERN_KINDS,
  LINK_KINDS,
  PLAYBOOK_STATUSES,
  MIGRATIONS,
  migrate,
  validateEpisode,
  validateFact,
  validatePattern,
  validateLink,
  validatePlaybook,
};
