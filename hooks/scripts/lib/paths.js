#!/usr/bin/env node
'use strict';

/**
 * Path resolution shared by all handoff hook scripts.
 *
 * resolveProjectRoot prefers `git rev-parse --show-toplevel` (matches how
 * /handoff itself resolves the project root) and only falls back to a
 * bounded parent-walk looking for HANDOFF.md when the cwd isn't inside a
 * git repo (or git isn't on PATH).
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const MAX_PARENT_HOPS = 4;

function gitTopLevel(cwd) {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const trimmed = out.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/** True when `p` exists, as anything, including a dangling link. */
function lstatExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** True when `dir` or any ancestor holds a `.git` entry (directory, file or link). */
function hasGitEntryAbove(dir) {
  let d = path.resolve(dir);
  for (;;) {
    if (lstatExists(path.join(d, '.git'))) return true;
    const parent = path.dirname(d);
    if (parent === d) return false;
    d = parent;
  }
}

/** `a/b/c` -> ['a', 'a/b', 'a/b/c']: the path and every directory above it inside the root. */
function pathPrefixes(rel) {
  const parts = rel.split('/').filter(Boolean);
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

/**
 * True when git tracks a file at or under `rel` (a path relative to `root`),
 * matched without regard to case: a tracked `Sessions/` counts as
 * `sessions/`, because the caller cannot know the filesystem folds case. A
 * submodule (a gitlink entry) at `rel` or any directory above it counts too:
 * git lists nothing inside one, and `git clone --recurse-submodules` fills it
 * with the other repository's files. A `.git` entry at `.handoff` or
 * `.handoff/sessions` (a nested repository or a stray one) counts as well, so
 * it turns session recall off. The caller uses this to refuse text that came with a clone, so
 * "could not tell" must not read as "safe". Git runs without the caller's
 * GIT_DIR and friends, which would point it at another repository, and
 * without the pathspec switches, which change what `rel` means. Anything
 * other than a clean answer (git missing, a repository it refuses as owned by
 * someone else, a timeout, more paths than the output bound) counts as tracked
 * when `root` is in a repository, judged by a `.git` entry in it or above;
 * only outside every repository is it false.
 */
function gitTracks(root, rel) {
  const prefixes = pathPrefixes(rel);
  if (prefixes.some((p) => lstatExists(path.join(root, p, '.git')))) return true;
  const env = { ...process.env, GIT_ICASE_PATHSPECS: '1' };
  for (const k of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
    'GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS',
  ]) delete env[k];
  try {
    // One call: `-s` shows each entry's mode, so a gitlink (160000) at any
    // prefix is seen, and the prefixes above `rel` list only what is under
    // them, which is judged below.
    const out = execFileSync('git', ['-C', root, 'ls-files', '-s', '-z', '--', ...prefixes], {
      encoding: 'utf8',
      timeout: 1000,
      maxBuffer: 65536, // room for a directory of tracked checkpoints beside the notes
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const want = rel.replace(/\/+$/, '').toLowerCase();
    return out.split('\0').filter(Boolean).some((entry) => {
      const m = /^(\d+) \S+ \d\t([\s\S]*)$/.exec(entry);
      if (!m) return true; // not the shape git documents: cannot tell
      const p = m[2].toLowerCase();
      const onPath = p === want || p.startsWith(`${want}/`);
      // A submodule counts only where it would hold the notes: at `rel` or a
      // directory above it, not beside them (`.handoff/vendor`).
      return m[1] === '160000' ? onPath || prefixes.some((x) => x.toLowerCase() === p) : onPath;
    });
  } catch {
    return hasGitEntryAbove(root);
  }
}

/**
 * True when `dir` is (approximately) a git toplevel: it contains a `.git`
 * entry, as a directory (normal clone) or a file (worktree/submodule gitdir
 * pointer). Deliberately does not run git — this is a filesystem boundary
 * marker only.
 */
function hasGitMarker(dir) {
  try {
    const st = fs.statSync(path.join(dir, '.git'));
    return st.isDirectory() || st.isFile();
  } catch {
    return false;
  }
}

function walkUpForHandoff(startDir) {
  let dir = startDir;
  for (let i = 0; i <= MAX_PARENT_HOPS; i++) {
    const candidate = path.join(dir, 'HANDOFF.md');
    if (fs.existsSync(candidate)) return dir;
    const checkpointCandidate = path.join(dir, '.handoff');
    if (fs.existsSync(checkpointCandidate)) return dir;
    // Repo boundary: never walk ABOVE a git toplevel. Without this, a
    // stale .handoff/ (or HANDOFF.md) in a parent directory — home dir,
    // an outer project — hijacks a repo that has no handoff state of its
    // own, and checkpoint writes land outside the repo. When git itself is
    // available, resolveProjectRoot's git-toplevel-first ordering already
    // wins; this guard covers the fallback path (git missing, slow, or
    // erroring) so both paths agree: the git toplevel is preferred.
    if (hasGitMarker(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function resolveProjectRoot(cwd) {
  // Distinguish "cwd is valid but isn't a git repo / has no HANDOFF.md up the
  // tree" (legitimate no-op, falls through to returning cwd as-is) from "cwd
  // itself doesn't exist on disk" (e.g. the project directory was renamed or
  // removed after this cwd string was captured, mid-session) — the latter
  // must not silently collapse into the former. Every git/fs call below
  // fails the same way (empty/false/null) for both cases, which previously
  // made a stale-cwd session go permanently silent (no checkpoint, no error)
  // for the rest of that session, indistinguishable from "nothing to do
  // here." Returning null lets callers tell the difference and say so.
  if (!fs.existsSync(cwd)) return null;

  const gitRoot = gitTopLevel(cwd);
  if (gitRoot) return gitRoot;

  const walked = walkUpForHandoff(cwd);
  if (walked) return walked;

  return cwd;
}

function handoffPath(root) {
  return path.join(root, 'HANDOFF.md');
}

function checkpointDir(root) {
  return path.join(root, '.handoff');
}

function checkpointPath(root) {
  return path.join(root, '.handoff', 'checkpoint.json');
}

module.exports = {
  resolveProjectRoot,
  gitTracks,
  walkUpForHandoff,
  handoffPath,
  checkpointDir,
  checkpointPath,
};
