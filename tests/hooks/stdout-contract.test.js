#!/usr/bin/env node
'use strict';

/**
 * Stdout contract for every hook script, pinned against the parsing rules
 * in the current Claude Code hooks reference (v2.1.268):
 *
 *   - stdout starting with '{' and ending with '}' is parsed as JSON; if
 *     that parse FAILS, the hook is reported as a hook error (non-blocking,
 *     but noisy) — since v2.1.248; before that it was silently treated as
 *     plain text.
 *   - multi-line output where every line parses as its own JSON is plain
 *     text ONLY when no line sets a field; if any line sets a field the
 *     WHOLE output is a parse failure.
 *   - anything not starting with '{' is plain text.
 *
 * So every script here must emit exactly one of: nothing, one valid
 * single-line JSON object, or plain text that does not start with '{'.
 * This test runs each script for real and asserts that shape — an audit
 * made mechanical, so a future edit can't ship output that v2.1.248+ turns
 * into a hook error.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const {
  createTempGitRepo,
  writeHandoff,
  cleanup,
} = require(path.join(__dirname, '..', 'helpers', 'tmp-repo.js'));

const SCRIPTS = {
  'session-start': path.join(__dirname, '..', '..', 'hooks', 'scripts', 'session-start.js'),
  'pre-compact-checkpoint': path.join(__dirname, '..', '..', 'hooks', 'scripts', 'pre-compact-checkpoint.js'),
  'post-compact-checkpoint': path.join(__dirname, '..', '..', 'hooks', 'scripts', 'post-compact-checkpoint.js'),
  'session-end-checkpoint': path.join(__dirname, '..', '..', 'hooks', 'scripts', 'session-end-checkpoint.js'),
  'post-commit-staleness': path.join(__dirname, '..', '..', 'hooks', 'scripts', 'post-commit-staleness.js'),
};

let passed = 0;
let failed = 0;
const cleanupDirs = [];

function test(name, fn) {
  try {
    fn();
    console.log(`  ok - ${name}`);
    passed += 1;
  } catch (e) {
    failed += 1;
    console.error(`  FAIL - ${name}\n    ${e.message}`);
  }
}

function runScript(script, dir, input) {
  return spawnSync('node', [script], {
    cwd: dir,
    input: input !== undefined ? input : JSON.stringify({ cwd: dir, source: 'startup' }),
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env,
      HANDOFF_DISABLE_POST_COMMIT_HOOK: '1',
      HANDOFF_MAX_INJECT_CHARS: '100000',
      HANDOFF_MEMORY: 'off',
    },
  });
}

/** Asserts the v2.1.248-safe stdout shape for one script run. */
function assertStdoutContract(result, label) {
  assert.strictEqual(result.status, 0, `${label}: must always exit 0`);
  const out = result.stdout || '';
  const trimmed = out.trim();
  if (trimmed.length === 0) return { kind: 'empty' };

  if (trimmed.startsWith('{') || trimmed.endsWith('}')) {
    // JSON-looking: the whole output must be exactly one parseable object.
    assert.ok(
      trimmed.startsWith('{') && trimmed.endsWith('}'),
      `${label}: output starts or ends with a brace but isn't one JSON object: ${JSON.stringify(trimmed.slice(0, 120))}`
    );
    const parsed = JSON.parse(trimmed); // throws -> test failure
    assert.strictEqual(typeof parsed, 'object', `${label}: JSON output must be an object`);
    // Single line only: multi-line brace output is the ambiguous case the
    // hook runner treats as parse-failure when a field is set.
    assert.ok(!trimmed.includes('\n'), `${label}: JSON output must be a single line`);
    return { kind: 'json', parsed };
  }

  // Plain text: never JSON-looking, per the reference's third rule.
  assert.ok(!trimmed.startsWith('{'), `${label}: plain text must not start with '{'`);
  return { kind: 'text' };
}

function staleHandoffContent() {
  return [
    '---',
    'schema_version: 1',
    `last_updated: ${new Date().toISOString()}`,
    'project: stdout-contract',
    'branch: main',
    `commit_sha: ${'0'.repeat(40)}`,
    'status: in-progress',
    'goal: g',
    'next_step: n',
    'blockers_count: 0',
    '---',
    '# HANDOFF',
    '',
    '## Goal',
    'g',
    '',
  ].join('\n');
}

// --- session-start: emits the JSON payload form ---

test('session-start with a v2 HANDOFF.md: single-line JSON with hookSpecificOutput', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  writeHandoff(dir, staleHandoffContent());

  const { kind, parsed } = assertStdoutContract(runScript(SCRIPTS['session-start'], dir), 'session-start');
  assert.strictEqual(kind, 'json');
  assert.strictEqual(parsed.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.strictEqual(typeof parsed.hookSpecificOutput.additionalContext, 'string');
});

test('session-start with no HANDOFF.md: empty stdout', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init', '--quiet'], { cwd: dir, stdio: 'ignore' });

  const { kind } = assertStdoutContract(runScript(SCRIPTS['session-start'], dir), 'session-start(no file)');
  assert.strictEqual(kind, 'empty');
});

// --- checkpoint hooks: plain-text advisory lines ---

for (const name of ['pre-compact-checkpoint', 'post-compact-checkpoint', 'session-end-checkpoint']) {
  test(`${name}: plain text, never JSON-looking`, () => {
    const dir = createTempGitRepo();
    cleanupDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init', '--quiet'], { cwd: dir, stdio: 'ignore' });

    const { kind } = assertStdoutContract(runScript(SCRIPTS[name], dir), name);
    assert.strictEqual(kind, 'text');
  });
}

// --- post-commit staleness: plain text nudge or silence ---

test('post-commit-staleness when stale: plain text nudge', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  writeHandoff(dir, staleHandoffContent());

  const { kind } = assertStdoutContract(runScript(SCRIPTS['post-commit-staleness'], dir, ''), 'post-commit-staleness(stale)');
  assert.strictEqual(kind, 'text');
});

test('post-commit staleness when fresh: empty stdout', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  writeHandoff(dir, staleHandoffContent().replace(`${'0'.repeat(40)}`, sha));

  const { kind } = assertStdoutContract(runScript(SCRIPTS['post-commit-staleness'], dir, ''), 'post-commit-staleness(fresh)');
  assert.strictEqual(kind, 'empty');
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
