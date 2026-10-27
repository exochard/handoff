#!/usr/bin/env node
'use strict';

/**
 * Idempotent installer/maintainer for the post-commit staleness git hook.
 * Called only from session-start.js, once per session, per project — this
 * is the sole place handoff ever writes into .git/hooks/, since Claude Code's
 * own plugin schema has no install-time/first-load lifecycle event to hook
 * into instead (confirmed: hooks/hooks.json only supports SessionStart /
 * PreCompact / PostCompact / SessionEnd).
 *
 * Never touches anything it doesn't recognize as its own: skips entirely if
 * core.hooksPath is already configured to something else (another tool, e.g.
 * Husky v5+ or the pre-commit framework, already owns hook dispatch), and
 * leaves any existing .git/hooks/post-commit byte-for-byte untouched unless
 * it contains this module's own marker block from a prior run.
 *
 * Maintenance is SessionStart-gated, and that is a real coverage boundary,
 * not a footnote: the staleness nudge only runs when a commit happens in the
 * clone, and this maintenance only runs when a Claude Code session starts in
 * the repo. A repo that gets neither — this one went five weeks without
 * either between 2026-08-06 and 2026-09-11 — drifts silently no matter how
 * correct the code is. Everything below assumes the trigger fired.
 */

const fs = require('fs');
const path = require('path');

const { coreHooksPath } = require('./git.js');

const MARKER_START = '# >>> handoff:post-commit-staleness >>>';
const MARKER_END = '# <<< handoff:post-commit-staleness <<<';

/**
 * The pre-rename markers, kept readable forever and never written again.
 *
 * These strings live in the .git/hooks/post-commit of every clone where the
 * plugin ran before the rename. Dropping them is not a cosmetic change: without
 * them extractBlock() stops recognising those hooks, ensurePostCommitHook()
 * classifies them 'skipped-foreign-hook' and returns before installing
 * anything, and the plugin quietly stops maintaining its own hook in every repo
 * that already had it. Recognising the old name is what makes the rename safe.
 */
const LEGACY_MARKER_START = '# >>> kairos:post-commit-staleness >>>';
const LEGACY_MARKER_END = '# <<< kairos:post-commit-staleness <<<';

function buildBlock(scriptAbsPath) {
  return [
    MARKER_START,
    `if [ -f "${scriptAbsPath}" ]; then`,
    `  node "${scriptAbsPath}" 2>/dev/null || true`,
    'fi',
    MARKER_END,
  ].join('\n');
}

function hookFileContent(scriptAbsPath) {
  return `#!/bin/sh\n${buildBlock(scriptAbsPath)}\n`;
}

/** Locate a block under either marker pair. `legacy` says which one matched. */
function findBlock(content, start, end) {
  const startIdx = content.indexOf(start);
  const endIdx = content.indexOf(end);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return null;
  return { startIdx, endIdx: endIdx + end.length, text: content.slice(startIdx, endIdx + end.length) };
}

function extractBlock(content) {
  const found = findBlock(content, MARKER_START, MARKER_END)
    || findBlock(content, LEGACY_MARKER_START, LEGACY_MARKER_END);
  return found ? found.text : null;
}

// `installNew: false` still repairs a hook installed earlier (script path,
// executable bit, legacy markers) but never writes a hook into a repo
// that has none.
function ensurePostCommitHook(root, scriptAbsPath, { installNew = true } = {}) {
  try {
    if (process.env.HANDOFF_DISABLE_POST_COMMIT_HOOK) {
      return { status: 'disabled', firstInstall: false };
    }

    // Another tool already owns hook dispatch for this repo — never
    // reassign core.hooksPath ourselves, that would silently stop whatever
    // it's currently running on every commit.
    if (coreHooksPath(root)) {
      return { status: 'skipped-custom-hooks-path', firstInstall: false };
    }

    const gitDir = path.join(root, '.git');
    // Deliberately conservative: a worktree or submodule has `.git` as a
    // *file* (pointing at the real gitdir elsewhere), not a directory, and
    // isn't handled here — falling through to "not-a-git-repo" declines to
    // install rather than risk writing to the wrong place.
    if (!fs.existsSync(gitDir) || !fs.statSync(gitDir).isDirectory()) {
      return { status: 'not-a-git-repo', firstInstall: false };
    }

    const hooksDir = path.join(gitDir, 'hooks');
    const hookPath = path.join(hooksDir, 'post-commit');

    if (!fs.existsSync(hookPath)) {
      if (!installNew) return { status: 'not-opted-in', firstInstall: false };
      fs.mkdirSync(hooksDir, { recursive: true });
      fs.writeFileSync(hookPath, hookFileContent(scriptAbsPath), 'utf8');
      fs.chmodSync(hookPath, 0o755);
      return { status: 'installed', firstInstall: true };
    }

    let existing = fs.readFileSync(hookPath, 'utf8');
    const newBlock = buildBlock(scriptAbsPath);

    // Strip any pre-rename block first, so a file carrying both never ends up
    // running the staleness check twice per commit.
    const legacy = findBlock(existing, LEGACY_MARKER_START, LEGACY_MARKER_END);
    let migrated = false;
    if (legacy) {
      const hasCurrent = findBlock(existing, MARKER_START, MARKER_END) !== null;
      existing = existing.slice(0, legacy.startIdx)
        + (hasCurrent ? '' : newBlock)
        + existing.slice(legacy.endIdx);
      migrated = true;
    }

    const current = findBlock(existing, MARKER_START, MARKER_END);
    if (current === null) {
      // Foreign hook (Husky, hand-written, ...) — not ours, never touch it.
      return { status: 'skipped-foreign-hook', firstInstall: false };
    }

    // Health check the byte comparison can't see: git silently SKIPS a
    // post-commit hook that lost its executable bit. The block content can
    // be exactly what we'd write and the hook is still dead — this repo's
    // own drift post-mortem found "installer ran, hook correct, zero nudges"
    // is only a healthy state when the bit is set, so restore it whenever
    // it's missing rather than reporting 'unchanged' over a dead hook.
    if (!migrated && current.text === newBlock) {
      if ((fs.statSync(hookPath).mode & 0o111) === 0) {
        fs.chmodSync(hookPath, 0o755);
        return { status: 'restored', firstInstall: false };
      }
      return { status: 'unchanged', firstInstall: false };
    }

    // Ours, but the embedded script path changed (a version bump moves the
    // plugin cache directory) or the block just came across from the old
    // marker — replace only the marker-delimited block, leave the rest
    // byte-for-byte.
    const updated = existing.slice(0, current.startIdx) + newBlock + existing.slice(current.endIdx);
    fs.writeFileSync(hookPath, updated, 'utf8');
    fs.chmodSync(hookPath, 0o755);
    return { status: migrated ? 'migrated' : 'updated', firstInstall: false };
  } catch {
    return { status: 'error', firstInstall: false };
  }
}

module.exports = {
  ensurePostCommitHook,
  MARKER_START,
  MARKER_END,
  LEGACY_MARKER_START,
  LEGACY_MARKER_END,
};
