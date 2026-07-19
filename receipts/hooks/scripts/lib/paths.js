#!/usr/bin/env node
'use strict';

/**
 * Path resolution shared by all receipts hook scripts.
 *
 * resolveProjectRoot prefers `git rev-parse --show-toplevel` and falls back
 * to cwd when the cwd isn't inside a git repo (or git isn't on PATH) —
 * receipts doesn't depend on any other plugin being installed, so unlike
 * handoff's own paths.js there's no HANDOFF.md-specific parent-walk here.
 */

const path = require('path');
const { execFileSync } = require('child_process');

function gitTopLevel(cwd) {
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const trimmed = out.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function resolveProjectRoot(cwd) {
  const gitRoot = gitTopLevel(cwd);
  if (gitRoot) return gitRoot;
  return cwd;
}

function ledgerDir(root) {
  return path.join(root, '.receipts');
}

function ledgerPath(root, sessionId) {
  const safeId = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'unknown';
  return path.join(ledgerDir(root), `ledger-${safeId}.json`);
}

module.exports = {
  resolveProjectRoot,
  ledgerDir,
  ledgerPath,
};
