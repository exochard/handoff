#!/usr/bin/env node
'use strict';

/**
 * Shared text tokenization for the memory core. Used by the JSONL backend's
 * inverted index, by the sqlite backend's FTS query construction, and by
 * recall.js query parsing — one tokenizer keeps the two backends' ranking
 * contract comparable.
 *
 * Mechanical, deliberately dumb: lowercase, split on non-alphanumerics,
 * drop empties and one-character tokens, dedupe (callers choose order
 * preservation via Set insertion). A light suffix strip (porter-ish, not
 * porter) keeps "migrations"/"migration" overlapping for the JSONL backend;
 * the sqlite backend's FTS5 table uses the real porter tokenizer, which
 * stems further. The ranking contract both backends implement is about
 * shape and ordering, not byte-identical token streams.
 */

const MIN_TOKEN_LEN = 2;

function stripSuffix(token) {
  if (token.length <= 5) return token;
  if (token.endsWith('ing') && token.length > 6) return token.slice(0, -3);
  if (token.endsWith('ies') && token.length > 5) return token.slice(0, -3) + 'y';
  if (token.endsWith('ed') && token.length > 5) return token.slice(0, -2);
  if (token.endsWith('es') && token.length > 5) return token.slice(0, -2);
  if (token.endsWith('s')) return token.slice(0, -1);
  return token;
}

function tokenize(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const raw = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((t) => stripSuffix(t))
    .filter((t) => t.length >= MIN_TOKEN_LEN);
  return [...new Set(raw)];
}

module.exports = { tokenize };
