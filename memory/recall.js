#!/usr/bin/env node
'use strict';

/**
 * Read path for the memory core: tokenize a context query, rank candidates
 * from the store, apply confidence decay, partition superseded/forgotten/
 * no-longer-valid rows, and format provenance-labeled results.
 *
 * Bi-temporal reads: recall answers "what is true NOW" by default and
 * "what was true at time T" via the as_of parameter. A fact is true at T
 * when valid_from <= T < valid_to, with null bounds open. Decay is computed
 * against the same reference time, so an as-of query presents the memory
 * as it stood at T, not as it stands now.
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
const links = require('./links.js');

const SEARCH_KINDS = ['fact', 'episode', 'pattern', 'playbook'];
const CANDIDATE_CAP = 50;

function defaultFanout() {
  const raw = process.env.HANDOFF_MEMORY_LINK_FANOUT;
  if (raw === undefined || raw === '') return 8;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 8;
}

function dayStamp(iso) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return String(iso);
  return new Date(ms).toISOString().slice(0, 10);
}

function fetchRow(store, kind, id) {
  if (kind === 'fact') return store.getFact(id);
  if (kind === 'episode') return store.getEpisode(id);
  if (kind === 'playbook') return store.getPlaybook(id);
  return store.getPattern(id);
}

function isSuperseded(store, factRow) {
  // A fact is superseded when another fact's supersedes_id points at it.
  // Chain lookup is subject-local: the supersedes_id reference is only ever
  // created between same-subject+project rows (capture.recordFact).
  const siblings = store.findFacts({ subject: factRow.subject, project: factRow.project ?? null });
  return siblings.some((s) => s.supersedes_id === factRow.id);
}

/**
 * Bi-temporal validity: a fact is true at `at` when
 * valid_from <= at < valid_to, with both ends open when null. valid_from
 * defaults to created_at, so facts recorded without explicit bounds are
 * true from birth until superseded/closed.
 */
function isValidAt(factRow, atMs) {
  const fromMs = Date.parse(factRow.valid_from || factRow.created_at);
  if (!Number.isNaN(fromMs) && fromMs > atMs) return false;
  if (factRow.valid_to !== null && factRow.valid_to !== undefined) {
    const toMs = Date.parse(factRow.valid_to);
    if (!Number.isNaN(toMs) && toMs <= atMs) return false;
  }
  return true;
}

/** Parse an as_of reference: Date, ISO string, or bare YYYY-MM-DD (end of that UTC day). */
function parseAsOf(asOf, fallback) {
  if (asOf === undefined || asOf === null) return fallback;
  if (asOf instanceof Date) return asOf.getTime();
  const s = String(asOf).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return Date.parse(`${s}T23:59:59.999Z`);
  }
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) throw new Error(`recall: unparsable as_of ${JSON.stringify(asOf)}`);
  return ms;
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
  if (row.viaAssociation) parts.push('via association');
  if (row.validTo) parts.push(`true until ${dayStamp(row.validTo)}`);
  return parts.join(' · ');
}

/**
 * recall(store, {query, project, limit, now, as_of}) -> { results, tombstones }
 *
 * results: normalized rows sorted by combined score, each carrying
 *   { kind, id, title, detail, project, score, confidence?,
 *     effectiveConfidence?, learnedAt, forgotten: false }
 * tombstones: forgotten facts matching the query, same shape with
 *   forgotten: true — presented separately, never as active memory.
 * as_of (Date | ISO string | YYYY-MM-DD): ask what was true at that time
 *   instead of what is true now.
 */
