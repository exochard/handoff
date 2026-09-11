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
 * PostCompact hooks have no decision control — the checkpoint is a pure
 * side effect. Since 3.0.0 the stdout is dual-purpose: when the memory
 * store is active it carries hookSpecificOutput.additionalContext (the
 * recall slice, so supported clients re-ground after compaction from
 * checkpoint + memory instead of the lossy summary alone); when memory is
 * off or first-run it stays the plain advisory line for the debug log.
 * Either form is a single-line stdout, pinned by
 * tests/hooks/stdout-contract.test.js.
 *
 * Thin wrapper over lib/checkpoint.js + lib/memory-inject.js.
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
const memoryInject = require('./lib/memory-inject.js');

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

  // Memory re-grounding: when the store is active, emit the recall slice as
  // hookSpecificOutput.additionalContext so supported clients restore what
  // the auto-summary lost — checkpoint (mechanical git state) + memory
  // (cross-session knowledge) together. Older clients ignore the JSON form;
  // when memory is off/first-run, stdout stays the plain advisory line.
  let digest = {};
  try {
    const fs = require('fs');
    const { parseFrontmatter } = require('./lib/frontmatter.js');
    const { handoffPath } = require('./lib/paths.js');
    const hp = handoffPath(root);
    if (fs.existsSync(hp)) {
      const parsed = parseFrontmatter(fs.readFileSync(hp, 'utf8'));
      if (parsed.ok && parsed.data) digest = parsed.data;
    }
  } catch {
    digest = {};
  }

  const { text, reason } = memoryInject.buildMemorySection({
    root,
    digest,
    budget: memoryInject.POSTCOMPACT_BUDGET,
  });
  if (text) {
    const context =
      'NOTE: this session was just compacted. The auto-summary above may have lost detail. ' +
      'Cross-check it against the mechanical checkpoint (.handoff/checkpoint.json) and what ' +
      'memory recalls for this task:\n\n' +
      `## ${memoryInject.MEMORY_HEADING}\n${text}`;
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PostCompact', additionalContext: context },
    }));
    process.exit(0);
  }

  const note = memoryInject.skipNote('re-grounding', reason);
  process.stdout.write(
    (note ? `${note}\n` : '') +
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
