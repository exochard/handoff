#!/usr/bin/env node
'use strict';

/**
 * Consolidation engine ("dream", deterministic core). Periodically sweeps
 * the store and produces a REPORT; it applies ONLY the fully mechanical
 * safe operations and leaves judgment calls to a later LLM pass (or a
 * human), which can act on the structured report:
 *
 *   (a) duplicates: exact duplicates (same kind + project + content hash)
 *       are merged automatically — the newest row keeps the others'
 *       history by supersession-free tombstoning (facts) or archiving
 *       (episodes) of the older copies. Near-duplicates (shingled
 *       MinHash-ish similarity >= SIMILARITY_THRESHOLD) are REPORT ONLY:
 *       merging two near-but-distinct memories silently would be exactly
 *       the overwrite-by-stealth this store exists to prevent.
 *   (b) contradiction candidates: multiple LIVE facts with the same
 *       normalized subject + project (capture normally supersedes, so
 *       these only arise from write paths that bypassed it) — report with
 *       a supersession suggestion, never auto-applied: which row is true
 *       is a judgment call.
 *   (c) vague-time references: "recently", "last week", "yesterday"… age
 *       relative to the reader, so the report anchors each match to the
 *       memory's own created date and suggests an absolute rephrase.
 *   (d) cap enforcement: past episodeCap live episodes, the OLDEST are
 *       archived (not deleted — archived rows stay inspectable via
 *       listArchivedEpisodes). Episodes carry no confidence column, so
 *       age is the mechanical archive order; that proxy is named here.
 *
 * dry_run: report only, zero mutations. Idempotent: the applied
 * operations (exact-merge, archive) do not re-fire on a second run.
 */

const crypto = require('crypto');
const minhash = require('./minhash.js');

const SIMILARITY_THRESHOLD = 0.6;
const LENGTH_PREFILTER = 0.5; // |lenA-lenB|/max beyond this skips sketching
const PAIRWISE_ROW_CAP = 500; // above this, similar-pair search stays within same-project groups
const DEFAULT_EPISODE_CAP = 500;
const VAGUE_TIME_RE = /\b(recently|last week|yesterday|today|tonight|this morning|this afternoon|this evening|earlier today|last night|a few days ago|last month)\b/i;

function contentHash(text) {
  return crypto.createHash('sha1').update(String(text).trim().toLowerCase().replace(/\s+/g, ' ')).digest('hex');
}

function defaultEpisodeCap() {
  const raw = process.env.HANDOFF_MEMORY_EPISODE_CAP;
  if (raw === undefined || raw === '') return DEFAULT_EPISODE_CAP;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : DEFAULT_EPISODE_CAP;
}

function liveEntries(store) {
  return store.allSearchTexts().filter((e) => !e.forgotten);
}

/** (a) exact duplicates: group live rows by kind+project+text hash. */
function findExactDuplicates(entries) {
  const groups = new Map();
  for (const e of entries) {
    if (e.kind === 'playbook' || e.kind === 'pattern') continue; // patterns are fingerprint-keyed; playbooks are derived
    const key = `${e.kind}|${e.project ?? ''}|${contentHash(e.text)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const exact = [];
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    const sorted = rows.slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    exact.push({ kept: sorted[sorted.length - 1], removed: sorted.slice(0, -1) });
  }
  return exact;
}

/** (a) near-duplicates: shingled sketch similarity, report only. */
function findSimilarPairs(entries) {
  const pool = entries.filter((e) => e.kind === 'fact' || e.kind === 'episode');
  const groups = new Map();
  if (pool.length > PAIRWISE_ROW_CAP) {
    // bound the O(n^2): compare within same project only
    for (const e of pool) {
      const key = `${e.kind}|${e.project ?? ''}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
  } else {
    groups.set('all', pool);
  }
  const pairs = [];
  for (const rows of groups.values()) {
    const sketches = rows.map((e) => ({ e, s: minhash.sketch(e.text) }));
    for (let i = 0; i < sketches.length; i += 1) {
      for (let j = i + 1; j < sketches.length; j += 1) {
        const a = sketches[i].e;
        const b = sketches[j].e;
        const lenMax = Math.max(a.text.length, b.text.length);
        if (lenMax > 0 && Math.abs(a.text.length - b.text.length) / lenMax > LENGTH_PREFILTER) continue;
        const sim = minhash.similarity(sketches[i].s, sketches[j].s);
        if (sim >= SIMILARITY_THRESHOLD) {
          pairs.push({ a: { id: a.id, kind: a.kind, label: a.label }, b: { id: b.id, kind: b.kind, label: b.label }, similarity: Math.round(sim * 1000) / 1000 });
        }
      }
    }
  }
  pairs.sort((p, q) => q.similarity - p.similarity || p.a.id.localeCompare(q.a.id));
  return pairs;
}

