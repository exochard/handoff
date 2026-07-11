#!/usr/bin/env node
'use strict';

/**
 * Fixture-based end-to-end test: chains real invocations of all three hook
 * scripts against one temp project dir + one session_id, the same way a
 * live session would drive them across a turn, and asserts the final Stop
 * output reflects everything accumulated in between.
 */

const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const { createTempNonGitDir, cleanup } = require(path.join(__dirname, '..', 'helpers', 'tmp-repo.js'));

const USER_PROMPT_SUBMIT = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'user-prompt-submit.js');
const POST_TOOL_USE = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'post-tool-use.js');
const STOP = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'stop.js');

let passed = 0;
let failed = 0;
const cleanupDirs = [];

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (err) {
    console.log(`  ✗ ${name}`);
    console.log(`      ${err && err.stack ? err.stack : err}`);
    failed += 1;
  }
}

function runScript(script, dir, payload) {
  return spawnSync('node', [script], { cwd: dir, input: JSON.stringify(payload), encoding: 'utf8', timeout: 10000 });
}

test('full turn: reset -> two tool calls -> stop reflects accumulated evidence', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const sessionId = 'lifecycle-sess-1';

  const resetResult = runScript(USER_PROMPT_SUBMIT, dir, { cwd: dir, session_id: sessionId });
  assert.strictEqual(resetResult.status, 0);

  const testCallResult = runScript(POST_TOOL_USE, dir, {
    cwd: dir,
    session_id: sessionId,
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_response: { is_error: false },
  });
  assert.strictEqual(testCallResult.status, 0);

  const editCallResult = runScript(POST_TOOL_USE, dir, {
    cwd: dir,
    session_id: sessionId,
    tool_name: 'Edit',
    tool_input: { file_path: 'src/foo.js' },
    tool_response: {},
  });
  assert.strictEqual(editCallResult.status, 0);

  const stopResult = runScript(STOP, dir, {
    cwd: dir,
    session_id: sessionId,
    last_assistant_message: 'All tests pass and I fixed the bug in foo.js.',
  });
  assert.strictEqual(stopResult.status, 0);
  assert.strictEqual((stopResult.stdout || '').trim(), '', 'both claims are corroborated, expected silence');
});

test('full turn: a claim about an untouched file surfaces a warning naming it', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const sessionId = 'lifecycle-sess-2';

  runScript(USER_PROMPT_SUBMIT, dir, { cwd: dir, session_id: sessionId });
  runScript(POST_TOOL_USE, dir, {
    cwd: dir,
    session_id: sessionId,
    tool_name: 'Edit',
    tool_input: { file_path: 'src/actual.js' },
    tool_response: {},
  });

  const stopResult = runScript(STOP, dir, {
    cwd: dir,
    session_id: sessionId,
    last_assistant_message: 'I fixed the bug in claimed.js.',
  });
  const payload = JSON.parse(stopResult.stdout);
  assert.ok(payload.hookSpecificOutput.additionalContext.includes('claimed.js'));
});

test('a fresh turn (new UserPromptSubmit) does not see the previous turn\'s evidence', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const sessionId = 'lifecycle-sess-3';

  runScript(USER_PROMPT_SUBMIT, dir, { cwd: dir, session_id: sessionId });
  runScript(POST_TOOL_USE, dir, {
    cwd: dir,
    session_id: sessionId,
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_response: { is_error: false },
  });
  const firstStop = runScript(STOP, dir, {
    cwd: dir,
    session_id: sessionId,
    last_assistant_message: 'tests pass.',
  });
  assert.strictEqual((firstStop.stdout || '').trim(), '');

  // New turn: reset wipes the test-run evidence from the previous turn.
  runScript(USER_PROMPT_SUBMIT, dir, { cwd: dir, session_id: sessionId });
  const secondStop = runScript(STOP, dir, {
    cwd: dir,
    session_id: sessionId,
    last_assistant_message: 'tests pass.',
  });
  const payload = JSON.parse(secondStop.stdout);
  assert.ok(payload.hookSpecificOutput.additionalContext.includes('UNVERIFIED'));
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
