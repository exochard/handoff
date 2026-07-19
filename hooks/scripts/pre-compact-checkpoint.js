#!/usr/bin/env node
'use strict';

/**
 * PreCompact hook — zero-cost mechanical safety-net checkpoint.
 *
 * PreCompact and SessionEnd are fire-and-forget (no additionalContext
 * support, stdout is all they can do), and there is no early warning
 * before compaction — PreCompact firing IS the only signal. So instead of
 * a decorative reminder (v1 behavior), this writes a small, purely
 * mechanical (zero LLM judgment) snapshot of the current git state to
 * .handoff/checkpoint.json, atomically. The next SessionStart, when
 * source === "compact", reads this back and injects it to correct for
 * whatever detail the auto-summary that just ran may have lost.
 *
 * True no-op (no directory even created) when the project isn't a git
 * repo — there is nothing mechanical to checkpoint outside of git state.
 *
 * Always exits 0 — must never break a compaction in progress.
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
      `[handoff] Pre-compaction checkpoint skipped: cwd "${cwd}" no longer exists on disk ` +
        '(the project directory may have been renamed or removed during this session). ' +
        'No checkpoint was written.\n'
    );
    process.exit(0);
  }

  if (!isGitRepo(root)) {
    // No git state to checkpoint; true no-op, don't create .handoff/.
    process.exit(0);
  }

  const checkpoint = {
    schema_version: 1,
    written_by: 'pre-compact',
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
    `[handoff] Pre-compaction checkpoint written to ${checkpointPath(root)} ` +
      `(branch: ${checkpoint.git.branch || 'N/A'}, ` +
      `commit: ${checkpoint.git.commit_sha ? checkpoint.git.commit_sha.slice(0, 8) : 'N/A'}, ` +
      `dirty: ${checkpoint.git.dirty ? 'yes' : 'no'}).\n`
  );
  process.exit(0);
}

try {
  main();
} catch {
  process.exit(0);
}