/** (b) live facts sharing subject+project: capture normally prevents this. */
function findContradictions(entries) {
  const facts = entries.filter((e) => e.kind === 'fact');
  const groups = new Map();
  for (const f of facts) {
    const key = `${f.project ?? ''}|${String(f.label || '').trim().toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  const out = [];
  for (const [key, rows] of groups) {
    if (rows.length < 2) continue;
    const sorted = rows.slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const [project, subject] = key.split('|');
    out.push({
      project: project === '' ? null : project,
      subject,
      ids: sorted.map((r) => r.id),
      suggestion: `supersede all but the newest (keep ${sorted[sorted.length - 1].id}) — same subject recorded ${rows.length} times`,
    });
  }
  return out;
}

/** (c) relative time phrases anchored to the memory's own date. */
function findVagueTimeRefs(entries) {
  const out = [];
  for (const e of entries) {
    const m = e.text.match(VAGUE_TIME_RE);
    if (!m) continue;
    const anchor = String(e.createdAt || '').slice(0, 10);
    out.push({
      id: e.id,
      kind: e.kind,
      matched: m[0],
      anchorDate: anchor || null,
      suggestion: anchor ? `"${m[0]}" will drift — it was written on ${anchor}; consider re-anchoring to an absolute date` : `"${m[0]}" will drift — no anchor date available`,
    });
  }
  return out;
}

/** (d) oldest episodes archived past the cap. */
function planCapArchiving(store, episodeCap) {
  const episodes = store.allSearchTexts().filter((e) => e.kind === 'episode');
  const sorted = episodes.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const excess = sorted.length - episodeCap;
  if (excess <= 0) return { cap: episodeCap, before: sorted.length, after: sorted.length, toArchive: [] };
  return { cap: episodeCap, before: sorted.length, after: episodeCap, toArchive: sorted.slice(0, excess) };
}

/**
 * consolidate(store, {now, dryRun, episodeCap}) -> report. Auto-applies
 * ONLY exact-duplicate merging and cap archiving; everything else is
 * report-only. dryRun suppresses even those.
 */
function consolidate(store, { now = new Date().toISOString(), dryRun = true, episodeCap = defaultEpisodeCap() } = {}) {
  const entries = liveEntries(store);
  const exact = findExactDuplicates(entries);
  const cap = planCapArchiving(store, episodeCap);

  const applied = { mergedFacts: 0, mergedFactIds: [], archivedEpisodes: 0, archivedEpisodeIds: [] };

  if (!dryRun) {
    for (const group of exact) {
      for (const dup of group.removed) {
        if (dup.kind === 'fact') {
          store.updateFact(dup.id, { forgotten: true });
          applied.mergedFacts += 1;
          applied.mergedFactIds.push(dup.id);
        } else if (dup.kind === 'episode') {
          store.archiveEpisode(dup.id, now);
          applied.archivedEpisodes += 1;
          applied.archivedEpisodeIds.push(dup.id);
        }
      }
    }
    for (const ep of cap.toArchive) {
      store.archiveEpisode(ep.id, now);
      applied.archivedEpisodes += 1;
      applied.archivedEpisodeIds.push(ep.id);
    }
  }

  // Report-only detectors must reflect POST-apply state: rows merged or
  // archived above should not linger in the similar/contradiction/vague
  // sections of the same report.
  const reportEntries = dryRun ? entries : liveEntries(store);

  return {
    dryRun,
    applied,
    duplicates: {
      exact: exact.map((g) => ({
        kind: g.kept.kind,
        kept: g.kept.id,
        removed: g.removed.map((r) => r.id),
        project: g.kept.project,
      })),
      similar: findSimilarPairs(reportEntries),
    },
    contradictions: findContradictions(reportEntries),
    vagueTimeRefs: findVagueTimeRefs(reportEntries),
    cap: { cap: cap.cap, before: cap.before, after: cap.after, archived: cap.toArchive.length },
    reportOnly: ['duplicates.similar', 'contradictions', 'vagueTimeRefs'],
  };
}

module.exports = { consolidate, SIMILARITY_THRESHOLD, DEFAULT_EPISODE_CAP, VAGUE_TIME_RE };
