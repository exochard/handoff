#!/usr/bin/env node
'use strict';

/**
 * Inverted-index machinery for the JSONL backend, split out so the backend
 * file itself stays under the family's 500-line ceiling.
 *
 * The index maps token -> Map<'<kind>:<id>', occurrences> for every live
 * row's searchable text, and is persisted alongside the log in
 * memory-index.json keyed to the log's line count (a stale index is
 * rebuilt and re-persisted on open). rowTokens is the reverse map
 * ('<kind>:<id>' -> Map<token, occurrences>) used to remove a row's
 * postings on delete/archive; it is ALWAYS rebuilt from the rows
 * themselves on open — the persisted index restores only the postings
 * direction, and trusting a half-reconstructed reverse map would leave
 * stale postings behind after deletes.
 */

const fs = require('fs');
const { tokenize } = require('./tokenize.js');
const { searchTextFor } = require('./rows.js');

function createTokenIndex(indexFile, schemaVersion) {
  const rowTokens = new Map();
  const index = new Map();

  function ref(kind, id) { return `${kind}:${id}`; }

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

  function persistIndex(lineCount) {
    const tokens = {};
    for (const [token, postings] of index) {
      tokens[token] = [...postings.entries()].map(([key, occurrences]) => {
        const [kind, ...rest] = key.split(':');
        return [kind, rest.join(':'), occurrences];
      });
    }
    const payload = { schemaVersion, lineCount, tokens };
    fs.writeFileSync(indexFile, JSON.stringify(payload), 'utf8');
  }

  function loadIndex(lineCount) {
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

  /** Rebuild from live rows; restore postings from disk when they match. */
  function rebuild(rowsByKind, lineCount) {
    rowTokens.clear();
    for (const [kind, rows] of Object.entries(rowsByKind)) {
      for (const row of rows.values()) rowTokens.set(ref(kind, row.id), computeRowTokens(kind, row));
    }
    if (!loadIndex(lineCount)) {
      index.clear();
      for (const [kind, rows] of Object.entries(rowsByKind)) {
        for (const row of rows.values()) indexRow(kind, row);
      }
    }
    persistIndex(lineCount);
  }

  return {
    index,
    ref,
    computeRowTokens,
    indexRow,
    unindexRow,
    persistIndex,
    rebuild,
  };
}

module.exports = { createTokenIndex };
