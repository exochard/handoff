#!/usr/bin/env node
'use strict';

/**
 * Write paths for the memory core: record episode / fact / pattern, confirm,
 * forget, supersede. Policy lives here; the backends stay mechanical.
 *
 * Bi-temporal facts: every fact carries valid_from (default: created_at —
 * true from when recorded unless told otherwise) and valid_to (null = still
 * true). Supersession wires BOTH chain directions: the new row's
 * supersedes_id points at the old row, and the old row's valid_to closes at
 * the new row's valid_from. "What is true now" is just an as-of query at
 * the current time.
 *
 * Forget: facts are tombstoned (forgotten=1) so recall can still say "you
 * asked to forget this"; episodes and patterns are really deleted. Forgetting
 * an already-forgotten fact is a no-op that reports itself.
 *
 * Patterns are upserted by fingerprint: a repeat observation tallies
 * success/fail counts and recomputes confidence as success/(success+fail),
 * the mechanical choice documented in the README. A pattern may carry a
 * verify_command, which the playbook layer (playbooks.js) picks up for
 * promotion.
 *
 * Every successful write also seeds associative links (links.js):
 * idf-weighted rare-term overlap, shared file paths, and shared entities
 * between the new row and the live corpus. Seeding is best-effort and
 * deterministic — a link failure must never break the write itself.
 */

const links = require('./links.js');
const playbooks = require('./playbooks.js');

function isoNow(now) {
  if (now === undefined || now === null) return new Date().toISOString();
  if (now instanceof Date) return now.toISOString();
  // Validate string timestamps so a typo cannot store garbage ordering.
  if (Number.isNaN(Date.parse(now))) throw new Error(`capture: unparsable 'now' timestamp ${JSON.stringify(now)}`);
  return new Date(now).toISOString();
}

function normalizeSubject(subject) {
  return String(subject || '').trim();
}

function isLiveFact(fact) {
  return !fact.forgotten;
}

/**
 * Seed associative links for a freshly written row. Best-effort by
 * contract: link computation must never fail the write it follows.
 */
function seedQuietly(store, kind, row, at) {
  try {
    return links.seedFor(store, { kind, row }, at);
  } catch {
    return [];
  }
}

/** Facts matching subject+project that are neither forgotten nor superseded. */
function liveFactsFor(store, subject, project) {
  const matches = store.findFacts({ subject, project });
  // A match is live when not forgotten and not pointed at by another row's
  // supersedes_id. findFacts returns every row for the subject+project, so
  // the chain check is local and exact.
  const supersedingTargets = new Set(
    matches.filter((f) => f.supersedes_id).map((f) => f.supersedes_id)
  );
  return matches.filter((f) => isLiveFact(f) && !supersedingTargets.has(f.id));
}

function recordEpisode(store, fields = {}) {
  const at = isoNow(fields.now);
  return store.insertEpisode({
    project: fields.project,
    project_path: fields.project_path || null,
    branch: fields.branch || null,
    started_at: fields.started_at || at,
    ended_at: fields.ended_at || null,
    goal: fields.goal,
    outcome: fields.outcome || null,
    digest: fields.digest || '',
    source: fields.source || 'manual',
    notes: fields.notes || '',
  });
  seedQuietly(store, 'episode', episode, at);
  return episode;
}

/**
 * Record a fact. When a live fact with the same normalized subject +
 * project exists, the new row supersedes it — the new row's supersedes_id
 * points at the old row AND the old row's valid_to closes at the new row's
 * valid_from (the moment the replacement became true). The old content is
 * never overwritten in place. Returns { fact, superseded }.
 *
 * `seedLinks: false` defers associative-link seeding to the caller — the
 * bulk importer uses this and then seeds all rows in one pass through
 * links.seedForBatch (same links, O(N) instead of O(N^2)).
 */
function recordFact(store, fields = {}) {
  const at = isoNow(fields.now);
  const subject = normalizeSubject(fields.subject);
  const project = fields.project === undefined ? null : fields.project;
  const validFrom = fields.valid_from !== undefined ? isoNow(fields.valid_from) : at;

  const live = liveFactsFor(store, subject, project);
  const superseded = live.length > 0 ? live[0] : null;
  if (superseded) {
    // Close the old fact's validity at the moment the replacement takes
    // over; its content and chain stay inspectable forever.
    store.updateFact(superseded.id, { valid_to: validFrom });
  }

  const fact = store.insertFact({
    project,
    kind: fields.kind || 'fact',
    subject,
    content: fields.content,
    confidence: fields.confidence,
    created_at: at,
    last_confirmed_at: at,
    source_episode_id: fields.source_episode_id || null,
    supersedes_id: superseded ? superseded.id : null,
    valid_from: validFrom,
    valid_to: fields.valid_to !== undefined ? (fields.valid_to === null ? null : isoNow(fields.valid_to)) : null,
  });
  if (fields.seedLinks !== false) seedQuietly(store, 'fact', fact, at);
  return { fact, superseded };
}

function patternConfidence(success, fail) {
  const total = success + fail;
  if (total === 0) return 0.5;
  return success / total;
}

/**
 * Record a procedural pattern observation, upserting by fingerprint.
 * success/fail counts accumulate across observations; confidence is
 * recomputed mechanically as success/(success+fail).
 */
