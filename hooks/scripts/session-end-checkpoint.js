#!/usr/bin/env node
'use strict';

/**
 * SessionEnd hook — same mechanical checkpoint as pre-compact-checkpoint.js,
 * written when the session actually ends rather than when compaction fires.
 * "Latest wins": whichever of the checkpoint hooks ran most recently owns the
 * current .handoff/checkpoint.json — there is no history, by design: exactly
 * one current truth, not an accumulating log.
 *
 * Also suggests running /handoff for a narrative capture — a checkpoint is
 * mechanical git-state only, not a substitute for the judgment-driven
 * HANDOFF.md write that /handoff does.
 *
 * Thin wrapper over lib/checkpoint.js, shared with the pre-compact and
 * post-compact checkpoint hooks — the writer lives there.
 *
 * True no-op (no directory even created) when the project isn't a git
 * repo. Always exits 0 — must never break session end.
 *
 * Runtime: ~0.02s cold on an ordinary repo (six short git subprocesses),
 * far inside the ~1.5s shared SessionEnd budget plugin hooks get. The
 * budget cannot be raised per-plugin; if a pathological repo ever needs
 * more, CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS overrides it (see README).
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
      `[handoff] Session-end checkpoint skipped: cwd "${cwd}" no longer exists on disk ` +
        '(the project directory may have been renamed or removed during this session). ' +
        'No checkpoint was written; run /handoff from the new location once you notice.\n'
    );
    process.exit(0);
  }

  if (!isGitRepo(root)) {
    process.exit(0);
  }

  const checkpoint = buildCheckpoint(root, 'session-end');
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
