#!/usr/bin/env node
'use strict';

/**
 * Actual git `post-commit` hook payload — installed into a project's
 * .git/hooks/post-commit by lib/hook-install.js (called from
 * session-start.js). Invoked directly by `git` on every real commit, NOT by
 * Claude Code's own hook runner: unlike the other three hook scripts, this
 * one takes no stdin at all. Reading stdin here would block an interactive
 * `git commit` waiting for input that never arrives.
 *
 * Zero LLM calls, purely mechanical: compares whichever of HANDOFF.md's
 * frontmatter or .handoff/checkpoint.json is more recently recorded against
 * the actual current HEAD, and prints a one-line terminal nudge if either
 * the commit-count or elapsed-time threshold is exceeded. This is the one
 * handoff check that runs independent of any Claude Code session being open
 * at all.
 *
 * Always exits 0 — must never fail or block a real `git commit`.
 */

const fs = require('fs');

const { resolveProjectRoot, handoffPath, checkpointPath } = require('./lib/paths.js');
const { isGitRepo, commitsAhead } = require('./lib/git.js');
const { parseFrontmatter } = require('./lib/frontmatter.js');

const DEFAULT_STALE_COMMITS = 3;
const DEFAULT_STALE_HOURS = 24;

function getStaleCommits() {
  const raw = process.env.HANDOFF_POST_COMMIT_STALE_COMMITS;
  if (raw === undefined || raw === '') return DEFAULT_STALE_COMMITS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_STALE_COMMITS;
}

function getStaleHours() {
  const raw = process.env.HANDOFF_POST_COMMIT_STALE_HOURS;
  if (raw === undefined || raw === '') return DEFAULT_STALE_HOURS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_STALE_HOURS;
}

function readHandoffRecord(root) {
  try {
    const raw = fs.readFileSync(handoffPath(root), 'utf8');
    const { ok, data } = parseFrontmatter(raw);
    if (!ok || !data || !data.commit_sha || !data.last_updated) return null;
    const ts = Date.parse(data.last_updated);
    if (Number.isNaN(ts)) return null;
    return { commitSha: data.commit_sha, timestampMs: ts, source: 'HANDOFF.md' };
  } catch {
    return null;
  }
}

function readCheckpointRecord(root) {
  try {
    const raw = fs.readFileSync(checkpointPath(root), 'utf8');
    const parsed = JSON.parse(raw);
    const sha = parsed && parsed.git && parsed.git.commit_sha;
    const writtenAt = parsed && parsed.written_at;
    if (!sha || !writtenAt) return null;
    const ts = Date.parse(writtenAt);
    if (Number.isNaN(ts)) return null;
    return { commitSha: sha, timestampMs: ts, source: '.handoff/checkpoint.json' };
  } catch {
    return null;
  }
}

// Whichever of the two was recorded more recently wins — either is a valid
// signal, and the fresher one is the more accurate baseline to compare HEAD
// against.
function mostRecentRecord(root) {
  const fromHandoff = readHandoffRecord(root);
  const fromCheckpoint = readCheckpointRecord(root);
  if (fromHandoff && fromCheckpoint) {
    return fromHandoff.timestampMs >= fromCheckpoint.timestampMs ? fromHandoff : fromCheckpoint;
  }
  return fromHandoff || fromCheckpoint || null;
}

function main() {
  const root = resolveProjectRoot(process.cwd());
  if (root === null) process.exit(0);
  if (!isGitRepo(root)) process.exit(0);

  const record = mostRecentRecord(root);
  if (!record) process.exit(0); // nothing recorded yet — nothing to compare against

  const ahead = commitsAhead(root, record.commitSha);
  const elapsedHours = (Date.now() - record.timestampMs) / (1000 * 60 * 60);

  const staleCommits = getStaleCommits();
  const staleHours = getStaleHours();

  // A null `ahead` means the recorded commit is no longer reachable from
  // HEAD at all (e.g. a history rewrite changed every SHA) — this happened
  // to this very project's own HANDOFF.md once. That's a stronger signal
  // than "a few commits behind," not a reason to skip the check.
  const commitsStale = ahead === null || ahead >= staleCommits;
  const timeStale = elapsedHours >= staleHours;

  if (!commitsStale && !timeStale) process.exit(0);

  const parts = [];
  if (commitsStale) {
    parts.push(
      ahead === null
        ? `${record.source}'s recorded commit is no longer reachable from HEAD (possible history rewrite)`
        : `${ahead} commit(s) ahead of what ${record.source} recorded`
    );
  }
  if (timeStale) {
    parts.push(`${record.source} last recorded ${elapsedHours.toFixed(1)}h ago`);
  }

  process.stdout.write(
    `[handoff] HANDOFF.md may be stale: ${parts.join('; ')}. ` +
      'Run /handoff or /handoff-resume next session to refresh it.\n'
  );
  process.exit(0);
}

try {
  main();
} catch {
  process.exit(0);
}
