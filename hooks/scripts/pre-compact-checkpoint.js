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
 * Thin wrapper over lib/checkpoint.js, shared with the session-end and
 * post-compact checkpoint hooks — the writer lives there.
 *
 * True no-op (no directory even created) when the project isn't a git
 * repo — there is nothing mechanical to checkpoint outside of git state.
 *
 * Always exits 0 — must never break a compaction in progress.
 */

const {
  isGitRepo,
  readStdin,
  resolveFromStdin,
  buildCheckpoint,
  writeCheckpointAtomic,
  checkpointPath,
} = require('./lib/checkpoint.js');

function main() {
  const { cwd, root } = resolveFromStdin(readStdin());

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

  const checkpoint = buildCheckpoint(root, 'pre-compact');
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