function recall(store, { query, project = null, limit = 8, now = new Date(), as_of = null, expand = true, maxDepth = 2, maxFanout = defaultFanout(), minStrength = 0.2 } = {}) {
  const tokens = tokenize(query);
  if (tokens.length === 0) return { results: [], tombstones: [], tokens };

  const asOfMs = parseAsOf(as_of, now instanceof Date ? now.getTime() : Date.parse(now));
  const decayAt = new Date(asOfMs);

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
        // Tombstones surface regardless of as_of: "you asked to forget
        // this" is a fact about the store, not about the world.
        if (as_of === null) tombstones.push(normalizeRow(store, candidate, row, decayAt));
        continue;
      }
      if (!isValidAt(row, asOfMs)) continue;
      // "Now" excludes chain-superseded rows outright. As-of queries trust
      // valid_to instead — the whole point of bi-temporal recall is seeing
      // the superseded August fact from September — and only fall back to
      // the chain check for legacy rows superseded before valid_to existed.
      if (as_of === null || row.valid_to === null) {
        if (isSuperseded(store, row)) continue;
      }
    }

    const normalized = normalizeRow(store, candidate, row, decayAt);
    // Demoted playbooks stay findable but sink: the memory says this
    // procedure stopped working, so it must not compete with live ones.
    if (normalized.playbookStatus === 'demoted') {
      normalized.score = round4(normalized.score * 0.25);
    }
    results.push(normalized);
  }

  // One multi-hop associative expansion: direct hits are seeds; follow
  // links (strength-decayed, depth/fan-out capped) and merge neighbors into
  // the ranking flagged viaAssociation. Associations never create
  // tombstones and never resurrect demoted playbooks.
  //
  // Two scope rules keep proximity from drowning relevance (both observed
  // on real data 2026-09-12, where two hub episodes from one project
  // outranked topical matches in every other project's recall):
  //   - Project scoping: when the query is project-scoped, association
  //     neighbors from OTHER projects are skipped — the same project +
  //     global rule direct search applies.
  //   - Two-tier ranking: direct hits always sort above associations
  //     (scores untouched — the strength values stay the pinned contract),
  //     because a link is evidence of proximity, never of relevance.
  if (expand && results.length > 0) {
    const associations = links.traverse(store, results.map((r) => r.id), { maxDepth, maxFanout, minStrength });
    for (const info of associations.values()) {
      const row = fetchRow(store, info.kind, info.id);
      if (!row) continue;
      if (project && row.project !== null && row.project !== project) continue;
      if (info.kind === 'fact') {
        if (row.forgotten || !isValidAt(row, asOfMs)) continue;
        if ((as_of === null || row.valid_to === null) && isSuperseded(store, row)) continue;
      }
      if (info.kind === 'playbook' && row.status === 'demoted') continue;
      const normalized = normalizeRow(store, { kind: info.kind, id: info.id, score: round4(info.strength) }, row, decayAt);
      normalized.viaAssociation = true;
      normalized.associationDepth = info.depth;
      results.push(normalized);
    }
  }

  results.sort((a, b) => {
    const tier = (a.viaAssociation ? 1 : 0) - (b.viaAssociation ? 1 : 0);
    if (tier !== 0) return tier;
    return b.score - a.score || a.id.localeCompare(b.id);
  });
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
      validFrom: row.valid_from,
      validTo: row.valid_to,
      forgotten: row.forgotten === true,
    };
  }

  if (candidate.kind === 'episode') {
    return {
      ...base,
      title: row.goal,
      detail: [row.outcome ? `outcome: ${row.outcome}` : null, row.digest || null, row.notes ? `notes: ${row.notes.trim()}` : null]
        .filter(Boolean)
        .join('\n'),
      project: row.project,
      branch: row.branch,
      source: row.source,
      learnedAt: row.started_at,
      forgotten: false,
    };
  }

  if (candidate.kind === 'playbook') {
    const eff = effectiveConfidence(row.status === 'demoted' ? 0 : 0.8, row.last_applied_at || row.created_at, now);
    return {
      ...base,
      title: row.name,
      detail: [row.preconditions ? `preconditions: ${row.preconditions}` : null, row.steps]
        .filter(Boolean)
        .join('\n'),
      project: row.project,
      playbookStatus: row.status,
      verifyCommand: row.verify_command,
      confidence: row.status === 'demoted' ? 0 : 0.8,
      effectiveConfidence: round4(eff),
      learnedAt: row.created_at,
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
  'playbook-candidate': 'playbook (candidate)',
  'playbook-verified': 'playbook (verified)',
  'playbook-demoted': 'playbook (demoted)',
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
      const label = KIND_LABELS[r.playbookStatus ? `playbook-${r.playbookStatus}` : r.factKind || r.patternKind || r.kind] || r.kind;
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

module.exports = { recall, formatForInjection, tokenize, HALF_LIFE_DAYS, isValidAt, parseAsOf };
