#!/usr/bin/env node
'use strict';

/**
 * Deterministic shingled sketch similarity ("MinHash-ish", hand-rolled):
 *
 *   shingles(text, k)   token k-grams of the text
 *   sketch(text, size)  the `size` smallest sha1 hashes of the shingles
 *                       (a bottom-k sketch — a deterministic approximation
 *                       of MinHash's permutation-minima; same contract,
 *                       no randomness, reproducible across runs/machines)
 *   similarity(a, b)    |sketchA ∩ sketchB| / size  — the Jaccard estimate
 *
 * Used by the consolidation engine to find near-duplicate memories. A
 * cheap length prefilter (consolidate.js) keeps the O(n²) pairwise pass
 * personal-scale.
 */

const crypto = require('crypto');
const { tokenize } = require('./tokenize.js');

const DEFAULT_K = 3;
const DEFAULT_SIZE = 16;

function shingles(text, k = DEFAULT_K) {
  const toks = tokenize(text);
  if (toks.length === 0) return new Set();
  if (toks.length <= k) return new Set([toks.join(' ')]);
  const out = new Set();
  for (let i = 0; i + k <= toks.length; i += 1) {
    out.add(toks.slice(i, i + k).join(' '));
  }
  return out;
}

function hashShingle(shingle) {
  return parseInt(crypto.createHash('sha1').update(shingle).digest('hex').slice(0, 12), 16);
}

function sketchFromShingles(shingleSet, size = DEFAULT_SIZE) {
  if (shingleSet.size === 0) return [];
  return [...shingleSet].map(hashShingle).sort((a, b) => a - b).slice(0, size);
}

function sketch(text, size = DEFAULT_SIZE, k = DEFAULT_K) {
  return sketchFromShingles(shingles(text, k), size);
}

function similarity(sketchA, sketchB) {
  if (!Array.isArray(sketchA) || !Array.isArray(sketchB)) return 0;
  if (sketchA.length === 0 || sketchB.length === 0) return 0;
  const b = new Set(sketchB);
  let overlap = 0;
  for (const h of sketchA) {
    if (b.has(h)) overlap += 1;
  }
  return overlap / Math.max(sketchA.length, sketchB.length);
}

module.exports = { shingles, sketch, sketchFromShingles, similarity, DEFAULT_K, DEFAULT_SIZE };
