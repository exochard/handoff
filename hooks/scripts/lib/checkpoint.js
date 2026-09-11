#!/usr/bin/env node
'use strict';

/**
 * Shared writer for the mechanical git-state checkpoint
 * (.handoff/checkpoint.json), used by every checkpoint hook
 * (pre-compact, session-end, post-compact).
 *
 * "Latest wins": whichever hook ran most recently owns the current
 * checkpoint.json — there is no history, by design: exactly one current
 * truth, not an accumulating log. The checkpoint is mechanical git-state
 * only (zero LLM judgment), not a substitute for the narrative HANDOFF.md
 * write that /handoff does.
 *
 * True no-op (no directory even created) when the project isn't a git
 * repo — there is nothing mechanical to checkpoint outside of git state.
 */

const fs = require('fs');

const { checkpointDir, checkpointPath, resolveProjectRoot } = require('./paths.js');
const {
  isGitRepo,
  currentBranch,
  currentCommitSha,
  isDirty,
  diffStat,
  changedFiles,
} = require('./git.js');

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function writeCheckpointAtomic(root, checkpoint) {
  const dir = checkpointDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const finalPath = checkpointPath(root);
  const tmpPath = `${finalPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(checkpoint, null, 2), 'utf8');
  fs.renameSync(tmpPath, finalPath);
}

function buildCheckpoint(root, writtenBy) {
  return {
    schema_version: 1,
    written_by: writtenBy,
    written_at: new Date().toISOString(),
    cwd: root,
    git: {
      branch: currentBranch(root),
      commit_sha: currentCommitSha(root),
      dirty: isDirty(root),
      diff_stat: diffStat(root),
      changed_files: changedFiles(root),
    },
  };
}

/**
 * Resolve the project root the way every checkpoint hook does: parse {cwd}
 * from the hook's stdin JSON (fall back to process.cwd()), then resolve.
 * Returns { cwd, root } — root is null when cwd no longer exists on disk
 * (the project directory was renamed or removed mid-session), which
 * callers must distinguish from a plain no-op.
 */
function resolveFromStdin(raw) {
  let cwd = process.cwd();
  try {
    const input = JSON.parse(raw);
    if (input && typeof input.cwd === 'string' && input.cwd.length > 0) {
      cwd = input.cwd;
    }
  } catch {
    // stdin not JSON or empty — fall back to process.cwd()
  }
  return { cwd, root: resolveProjectRoot(cwd) };
}

module.exports = {
  isGitRepo,
  readStdin,
  writeCheckpointAtomic,
  buildCheckpoint,
  resolveFromStdin,
  checkpointPath,
};
