#!/usr/bin/env node
'use strict';

/**
 * Idempotent installer/maintainer for the post-commit staleness git hook.
 * Called only from session-start.js, once per session, per project — this
 * is the sole place Kairos ever writes into .git/hooks/, since Claude Code's
 * own plugin schema has no install-time/first-load lifecycle event to hook
 * into instead (confirmed: hooks/hooks.json only supports SessionStart /
 * PreCompact / SessionEnd).
 *
 * Never touches anything it doesn't recognize as its own: skips entirely if
 * core.hooksPath is already configured to something else (another tool, e.g.
 * Husky v5+ or the pre-commit framework, already owns hook dispatch), and
 * leaves any existing .git/hooks/post-commit byte-for-byte untouched unless
 * it contains this module's own marker block from a prior run.
 */

const fs = require('fs');
const path = require('path');

const { coreHooksPath } = require('./git.js');

const MARKER_START = '# >>> kairos:post-commit-staleness >>>';
const MARKER_END = '# <<< kairos:post-commit-staleness <<<';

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

function extractBlock(content) {
  const startIdx = content.indexOf(MARKER_START);
  const endIdx = content.indexOf(MARKER_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return null;
  return content.slice(startIdx, endIdx + MARKER_END.length);
}

function ensurePostCommitHook(root, scriptAbsPath) {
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
      fs.mkdirSync(hooksDir, { recursive: true });
      fs.writeFileSync(hookPath, hookFileContent(scriptAbsPath), 'utf8');
      fs.chmodSync(hookPath, 0o755);
      return { status: 'installed', firstInstall: true };
    }

    const existing = fs.readFileSync(hookPath, 'utf8');
    const existingBlock = extractBlock(existing);
    if (existingBlock === null) {
      // Foreign hook (Husky, hand-written, ...) — not ours, never touch it.
      return { status: 'skipped-foreign-hook', firstInstall: false };
    }

    const newBlock = buildBlock(scriptAbsPath);
    if (existingBlock === newBlock) {
      return { status: 'unchanged', firstInstall: false };
    }

    // Ours from a prior run, but the embedded script path changed (e.g. a
    // Kairos version bump moved the plugin cache directory) — replace only
    // the marker-delimited block, leave everything else byte-for-byte.
    const startIdx = existing.indexOf(MARKER_START);
    const endIdx = existing.indexOf(MARKER_END) + MARKER_END.length;
    const updated = existing.slice(0, startIdx) + newBlock + existing.slice(endIdx);
    fs.writeFileSync(hookPath, updated, 'utf8');
    fs.chmodSync(hookPath, 0o755);
    return { status: 'updated', firstInstall: false };
  } catch {
    return { status: 'error', firstInstall: false };
  }
}

module.exports = { ensurePostCommitHook, MARKER_START, MARKER_END };