function recordPattern(store, fields = {}) {
  const at = isoNow(fields.now);
  const addedSuccess = Math.max(0, Math.trunc(Number(fields.success) || 0));
  const addedFail = Math.max(0, Math.trunc(Number(fields.fail) || 0));

  const existing = store.getPatternByFingerprint(fields.fingerprint);
  if (!existing) {
    const success = addedSuccess || (addedFail ? 0 : 1);
    const fail = addedFail;
    const pattern = store.insertPattern({
      project: fields.project === undefined ? null : fields.project,
      fingerprint: fields.fingerprint,
      kind: fields.kind || 'worked',
      content: fields.content,
      success_count: success,
      fail_count: fail,
      last_seen_at: at,
      confidence: patternConfidence(success, fail),
      verify_command: fields.verify_command !== undefined ? fields.verify_command : null,
    });
    seedQuietly(store, 'pattern', pattern, at);
    playbooks.maybePromote(store, pattern, at);
    return pattern;
  }

  const success = existing.success_count + addedSuccess;
  const fail = existing.fail_count + addedFail;
  const pattern = store.updatePattern(existing.id, {
    kind: fields.kind || existing.kind,
    content: fields.content || existing.content,
    success_count: success,
    fail_count: fail,
    last_seen_at: at,
    confidence: patternConfidence(success, fail),
    project: fields.project === undefined ? existing.project : fields.project,
    verify_command: fields.verify_command !== undefined ? fields.verify_command : existing.verify_command,
  });
  seedQuietly(store, 'pattern', pattern, at);
  playbooks.maybePromote(store, pattern, at);
  return pattern;
}

/**
 * Confirm a memory: refresh last_confirmed_at so its confidence age resets
 * to zero. Facts are confirmed by id; patterns confirm implicitly through
 * recordPattern's last_seen_at, so this routes to facts only.
 */
function confirm(store, id, now) {
  const at = isoNow(now);
  const existing = store.getFact(id);
  if (!existing) return null;
  if (existing.forgotten) {
    throw new Error(`capture: cannot confirm forgotten fact ${existing.id} ("${existing.subject}") — re-remember it instead`);
  }
  return store.updateFact(existing.id, { last_confirmed_at: at });
}

/**
 * Forget by id (any kind: fact tombstone, episode/pattern real delete) or by
 * subject+project (facts only). Returns a report naming exactly what was
 * forgotten and what kind of removal each entry got.
 */
function forget(store, { id, subject, project } = {}) {
  if (typeof id === 'string' && id.trim() !== '') {
    return forgetById(store, id.trim());
  }
  if (typeof subject === 'string' && subject.trim() !== '') {
    return forgetBySubject(store, subject.trim(), project === undefined ? null : project);
  }
  throw new Error('capture.forget: provide either id or subject');
}

function forgetById(store, id) {
  if (id.startsWith('fact-')) {
    const existing = store.getFact(id);
    if (!existing) return { forgotten: [], notFound: id };
    if (existing.forgotten) return { forgotten: [], alreadyForgotten: [existing] };
    const tombstoned = store.updateFact(id, { forgotten: true });
    return { forgotten: [tombstoned] };
  }
  if (id.startsWith('ep-')) {
    const deleted = store.deleteEpisode(id);
    return deleted ? { forgotten: [deleted], deleted: true } : { forgotten: [], notFound: id };
  }
  if (id.startsWith('pat-')) {
    const deleted = store.deletePattern(id);
    return deleted ? { forgotten: [deleted], deleted: true } : { forgotten: [], notFound: id };
  }
  throw new Error(`capture.forget: unrecognized id "${id}" (expected fact-*, ep-*, or pat-*)`);
}

function forgetBySubject(store, subject, project) {
  const matches = liveFactsFor(store, subject, project);
  if (matches.length === 0) return { forgotten: [], notFound: `${subject}${project ? ` (project ${project})` : ''}` };
  const tombstoned = matches.map((f) => store.updateFact(f.id, { forgotten: true }));
  return { forgotten: tombstoned };
}

/**
 * Append a model-authored note (Astra pattern) to an episode's notes.
 * Resolution: explicit episodeId wins; otherwise the newest open episode
 * (ended_at IS NULL) in the given project — or across projects when none
 * is given; when no episode is open at all, a lightweight 'Session notes'
 * episode is created to hold them. SessionEnd capture (hook wiring, next
 * task) folds the .handoff/notes.md companion file through this same path.
 */
function appendNote(store, { episodeId, project, text, now } = {}) {
  const at = isoNow(now);
  const line = String(text || '').trim();
  if (line === '') throw new Error('capture.appendNote: text is required');

  let episode = null;
  if (episodeId !== undefined && episodeId !== null) {
    episode = store.getEpisode(episodeId);
    if (!episode) throw new Error(`capture.appendNote: no episode ${episodeId}`);
  } else {
    const open = store.openEpisodes({ project: project === undefined ? undefined : project });
    episode = open.length > 0 ? open[0] : null;
    if (!episode) {
      episode = recordEpisode(store, {
        project: project || 'notes',
        goal: 'Session notes',
        source: 'manual',
        started_at: at,
        now: at,
      });
    }
  }
  return store.appendEpisodeNote(episode.id, line, at);
}

module.exports = {
  recordEpisode,
  recordFact,
  recordPattern,
  confirm,
  forget,
  appendNote,
  patternConfidence,
  isoNow,
  liveFactsFor,
};
