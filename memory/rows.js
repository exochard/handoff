#!/usr/bin/env node
'use strict';

/**
 * Shared row mappers and searchable-text builders for both storage
 * backends, so the sqlite and jsonl shapes can never drift apart. Every
 * mapper normalizes raw storage rows (sqlite TEXT-affinity quirks, jsonl
 * schemaless lines) into the canonical store-interface shape, filling
 * defaults for fields older stores lack (jsonl "migrates" by read-time
 * normalization; sqlite migrates via schema.js).
 */

const KIND_ID_PREFIXES = [
  ['ep-', 'episode'],
  ['fact-', 'fact'],
  ['pat-', 'pattern'],
  ['pb-', 'playbook'],
  ['link-', 'link'],
];

/** Kind encoded by an id prefix; used by link traversal. */
function idKind(id) {
  const s = String(id || '');
  for (const [prefix, kind] of KIND_ID_PREFIXES) {
    if (s.startsWith(prefix)) return kind;
  }
  return null;
}

/** The text a row contributes to full-text search / link seeding. */
function searchTextFor(kind, row) {
  if (kind === 'fact') return `${row.subject}\n${row.content}`;
  if (kind === 'episode') {
    return `${row.goal}\n${row.outcome || ''}\n${row.digest || ''}\n${row.notes || ''}`;
  }
  if (kind === 'playbook') return `${row.name}\n${row.preconditions || ''}\n${row.steps || ''}`;
  return row.content;
}

function rowToEpisode(r) {
  if (!r) return null;
  return {
    id: r.id, project: r.project, project_path: r.project_path, branch: r.branch,
    started_at: r.started_at, ended_at: r.ended_at, goal: r.goal, outcome: r.outcome,
    digest: r.digest, source: r.source, notes: r.notes || '',
  };
}

function rowToFact(r) {
  if (!r) return null;
  return {
    id: r.id, project: r.project, kind: r.kind, subject: r.subject, content: r.content,
    confidence: r.confidence, created_at: r.created_at, last_confirmed_at: r.last_confirmed_at,
    source_episode_id: r.source_episode_id, supersedes_id: r.supersedes_id,
    forgotten: r.forgotten === 1 || r.forgotten === true,
    // Bi-temporal bounds: valid_from defaults to created_at (a fact is true
    // from when it was recorded unless told otherwise), valid_to stays null
    // while the fact remains true.
    valid_from: r.valid_from || r.created_at,
    valid_to: r.valid_to !== undefined ? r.valid_to : null,
  };
}

function rowToPattern(r) {
  if (!r) return null;
  return {
    id: r.id, project: r.project, fingerprint: r.fingerprint, kind: r.kind,
    content: r.content, success_count: r.success_count, fail_count: r.fail_count,
    last_seen_at: r.last_seen_at, confidence: r.confidence,
    verify_command: r.verify_command !== undefined ? r.verify_command : null,
  };
}

function rowToLink(r) {
  if (!r) return null;
  return {
    id: r.id, from_kind: r.from_kind, from_id: r.from_id,
    to_kind: r.to_kind, to_id: r.to_id,
    kind: r.kind, strength: r.strength, created_at: r.created_at,
  };
}

function rowToPlaybook(r) {
  if (!r) return null;
  return {
    id: r.id, name: r.name, project: r.project !== undefined ? r.project : null,
    preconditions: r.preconditions || '', steps: r.steps || '',
    verify_command: r.verify_command !== undefined ? r.verify_command : null,
    success_count: r.success_count || 0, fail_count: r.fail_count || 0,
    last_applied_at: r.last_applied_at !== undefined ? r.last_applied_at : null,
    status: r.status || 'candidate',
    created_from_pattern_id: r.created_from_pattern_id !== undefined ? r.created_from_pattern_id : null,
    created_at: r.created_at,
  };
}

/**
 * The allSearchTexts() entry shape (the contract is pinned in store.js):
 * one corpus row's search material per kind. `label` is the human-facing
 * name, `createdAt` the kind's recency timestamp, `text` what tokenization
 * indexes. Both backends shape their rows through here so the contract
 * cannot drift between them.
 */
function corpusEntry(kind, row, text) {
  return {
    kind, id: row.id, project: row.project,
    forgotten: kind === 'fact' ? row.forgotten === 1 : false,
    label: kind === 'fact' ? row.subject
      : kind === 'episode' ? row.goal
      : kind === 'pattern' ? row.content
      : row.name,
    createdAt: kind === 'episode' ? row.started_at
      : kind === 'pattern' ? row.last_seen_at
      : row.created_at,
    text,
  };
}

module.exports = {
  idKind,
  searchTextFor,
  corpusEntry,
  rowToEpisode,
  rowToFact,
  rowToPattern,
  rowToLink,
  rowToPlaybook,
};
