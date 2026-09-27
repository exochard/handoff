#!/usr/bin/env node
'use strict';

/**
 * PostCompact hook — writes the same mechanical checkpoint as
 * pre-compact-checkpoint.js, after compaction completes.
 *
 * PreCompact fires before the compact operation with zero lead time, and
 * in practice it can be skipped (a compaction triggered internally may
 * not always run user hooks first). PostCompact is the guaranteed
 * counterpart: it runs after every compaction completes, so the
 * checkpoint's written_at timestamp landing AFTER the auto-summary ran is
 * itself the mechanical signal "a compaction happened around this state".
 * The next SessionStart with source === "compact" reads this back to
 * correct for whatever detail the summary may have lost.
 *
 * PostCompact hooks have no decision control and cannot add context:
 * Claude Code displays a PostCompact additionalContext but does not put it
 * in the model's context. The checkpoint is a pure side effect, and stdout
 * is the plain advisory line for the debug log, pinned by
 * tests/hooks/stdout-contract.test.js. Re-grounding (checkpoint + memory
 * recall) is delivered by SessionStart with source "compact", which fires
 * right after this hook.
 *
 * Thin wrapper over lib/checkpoint.js.
 *
 * True no-op (no directory even created) when the project isn't a git
 * repo. Always exits 0 — must never break the session.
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
      `[handoff] Post-compaction checkpoint skipped: cwd "${cwd}" no longer exists on disk ` +
        '(the project directory may have been renamed or removed during this session). ' +
        'No checkpoint was written.\n'
    );
    process.exit(0);
  }

  if (!isGitRepo(root)) {
    process.exit(0);
  }

  const checkpoint = buildCheckpoint(root, 'post-compact');
  writeCheckpointAtomic(root, checkpoint);

  process.stdout.write(
    `[handoff] Post-compaction checkpoint written to ${checkpointPath(root)} ` +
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
