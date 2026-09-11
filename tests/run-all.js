#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency test runner: walks tests/**\/*.test.js (excluding
 * tests/helpers/, which holds shared fixtures rather than tests), runs each
 * file as its own `node <file>` child process, and aggregates pass/fail.
 *
 * Each *.test.js file is self-contained (own tiny test() runner, own
 * assert/child_process/fs/os/path requires) and exits 0 on success, 1 on
 * any failed case — this script just collects those exit codes and prints
 * a summary. Designed to run standalone with zero external dependencies.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TESTS_ROOT = path.join(__dirname);
const HELPERS_DIR = path.join(TESTS_ROOT, 'helpers');

function walk(dir, results) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full === HELPERS_DIR) continue;
      walk(full, results);
    } else if (entry.isFile() && entry.name.endsWith('.test.js')) {
      results.push(full);
    }
  }
  return results;
}

function sanitizedEnv() {
  const env = { ...process.env };
  // Strip any git plumbing env vars that could leak the *outer* repo's git
  // context into the temp git repos created for tests, which would make
  // git operations inside a temp repo silently operate on the wrong
  // worktree/index instead.
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_PREFIX;
  // Strip ambient memory-store configuration so hook tests cannot touch (or
  // read from) a real memory store by accident; memory tests set these
  // explicitly per spawn.
  delete env.HANDOFF_MEMORY_DIR;
  delete env.HANDOFF_MEMORY_BACKEND;
  delete env.HANDOFF_MEMORY;
  delete env.HANDOFF_MEMORY_VERBOSE;
  delete env.HANDOFF_MEMORY_INJECT_CHARS;
  delete env.HANDOFF_MEMORY_LINK_FANOUT;
  delete env.HANDOFF_MEMORY_EPISODE_CAP;
  return env;
}

function main() {
  const files = walk(TESTS_ROOT, []).sort();

  if (files.length === 0) {
    console.log('No test files found under tests/.');
    process.exit(1);
  }

  const env = sanitizedEnv();
  let totalFiles = 0;
  let failedFiles = 0;

  for (const file of files) {
    totalFiles += 1;
    const rel = path.relative(process.cwd(), file);
    const result = spawnSync('node', [file], {
      encoding: 'utf8',
      timeout: 15000,
      env,
    });

    const passed = result.status === 0 && !result.error;
    if (!passed) failedFiles += 1;

    console.log(`\n=== ${rel} ===`);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.error) {
      console.log(`✗ failed to spawn: ${result.error.message}`);
    } else if (result.signal) {
      console.log(`✗ terminated by signal ${result.signal}`);
    } else if (result.status !== 0) {
      console.log(`✗ exited with status ${result.status}`);
    }
  }

  console.log('\n' + '='.repeat(50));
  console.log(
    `Test files: ${totalFiles - failedFiles}/${totalFiles} passed` +
      (failedFiles > 0 ? `, ${failedFiles} FAILED` : '')
  );
  console.log('='.repeat(50));

  process.exit(failedFiles > 0 ? 1 : 0);
}

main();
