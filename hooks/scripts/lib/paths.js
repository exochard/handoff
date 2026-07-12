#!/usr/bin/env node
'use strict';

/**
 * Path resolution shared by all handoff hook scripts.
 *
 * resolveProjectRoot prefers `git rev-parse --show-toplevel` (matches how
 * /kairos itself resolves the project root) and only falls back to a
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

function walkUpForHandoff(startDir) {
  let dir = startDir;
  for (let i = 0; i <= MAX_PARENT_HOPS; i++) {
    const candidate = path.join(dir, 'HANDOFF.md');
    if (fs.existsSync(candidate)) return dir;
    const checkpointCandidate = path.join(dir, '.handoff');
    if (fs.existsSync(checkpointCandidate)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function resolveProjectRoot(cwd) {
  const gitRoot = gitTopLevel(cwd);
  if (gitRoot) return gitRoot;

  const walked = walkUpForHandoff(cwd);
  if (walked) return walked;

  return cwd;
}

function handoffPath(root) {
  return path.join(root, 'HANDOFF.md');
}

function handoffArchivePath(root) {
  return path.join(root, 'HANDOFF-ARCHIVE.md');
}

function checkpointDir(root) {
  return path.join(root, '.handoff');
}

function checkpointPath(root) {
  return path.join(root, '.handoff', 'checkpoint.json');
}

module.exports = {
  resolveProjectRoot,
  handoffPath,
  handoffArchivePath,
  checkpointDir,
  checkpointPath,
};
