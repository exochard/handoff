#!/usr/bin/env node
'use strict';

/**
 * SessionEnd hook — same mechanical checkpoint as pre-compact-checkpoint.js,
 * written when the session actually ends rather than when compaction fires.
 * "Latest wins": whichever of the two hooks ran most recently owns the
 * current .handoff/checkpoint.json — there is no history, by design: exactly
 * one current truth, not an accumulating log.
 *
 * Also suggests running /handoff for a narrative capture — a checkpoint is
 * mechanical git-state only, not a substitute for the judgment-driven
 * HANDOFF.md write that /handoff does.
 *
 * True no-op (no directory even created) when the project isn't a git
 * repo. Always exits 0 — must never break session end.
 */

const fs = require('fs');

const { resolveProjectRoot, checkpointDir, checkpointPath } = require('./lib/paths.js');
const {
  isGitRepo,
  currentBranch,
  currentCommitSha,
  isDirty,
  diffStat,
  changedFiles,
} = require('./lib/git.js');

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

function main() {
  const raw = readStdin();
  let cwd = process.cwd();
  try {
    const input = JSON.parse(raw);
    if (input && typeof input.cwd === 'string' && input.cwd.length > 0) {
      cwd = input.cwd;
    }
  } catch {
    // stdin not JSON or empty — fall back to process.cwd()
  }

  const root = resolveProjectRoot(cwd);

  if (root === null) {
    process.stdout.write(
      `[handoff] Session-end checkpoint skipped: cwd "${cwd}" no longer exists on disk ` +
        '(the project directory may have been renamed or removed during this session). ' +
        'No checkpoint was written; run /handoff from the new location once you notice.\n'
    );
    process.exit(0);
  }

  if (!isGitRepo(root)) {
    process.exit(0);
  }

  const checkpoint = {
    schema_version: 1,
    written_by: 'session-end',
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

  writeCheckpointAtomic(root, checkpoint);

  process.stdout.write(
    `[handoff] Session-end checkpoint written to ${checkpointPath(root)} ` +
      `(branch: ${checkpoint.git.branch || 'N/A'}, ` +
      `commit: ${checkpoint.git.commit_sha ? checkpoint.git.commit_sha.slice(0, 8) : 'N/A'}, ` +
      `dirty: ${checkpoint.git.dirty ? 'yes' : 'no'}). ` +
      'If you plan to continue this work later, run /handoff for a full narrative capture ' +
      '(this checkpoint is mechanical git state only, not a substitute).\n'
  );
  process.exit(0);
}

try {
  main();
} catch {
  process.exit(0);
}
