#!/usr/bin/env node
'use strict';

/**
 * Read path for the memory core: tokenize a context query, rank candidates
 * from the store, apply confidence decay, partition superseded/forgotten
 * rows, and format provenance-labeled results.
 *
 * Ranking contract (both backends): searchTokens() returns text-match
 * candidates with score in (0, 1] where 1 is the best match of the window.
 * recall() then multiplies by the row's decayed confidence (facts and
 * patterns; episodes have no confidence column and rank on text alone) and
 * sorts by the combined score. More query tokens matched always beats fewer;
 * fresher, better-confirmed memory beats stale memory at equal text match.
 *
 * Partitioning: superseded facts are excluded from normal results (the
 * chain stays inspectable via the store); forgotten facts are returned as
 * tombstones — not active memory, but recall can say "you asked to forget
 * this" instead of silently losing the fact that the forgetting happened.
 *
 * Provenance: every result carries project, learned/last-seen date, and
 * stored + effective confidence; formatForInjection() labels each memory
 * with where and when it was learned.
 */

const { tokenize } = require('./tokenize.js');
const { effectiveConfidence, HALF_LIFE_DAYS } = require('./decay.js');

const SEARCH_KINDS = ['fact', 'episode', 'pattern'];
const CANDIDATE_CAP = 50;

function dayStamp(iso) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return String(iso);
  return new Date(ms).toISOString().slice(0, 10);
}

function fetchRow(store, kind, id) {
  if (kind === 'fact') return store.getFact(id);
  if (kind === 'episode') return store.getEpisode(id);
  return store.getPattern(id);
}

function isSuperseded(store, factRow) {
  // A fact is superseded when another fact's supersedes_id points at it.
  // Chain lookup is subject-local: the supersedes_id reference is only ever
  // created between same-subject+project rows (capture.recordFact).
  const siblings = store.findFacts({ subject: factRow.subject, project: factRow.project ?? null });
  return siblings.some((s) => s.supersedes_id === factRow.id);
}

function provenanceLine(row) {
  const parts = [];
  parts.push(row.project ? `project: ${row.project}` : 'global');
  if (row.learnedAt) parts.push(`learned: ${dayStamp(row.learnedAt)}`);
  if (row.confidence !== undefined && row.confidence !== null) {
    const eff = row.effectiveConfidence;
    parts.push(
      eff !== undefined
        ? `confidence: ${Math.round(row.confidence * 100)}% (effective ${Math.round(eff * 100)}%)`
        : `confidence: ${Math.round(row.confidence * 100)}%`
    );
  }
  return parts.join(' · ');
}

/**
 * recall(store, {query, project, limit, now}) -> { results, tombstones }
 *
 * results: normalized rows sorted by combined score, each carrying
 *   { kind, id, title, detail, project, score, confidence?,
 *     effectiveConfidence?, learnedAt, forgotten: false }
 * tombstones: forgotten facts matching the query, same shape with
 *   forgotten: true — presented separately, never as active memory.
 */
function recall(store, { query, project = null, limit = 8, now = new Date() } = {}) {
  const tokens = tokenize(query);
  if (tokens.length === 0) return { results: [], tombstones: [], tokens };

  const wanted = Math.max(1, Math.trunc(Number(limit)) || 8);
  const candidates = store.searchTokens({
    tokens,
    project: project || undefined,
    kinds: SEARCH_KINDS,
    cap: CANDIDATE_CAP,
  });

  const results = [];
  const tombstones = [];
  for (const candidate of candidates) {
    const row = fetchRow(store, candidate.kind, candidate.id);
    if (!row) continue; // stale index entry — defensive, backends filter too

    if (candidate.kind === 'fact') {
      if (row.forgotten) {
        tombstones.push(normalizeRow(store, candidate, row, now));
        continue;
      }
      if (isSuperseded(store, row)) continue;
    }

    results.push(normalizeRow(store, candidate, row, now));
  }

  results.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  tombstones.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

  return {
    results: results.slice(0, wanted),
    tombstones: tombstones.slice(0, wanted),
    tokens,
  };
}

function normalizeRow(store, candidate, row, now) {
  const base = { kind: candidate.kind, id: candidate.id, score: round4(candidate.score) };

  if (candidate.kind === 'fact') {
    const eff = effectiveConfidence(row.confidence, row.last_confirmed_at, now);
    return {
      ...base,
      title: row.subject,
      detail: row.content,
      factKind: row.kind,
      project: row.project,
      confidence: row.confidence,
      effectiveConfidence: round4(eff),
      learnedAt: row.created_at,
      forgotten: row.forgotten === true,
    };
  }

  if (candidate.kind === 'episode') {
    return {
      ...base,
      title: row.goal,
      detail: [row.outcome ? `outcome: ${row.outcome}` : null, row.digest || null]
        .filter(Boolean)
        .join('\n'),
      project: row.project,
      branch: row.branch,
      source: row.source,
      learnedAt: row.started_at,
      forgotten: false,
    };
  }

  // pattern
  const eff = effectiveConfidence(row.confidence, row.last_seen_at, now);
  return {
    ...base,
    title: row.content.split('\n')[0].slice(0, 120),
    detail: row.content,
    patternKind: row.kind,
    project: row.project,
    confidence: row.confidence,
    effectiveConfidence: round4(eff),
    learnedAt: row.last_seen_at,
    forgotten: false,
  };
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function excerpt(text, max = 160) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return flat.slice(0, max - 1) + '…';
}

const KIND_LABELS = {
  fact: 'fact',
  decision: 'decision',
  entity: 'entity',
  episode: 'episode',
  worked: 'pattern (worked)',
  avoid: 'pattern (avoid)',
};

/**
 * Render recall output for injection into a session. Every memory is
 * labeled with its kind, subject, provenance (project, learned date,
 * confidence) — a resuming session must be able to tell where a memory
 * came from and how much to trust it. Tombstones are rendered under an
 * explicit "forgotten at your request" heading, never mixed into active
 * memory.
 */
function formatForInjection({ results = [], tombstones = [] } = {}) {
  const lines = [];
  if (results.length === 0 && tombstones.length === 0) {
    return '[memory recall: no matching memories]';
  }

  if (results.length > 0) {
    lines.push(`[memory recall: ${results.length} result${results.length === 1 ? '' : 's'}]`);
    for (const r of results) {
      const label = KIND_LABELS[r.factKind || r.patternKind || r.kind] || r.kind;
      lines.push(`- [${label}] ${r.title}`);
      lines.push(`  ${provenanceLine(r)}`);
      const detail = r.detail && r.detail !== r.title ? excerpt(r.detail) : '';
      if (detail) lines.push(`  ${detail}`);
    }
  }

  if (tombstones.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(`[forgotten at your request — ${tombstones.length} matching tombstone${tombstones.length === 1 ? '' : 's'}, not active memory]`);
    for (const t of tombstones) {
      lines.push(`- ${t.title} — ${provenanceLine(t)}`);
    }
  }

  return lines.join('\n');
}

module.exports = { recall, formatForInjection, tokenize, HALF_LIFE_DAYS };
