#!/usr/bin/env node
'use strict';

/**
 * Failure-contrast recall: memory of a procedure is only half useful
 * without the memory of how the same procedure fails. contrast() recalls
 * patterns for a task (by query, or anchored to one pattern via its
 * fingerprint) and pairs the best 'worked' hit with the best 'avoid' hit
 * — plus vice versa ordering comes free, since pairing is by rank, not by
 * which side you asked from. When only one side exists the result is a
 * graceful singleton, never a fabricated partner.
 *
 * The injection formatter renders pairs explicitly marked:
 *
 *   [contrast pair]
 *     + worked: <pattern> — provenance
 *     - avoid:  <pattern> — provenance
 *
 * so a session sees the procedure and its trap in the same glance.
 */

const { recall } = require('./recall.js');

function dayStamp(iso) {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? String(iso) : new Date(ms).toISOString().slice(0, 10);
}

function patternProvenance(p) {
  const parts = [];
  parts.push(p.project ? `project: ${p.project}` : 'global');
  if (p.learnedAt) parts.push(`learned: ${dayStamp(p.learnedAt)}`);
  return parts.join(' · ');
}

/**
 * contrast(store, {query?, fingerprint?, project?, now?, limit?}) ->
 *   { anchor, pairs: [{worked, avoid}], workedOnly: [], avoidOnly: [] }
 *
 * Exactly one of query / fingerprint should be given. fingerprint anchors
 * the contrast to a specific pattern (its content becomes the recall
 * text); otherwise the query is used directly.
 */
function contrast(store, { query = null, fingerprint = null, project = null, now = new Date(), limit = 3 } = {}) {
  let anchor = null;
  let text = query;
  if (fingerprint !== null && fingerprint !== undefined) {
    anchor = store.getPatternByFingerprint(String(fingerprint));
    if (!anchor) throw new Error(`contrast: no pattern with fingerprint ${JSON.stringify(fingerprint)}`);
    text = anchor.content;
  }
  if (typeof text !== 'string' || text.trim() === '') {
    throw new Error('contrast: provide either query or fingerprint');
  }

  const out = recall(store, { query: text, project, now, expand: false, limit: 20 });
  const worked = [];
  const avoid = [];
  for (const r of out.results) {
    if (r.kind !== 'pattern') continue;
    if (r.patternKind === 'worked') worked.push(r);
    else if (r.patternKind === 'avoid') avoid.push(r);
  }

  if (anchor) {
    const normalized = {
      kind: 'pattern',
      id: anchor.id,
      title: anchor.content.split('\n')[0].slice(0, 120),
      detail: anchor.content,
      patternKind: anchor.kind,
      project: anchor.project,
      learnedAt: anchor.last_seen_at,
      score: 1,
    };
    (anchor.kind === 'worked' ? worked : avoid).unshift(normalized);
  }

  const pairs = [];
  const n = Math.min(worked.length, avoid.length, Math.max(1, limit));
  for (let i = 0; i < n; i += 1) {
    pairs.push({ worked: worked[i], avoid: avoid[i] });
  }
  return {
    anchor: anchor ? anchor.id : null,
    query: text,
    pairs,
    workedOnly: worked.slice(n),
    avoidOnly: avoid.slice(n),
  };
}

/**
 * Render a contrast result for injection. Pairs first (the payoff), then
 * labeled singletons — a one-sided result says so instead of implying a
 * partner that does not exist.
 */
function formatContrast({ pairs = [], workedOnly = [], avoidOnly = [], query = '' } = {}) {
  const lines = [];
  const label = typeof query === 'string' && query.trim() !== '' ? ` for "${query.trim().slice(0, 80)}"` : '';
  if (pairs.length === 0 && workedOnly.length === 0 && avoidOnly.length === 0) {
    return `[failure-contrast recall${label}: no matching patterns]`;
  }

  lines.push(`[failure-contrast recall${label}]`);
  for (const pair of pairs) {
    lines.push('[contrast pair]');
    lines.push(`  + worked: ${pair.worked.title} — ${patternProvenance(pair.worked)}`);
    lines.push(`  - avoid:  ${pair.avoid.title} — ${patternProvenance(pair.avoid)}`);
  }
  for (const p of workedOnly) {
    lines.push(`  + worked: ${p.title} — ${patternProvenance(p)}`);
    lines.push('    (no matching avoid pattern on record — the trap side is unknown)');
  }
  for (const p of avoidOnly) {
    lines.push(`  - avoid:  ${p.title} — ${patternProvenance(p)}`);
    lines.push('    (no matching worked pattern on record — the procedure side is unknown)');
  }
  return lines.join('\n');
}

module.exports = { contrast, formatContrast };
