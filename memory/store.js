#!/usr/bin/env node
'use strict';

/**
 * Backend detection and the swappable storage interface for the memory core.
 *
 * One store interface, two backends:
 *
 *   - 'sqlite' (preferred): Node's built-in node:sqlite DatabaseSync, one
 *     file at <dir>/memory.db, FTS5 full-text search. Requires Node >= 22.5
 *     (flagged) / >= 23 (unflagged) AND a build with FTS5 compiled in —
 *     both are probed empirically at open time, never assumed from the
 *     version string.
 *   - 'jsonl'  (fallback): zero-dependency log-structured JSONL store
 *     (<dir>/memory.jsonl) with an in-memory inverted index persisted
 *     alongside (<dir>/memory-index.json). Scored token-overlap search with
 *     the same ranking contract as the FTS5 backend.
 *
 * Set HANDOFF_MEMORY_DIR to override the store directory (default
 * ~/.local/share/handoff — deliberately outside ~/.claude so Codex and
 * other tools share the same brain). Set HANDOFF_MEMORY_BACKEND to
 * 'sqlite'|'jsonl' to force a backend (tests use this to run the same
 * contract suite against both).
 *
 * The store interface (implemented identically by both backends, pinned by
 * tests/memory/store-contract.js):
 *
 *   init()                              create schema / load state
 *   close()
 *   beginBatch() / endBatch({failed})   bracket bulk writes (the importer):
 *                                          jsonl defers index persistence,
 *                                          sqlite uses one transaction;
 *                                          endBatch rolls back / forces an
 *                                          index rebuild when failed=true
 *   insertEpisode(ep)                   -> row (validated; ep.notes rides along)
 *   getEpisode(id) / deleteEpisode(id)  -> row | null  (real DELETE)
 *   findEpisodes({project, goal})       -> rows matching exactly (the
 *                                          migrator's idempotency lookup)
 *   openEpisodes({project?})            -> episodes with no ended_at,
 *                                          newest first (notes anchoring)
 *   appendEpisodeNote(id, text, at)     -> row | null (timestamped append)
 *   archiveEpisode(id, at)              -> moves to the archive (NOT a
 *                                          delete); listArchivedEpisodes()
 *   insertFact(f)                       -> row; facts are bi-temporal:
 *                                          valid_from (default created_at)
 *                                          and valid_to (null = still true;
 *                                          supersession sets it)
 *   getFact(id)                         -> row | null (includes forgotten,
 *                                          superseded, and no-longer-valid rows)
 *   findFacts({subject, project})       -> rows matching subject
 *                                          (case-insensitive) + project
 *                                          (exact; null = global only)
 *   updateFact(id, patch)               -> row | null (confirm/forget/
 *                                          supersede-time paths; patch may
 *                                          set valid_to)
 *   insertPattern(p) / updatePattern(id, patch) -> row | null (p may carry
 *                                          a verify_command for playbook
 *                                          promotion)
 *   getPattern(id) / getPatternByFingerprint(fp) / deletePattern(id)
 *   insertLink(l) / getLink(from,to,kind) / getLinksFor(id, {minStrength})
 *                                       associative edges between any two
 *                                          memory ids, kind in
 *                                          same-entity|same-file|co-occurs|
 *                                          curated, strength in [0,1]
 *   updateLink(id, {strength})
 *   insertPlaybook(p) / getPlaybook(id) / getPlaybookByPattern(patternId)
 *   updatePlaybook(id, patch) / listPlaybooks({project?, status?})
 *   searchTokens({tokens, project, kinds, cap})
 *                                       -> [{kind, id, score}] ranked text
 *                                          matches (score in (0,1]; includes
 *                                          forgotten + superseded rows —
 *                                          recall.js partitions them)
 *   allSearchTexts()                    -> [{kind, id, project, forgotten,
 *                                          text}] corpus scan for link
 *                                          seeding (personal-scale O(N))
 *   counts()                            -> per-table tallies incl. forgotten,
 *                                          superseded, links, playbooks,
 *                                          archived episodes
 *   schemaVersion()                     -> number
 *   meta: { backend, dir, reason }      backend name, dir, why it was chosen
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_DIR = path.join(os.homedir(), '.local', 'share', 'handoff');
const SQLITE_PROBE_DB = ':memory:';

let cachedDetection = null;

/**
 * Probe node:sqlite + FTS5 empirically in a throwaway in-memory database.
 * A require() that throws (Node < 22.5, or the module compiled out) and an
 * FTS5 CREATE that throws (build without the extension) are the two
 * distinct failure modes; the reason string names which one fired so
 * status output can say what was withheld and why.
 */
function detectBackend() {
  if (cachedDetection) return cachedDetection;

  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (err) {
    cachedDetection = {
      name: 'jsonl',
      reason: `node:sqlite unavailable (${err.code || err.message}); using JSONL store`,
    };
    return cachedDetection;
  }

  try {
    const probe = new DatabaseSync(SQLITE_PROBE_DB);
    probe.exec('CREATE VIRTUAL TABLE t USING fts5(x)');
    probe.close();
    cachedDetection = { name: 'sqlite', reason: 'node:sqlite with FTS5 available' };
  } catch (err) {
    cachedDetection = {
      name: 'jsonl',
      reason: `node:sqlite present but FTS5 missing (${err.message}); using JSONL store`,
    };
  }
  return cachedDetection;
}

function resolveDir(dir) {
  const raw = dir || process.env.HANDOFF_MEMORY_DIR || DEFAULT_DIR;
  return path.resolve(raw);
}

function resolveBackendName(backend) {
  const forced = backend || process.env.HANDOFF_MEMORY_BACKEND;
  if (forced === 'sqlite' || forced === 'jsonl') return forced;
  return detectBackend().name;
}

/** opts: { dir, backend, readOnly }. `readOnly` is for callers that only
 * read (SessionStart recall): sqlite then opens without writing anything. */
function openStore(opts = {}) {
  const dir = resolveDir(opts.dir);
  const backendName = resolveBackendName(opts.backend);
  fs.mkdirSync(dir, { recursive: true });

  if (backendName === 'sqlite') {
    const { openSqliteStore } = require('./sqlite-backend.js');
    return openSqliteStore(dir, detectBackend().reason, { readOnly: Boolean(opts.readOnly) });
  }
  const { openJsonlStore } = require('./jsonl-backend.js');
  return openJsonlStore(dir, detectBackend().reason);
}

module.exports = { openStore, detectBackend, DEFAULT_DIR };
