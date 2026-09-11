#!/usr/bin/env node
'use strict';

/**
 * Memory capture for the SessionEnd hook — the write half of the
 * compaction-proof loop. Records one episode per session end:
 *
 *   - project / project_path / branch: mechanical, from the resolved root
 *   - goal: the HANDOFF.md frontmatter goal line when a digest exists,
 *     otherwise a plain "Session on <branch>" label — never fabricated
 *   - outcome: a mechanical git delta summary (clean @ sha, or the
 *     diffstat of the dirty tree) — zero LLM judgment, same source the
 *     checkpoint uses
 *   - source: 'session-end'
 *
 * Then folds the .handoff/notes.md companion file into the episode's
 * notes via memory/notes.js — the model-authored observations a session
 * left in the file survive into the store the next SessionStart recalls
 * from.
 *
 * Everything is best-effort: HANDOFF_MEMORY=off skips, a corrupt store
 * skips, and no error here may ever break session end (the ~1.5s shared
 * SessionEnd budget is respected — one store open, one insert, one file
 * read; measured in tests).
 */

const path = require('path');
const memoryInject = require('./memory-inject.js');

function handoffDigest(root) {
  try {
    const fs = require('fs');
    const { handoffPath } = require('./paths.js');
    const { parseFrontmatter } = require('./frontmatter.js');
    const filePath = handoffPath(root);
    if (!fs.existsSync(filePath)) return null;
    const { ok, data } = parseFrontmatter(fs.readFileSync(filePath, 'utf8'));
    return ok && data ? data : null;
  } catch {
    return null;
  }
}

function handoffGoal(root) {
  const data = handoffDigest(root);
  if (!data) return null;
  const goal = String(data.goal || '').trim();
  return goal === '' ? null : goal;
}

function outcomeSummary(checkpoint) {
  const git = checkpoint && checkpoint.git ? checkpoint.git : {};
  const sha = typeof git.commit_sha === 'string' && git.commit_sha.length > 0
    ? `@ ${git.commit_sha.slice(0, 8)}`
    : '';
  if (!git.dirty) return `clean tree ${sha}`.trim();
  const stat = typeof git.diff_stat === 'string' && git.diff_stat.trim() !== '' ? git.diff_stat.trim() : '';
  if (stat !== '') return `${stat} ${sha}`.trim();
  // Untracked files are invisible to `git diff HEAD --stat`; the status
  // porcelain list sees them — name the count at least.
  const files = Array.isArray(git.changed_files) ? git.changed_files : [];
  if (files.length > 0) return `${files.length} file(s) changed ${sha}`.trim();
  return `dirty ${sha}`.trim();
}

/**
 * Record the session-end episode and fold notes. Returns a short
 * mechanical summary for the hook's stdout/verbose note, or null when
 * skipped (kill switch, unreadable store).
 */
function captureSessionEnd(root, checkpoint) {
  if (!memoryInject.enabled()) return null;
  const store = memoryInject.openOrCreateStore();
  if (!store) return null;
  try {
    const digest = handoffDigest(root);
    const project = String((digest && digest.project) || '').trim() || path.basename(root);
    const branch = (checkpoint && checkpoint.git ? checkpoint.git.branch : null) || (digest && digest.branch) || null;
    const goal = handoffGoal(root) || `Session on ${branch || 'unknown branch'}`;

    const capture = require(path.join(__dirname, '..', '..', '..', 'memory', 'capture.js'));
    const notes = require(path.join(__dirname, '..', '..', '..', 'memory', 'notes.js'));

    const episode = capture.recordEpisode(store, {
      project,
      project_path: root,
      branch,
      goal,
      outcome: outcomeSummary(checkpoint),
      digest: '',
      source: 'session-end',
    });
    const folded = notes.foldNotesFile(store, { projectRoot: root, project, now: new Date().toISOString() });
    return { episode: episode.id, notesFolded: folded.folded };
  } catch {
    return null;
  } finally {
    try { store.close(); } catch { /* ignore */ }
  }
}

module.exports = { captureSessionEnd, handoffGoal, outcomeSummary };
