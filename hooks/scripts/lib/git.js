#!/usr/bin/env node
'use strict';

/**
 * Minimal git introspection shared by all handoff hook scripts.
 *
 * Every function is a thin, defensive wrapper around a single git
 * subcommand: on any failure (not a repo, git missing, unborn HEAD,
 * detached HEAD, unreachable SHA, ...) it collapses to null/false/[]
 * rather than throwing, since callers must never let a git failure break
 * a hook.
 */

const { execFileSync } = require('child_process');

const MAX_CHANGED_FILES_DEFAULT = 50;

function run(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function isGitRepo(cwd) {
  const out = run(cwd, ['rev-parse', '--is-inside-work-tree']);
  return out !== null && out.trim() === 'true';
}

function currentBranch(cwd) {
  const out = run(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (out === null) return null;
  const branch = out.trim();
  if (branch.length === 0) return null;
  if (branch !== 'HEAD') return branch;

  // Detached HEAD: rev-parse reports the literal string "HEAD" — try to
  // recover a symbolic name, otherwise it's genuinely detached.
  const symbolic = run(cwd, ['symbolic-ref', '--short', 'HEAD']);
  if (symbolic !== null && symbolic.trim().length > 0) return symbolic.trim();
  return null;
}

function currentCommitSha(cwd) {
  const out = run(cwd, ['rev-parse', 'HEAD']);
  if (out === null) return null;
  const sha = out.trim();
  return sha.length > 0 ? sha : null;
}

function isDirty(cwd) {
  const out = run(cwd, ['status', '--porcelain']);
  if (out === null) return false;
  return out.trim().length > 0;
}

function diffStat(cwd) {
  // `diff HEAD --stat` (not bare `diff --stat`) so staged AND unstaged
  // changes both show up — bare `diff --stat` only covers unstaged.
  const out = run(cwd, ['diff', 'HEAD', '--stat']);
  if (out === null) return '';
  return out.trim();
}

function changedFiles(cwd, limit = MAX_CHANGED_FILES_DEFAULT) {
  const out = run(cwd, ['status', '--porcelain']);
  if (out === null) return [];
  const lines = out.split('\n').filter((l) => l.length > 0);
  const entries = lines.map((line) => ({
    status: line.slice(0, 2).trim(),
    path: line.slice(3),
  }));
  if (entries.length <= limit) return entries;
  const truncated = entries.slice(0, limit);
  truncated.push({ status: '...', path: `(${entries.length - limit} more not shown)` });
  return truncated;
}

// commit_sha comes from HANDOFF.md, which the repository supplies. Only a
// plain hex object name reaches git, and never in option position: a value
// like `--output=<path>` once made rev-list write a file.
const SHA_RE = /^[0-9a-f]{4,40}$/;

function commitsAhead(cwd, fromSha) {
  if (typeof fromSha !== 'string' || !SHA_RE.test(fromSha)) return null;
  const out = run(cwd, ['rev-list', '--count', '--end-of-options', `${fromSha}..HEAD`]);
  if (out === null) return null;
  const n = Number(out.trim());
  return Number.isFinite(n) ? n : null;
}

/** Up to `limit` recent commit subjects, newest first — recall seed terms. */
function recentCommitSubjects(cwd, limit = 5) {
  const out = run(cwd, ['log', `-${limit}`, '--pretty=%s']);
  if (out === null) return [];
  return out.split('\n').map((s) => s.trim()).filter((s) => s.length > 0);
}

function coreHooksPath(cwd) {
  const out = run(cwd, ['config', '--get', 'core.hooksPath']);
  if (out === null) return null;
  const trimmed = out.trim();
  return trimmed.length > 0 ? trimmed : null;
}

module.exports = {
  isGitRepo,
  currentBranch,
  currentCommitSha,
  isDirty,
  diffStat,
  changedFiles,
  commitsAhead,
  recentCommitSubjects,
  coreHooksPath,
  MAX_CHANGED_FILES_DEFAULT,
};
