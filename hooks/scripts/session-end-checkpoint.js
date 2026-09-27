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
 * Since 3.0.0 this hook also captures the session into the memory store
 * (lib/memory-capture.js): one episode per session end — project, branch,
 * goal from the HANDOFF digest when present, outcome from the mechanical
 * git delta — plus folding .handoff/notes.md into the episode's notes.
 * Best-effort: HANDOFF_MEMORY=off or an unreadable store skips silently
 * and never breaks session end.
 *
 * Since 3.3 this hook also finalizes this session's notes file (see
 * memory/session-notes.js): refreshes its name from the transcript, renames
 * it from `<date>-<id8>.md` to `<date>-<slug>.md` once a name exists, and
 * deletes it if it never got a single note line. This runs before the
 * git-repo check below and is independent of the memory store — a project
 * with no git repo still gets its session notes finalized.
 *
 * Thin wrapper over lib/checkpoint.js + lib/memory-capture.js.
 *
 * True no-op (no directory even created) when the project isn't a git
 * repo. Always exits 0 — must never break session end.
 *
 * Runtime: ~0.02s cold on an ordinary repo (six short git subprocesses),
 * far inside the ~1.5s shared SessionEnd budget plugin hooks get. The
 * budget cannot be raised per-plugin; if a pathological repo ever needs
 * more, CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS overrides it (see README).
 */

const path = require('path');
const {
  isGitRepo,
  readStdin,
  resolveFromStdin,
  buildCheckpoint,
  writeCheckpointAtomic,
  checkpointPath,
} = require('./lib/checkpoint.js');
const { captureSessionEnd } = require('./lib/memory-capture.js');
const sessionNotes = require(path.join(__dirname, '..', '..', 'memory', 'session-notes.js'));

function parseIdentity(raw) {
  try {
    const input = JSON.parse(raw);
    return {
      sessionId: input && typeof input.session_id === 'string' ? input.session_id : null,
      transcriptPath: input && typeof input.transcript_path === 'string' ? input.transcript_path : null,
    };
  } catch {
    return { sessionId: null, transcriptPath: null };
  }
}

function main() {
  const raw = readStdin();
  const { cwd, root } = resolveFromStdin(raw);

  if (root === null) {
    process.stdout.write(
      `[handoff] Session-end checkpoint skipped: cwd "${cwd}" no longer exists on disk ` +
        '(the project directory may have been renamed or removed during this session). ' +
        'No checkpoint was written; run /handoff from the new location once you notice.\n'
    );
    process.exit(0);
  }

  // Session notes: independent of git and of the memory store below — a
  // non-git project still gets its session notes file finalized. Best-
  // effort; finalizeSession already never throws, but this hook must never
  // break session end regardless.
  try {
    const { sessionId, transcriptPath } = parseIdentity(raw);
    sessionNotes.finalizeSession(root, { sessionId, transcriptPath });
  } catch {
    /* never break session end */
  }

  if (!isGitRepo(root)) {
    process.exit(0);
  }

  const checkpoint = buildCheckpoint(root, 'session-end');
  writeCheckpointAtomic(root, checkpoint);

  // Memory capture: record this session as an episode (goal from the HANDOFF
  // digest when present, outcome from the mechanical git delta) and fold any
  // .handoff/notes.md observations into it. Best-effort by contract — a
  // memory failure must never break session end.
  const captured = captureSessionEnd(root, checkpoint);
  const memoryNote = captured
    ? ` Memory episode ${captured.episode} recorded${captured.notesFolded > 0 ? `; ${captured.notesFolded} note(s) folded from .handoff/notes.md` : ''}.`
    : '';

  process.stdout.write(
    `[handoff] Session-end checkpoint written to ${checkpointPath(root)} ` +
      `(branch: ${checkpoint.git.branch || 'N/A'}, ` +
      `commit: ${checkpoint.git.commit_sha ? checkpoint.git.commit_sha.slice(0, 8) : 'N/A'}, ` +
      `dirty: ${checkpoint.git.dirty ? 'yes' : 'no'}).` +
      memoryNote +
      ' If you plan to continue this work later, run /handoff for a full narrative capture ' +
      '(this checkpoint is mechanical git state only, not a substitute).\n'
  );
  process.exit(0);
}

try {
  main();
} catch {
  process.exit(0);
}
