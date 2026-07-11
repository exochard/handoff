#!/usr/bin/env node
'use strict';

/**
 * Shared test helpers for creating hermetic temp directories (git and
 * non-git) that receipts hook/lib tests can point scripts at, without ever
 * touching this project's own real .git or .receipts/ state.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createTempGitRepo() {
  const dir = mkTempDir('receipts-test-git-');
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'receipts-tests@example.com'], {
    cwd: dir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Receipts Tests'], {
    cwd: dir,
    stdio: 'ignore',
  });
  try {
    execFileSync('git', ['checkout', '-b', 'main', '--quiet'], {
      cwd: dir,
      stdio: 'ignore',
    });
  } catch {
    try {
      execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], {
        cwd: dir,
        stdio: 'ignore',
      });
    } catch {
      // ignore — worst case tests see whatever the default branch name is
    }
  }
  return dir;
}

function createTempNonGitDir() {
  return mkTempDir('receipts-test-nogit-');
}

function writeLedger(dir, sessionId, obj) {
  const ledgerDir = path.join(dir, '.receipts');
  fs.mkdirSync(ledgerDir, { recursive: true });
  fs.writeFileSync(
    path.join(ledgerDir, `ledger-${sessionId}.json`),
    JSON.stringify(obj, null, 2),
    'utf8'
  );
}

function cleanup(dir) {
  if (!dir) return;
  fs.rmSync(dir, { recursive: true, force: true });
}

module.exports = {
  createTempGitRepo,
  createTempNonGitDir,
  writeLedger,
  cleanup,
};
