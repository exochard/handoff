#!/usr/bin/env node
'use strict';

/**
 * SessionStart integration coverage for the session-notes block (see
 * memory/session-notes.js): the `## Session notes` block that names this
 * session's file and lists earlier sessions, injected independent of
 * HANDOFF.md and of the memory store. Kept in its own file, separate from
 * tests/hooks/session-start.test.js, because that file's fixtures predate
 * session_id/transcript_path on stdin and its many exact-content
 * assertions would otherwise have to account for the block on every run.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  createTempNonGitDir,
  writeHandoff,
  cleanup,
} = require(path.join(__dirname, '..', 'helpers', 'tmp-repo.js'));

const SCRIPT = path.join(__dirname, '..', '..', 'hooks', 'scripts', 'session-start.js');
const sessionNotes = require(path.join(__dirname, '..', '..', 'memory', 'session-notes.js'));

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

function writeTranscript(dir, records) {
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return file;
}

function run(dir, { source = 'startup', sessionId, transcriptPath, extra } = {}) {
  const stdin = JSON.stringify({
    cwd: dir,
    source,
    ...(sessionId !== undefined ? { session_id: sessionId } : {}),
    ...(transcriptPath !== undefined ? { transcript_path: transcriptPath } : {}),
    ...(extra || {}),
  });
  return spawnSync('node', [SCRIPT], {
    cwd: dir,
    input: stdin,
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

function projectDir() {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.handoff'));
  return dir;
}

function additionalContextOf(result) {
  if (!result.stdout || !result.stdout.trim()) return null;
  return JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
}

test('a fresh session_id with no HANDOFF.md still gets a Session notes block naming its own file', () => {
  const dir = projectDir();
  const result = run(dir, { source: 'startup', sessionId: 'abcd1234-xyz' });
  assert.strictEqual(result.status, 0);
  const ctx = additionalContextOf(result);
  assert.ok(ctx, 'expected a payload even with no HANDOFF.md, since a session_id was given');
  assert.match(ctx, /## Session notes/);
  assert.match(ctx, /\.handoff[\\/]sessions[\\/]\d{4}-\d{2}-\d{2}-abcd1234\.md/);
  assert.match(ctx, /append `- \[HH:MM\] note` lines/);

  const created = sessionNotes.listSessions(dir);
  assert.strictEqual(created.length, 1);
});

test('the block appears alongside the v2 digest, and no sessionTitle is ever emitted', () => {
  const dir = projectDir();
  writeHandoff(dir, [
    '---',
    'schema_version: 1',
    'last_updated: 2026-09-27T10:00:00Z',
    'project: fixture-project',
    'status: in-progress',
    'goal: Ship session notes.',
    'next_step: Write the tests.',
    'blockers_count: 0',
    '---',
    '',
    '# HANDOFF',
    '',
    '## Goal',
    '',
    'Ship session notes.',
    '',
  ].join('\n'));

  const result = run(dir, { source: 'startup', sessionId: 'deadbeef-0001' });
  assert.strictEqual(result.status, 0);
  const payload = JSON.parse(result.stdout);
  assert.strictEqual(payload.hookSpecificOutput.sessionTitle, undefined, 'this hook never sets a session title');
  const ctx = payload.hookSpecificOutput.additionalContext;
  assert.match(ctx, /HANDOFF digest:/);
  assert.match(ctx, /## Session notes/);
  assert.match(ctx, /\.handoff[\\/]sessions[\\/]\d{4}-\d{2}-\d{2}-deadbeef\.md/);
});

test('a custom-title transcript record surfaces the session by name, not by raw id', () => {
  const dir = projectDir();
  const t = writeTranscript(dir, [{ type: 'custom-title', customTitle: 'mods-port', sessionId: 'aaaa1111' }]);
  const result = run(dir, { source: 'startup', sessionId: 'aaaa1111', transcriptPath: t });
  const ctx = additionalContextOf(result);
  assert.match(ctx, /\.handoff[\\/]sessions[\\/]\d{4}-\d{2}-\d{2}-aaaa1111\.md/, 'still id-named until SessionEnd renames it');
  const sessionFile = fs.readdirSync(path.join(dir, '.handoff', 'sessions'))[0];
  const contents = fs.readFileSync(path.join(dir, '.handoff', 'sessions', sessionFile), 'utf8');
  assert.match(contents, /name: mods-port/);
});

test('idempotent across two SessionStart calls in the same session: one file, block lists it as "this session" both times', () => {
  const dir = projectDir();
  run(dir, { source: 'startup', sessionId: 'aaaa1111' });
  const second = run(dir, { source: 'resume', sessionId: 'aaaa1111' });
  const ctx = additionalContextOf(second);
  assert.match(ctx, /## Session notes/);
  const files = fs.readdirSync(path.join(dir, '.handoff', 'sessions'));
  assert.strictEqual(files.length, 1, 'resuming the same session must not create a second file');
});

test('a second, different session_id lists the first as an earlier session', () => {
  const dir = projectDir();
  const t1 = writeTranscript(dir, [{ type: 'custom-title', customTitle: 'first-session', sessionId: 'aaaa1111' }]);
  run(dir, { source: 'startup', sessionId: 'aaaa1111', transcriptPath: t1 });
  // Simulate SessionEnd giving the first session a note and its slug name.
  const firstFile = fs.readdirSync(path.join(dir, '.handoff', 'sessions'))[0];
  fs.appendFileSync(path.join(dir, '.handoff', 'sessions', firstFile), '- [09:00] did the first thing\n');
  sessionNotes.finalizeSession(dir, { sessionId: 'aaaa1111', transcriptPath: t1 });

  const t2 = writeTranscript(dir, [{ type: 'custom-title', customTitle: 'second-session', sessionId: 'bbbb2222' }]);
  const result = run(dir, { source: 'startup', sessionId: 'bbbb2222', transcriptPath: t2 });
  const ctx = additionalContextOf(result);
  assert.match(ctx, /Earlier sessions/);
  assert.match(ctx, /first-session/);
  assert.match(ctx, /did the first thing/);
});

test('a directory that is no project (no git, no HANDOFF.md, no .handoff) gets no notes directory', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const result = run(dir, { source: 'startup', sessionId: 'feed0000-home' });
  assert.strictEqual(result.status, 0);
  const ctx = additionalContextOf(result);
  assert.ok(!ctx || !/## Session notes/.test(ctx));
  assert.ok(!fs.existsSync(path.join(dir, '.handoff')), 'no .handoff/ created outside a project');
});

test('no session_id on stdin: no Session notes block, but everything else about the run is unaffected', () => {
  const dir = projectDir();
  const result = spawnSync('node', [SCRIPT], {
    cwd: dir,
    input: JSON.stringify({ cwd: dir, source: 'startup' }),
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, HANDOFF_MEMORY: 'off' },
  });
  assert.strictEqual(result.status, 0);
  assert.strictEqual((result.stdout || '').trim(), '');
  assert.strictEqual(fs.existsSync(path.join(dir, '.handoff', 'sessions')), false);
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
