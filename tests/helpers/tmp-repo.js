#!/usr/bin/env node
'use strict';

/**
 * Shared test helpers for creating hermetic temp directories (git and
 * non-git) that hook/lib tests can point HANDOFF scripts at, without ever
 * touching this project's own real HANDOFF.md or .git.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createTempGitRepo() {
  const dir = mkTempDir('handoff-test-git-');
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  // Hermetic: set identity locally so commits work even with no global
  // git config in the environment running the tests.
  execFileSync('git', ['config', 'user.email', 'handoff-tests@example.com'], {
    cwd: dir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Handoff Tests'], {
    cwd: dir,
    stdio: 'ignore',
  });
  // Default branch name varies by global git config (init.defaultBranch);
  // pin it explicitly so tests don't depend on the host's git config.
  try {
    execFileSync('git', ['checkout', '-b', 'main', '--quiet'], {
      cwd: dir,
      stdio: 'ignore',
    });
  } catch {
    // Some git versions error on -b for an unborn HEAD with no commits yet
    // in certain configs; symbolic-ref is the safe fallback.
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
  return mkTempDir('handoff-test-nogit-');
}

function writeHandoff(dir, content) {
  fs.writeFileSync(path.join(dir, 'HANDOFF.md'), content, 'utf8');
}

function writeCheckpoint(dir, obj) {
  const checkpointDir = path.join(dir, '.handoff');
  fs.mkdirSync(checkpointDir, { recursive: true });
  fs.writeFileSync(
    path.join(checkpointDir, 'checkpoint.json'),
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
  writeHandoff,
  writeCheckpoint,
  cleanup,
};
