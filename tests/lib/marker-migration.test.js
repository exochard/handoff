#!/usr/bin/env node
'use strict';

/**
 * The kairos -> handoff marker migration.
 *
 * The marker strings are written into every clone's .git/hooks/post-commit.
 * Renaming them naively is not a rename at all: extractBlock() stops
 * recognising hooks installed under the old name, ensurePostCommitHook()
 * classifies them 'skipped-foreign-hook' and returns early, and from then on
 * the plugin silently stops maintaining its own hook in every repo where it
 * was already installed. It would also never install the new one, because the
 * early return happens first.
 *
 * So the legacy marker has to stay readable forever, while only the new one is
 * ever written. These tests are the contract for that.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const {
  ensurePostCommitHook,
  MARKER_START,
  MARKER_END,
  LEGACY_MARKER_START,
  LEGACY_MARKER_END,
} = require('../../hooks/scripts/lib/hook-install.js');

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok - ${name}`); }
  catch (e) { failures += 1; console.error(`  FAIL - ${name}\n    ${e.message}`); }
}

function tempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-marker-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

const SCRIPT = '/tmp/fake-staleness.js';

function legacyHook(scriptPath) {
  return [
    '#!/bin/sh',
    LEGACY_MARKER_START,
    `if [ -f "${scriptPath}" ]; then`,
    `  node "${scriptPath}" 2>/dev/null || true`,
    'fi',
    LEGACY_MARKER_END,
    '',
  ].join('\n');
}

test('the new marker carries the current plugin name', () => {
  assert.ok(MARKER_START.includes('handoff:'), `${MARKER_START} names handoff`);
  assert.ok(MARKER_END.includes('handoff:'), `${MARKER_END} names handoff`);
  assert.ok(!MARKER_START.includes('kairos'), 'the new marker has no kairos left in it');
});

test('the legacy marker is still exported and still says kairos', () => {
  assert.ok(LEGACY_MARKER_START.includes('kairos:'), 'legacy marker preserved verbatim');
  assert.ok(LEGACY_MARKER_END.includes('kairos:'));
});

test('a fresh install writes only the new marker', () => {
  const repo = tempRepo();
  const result = ensurePostCommitHook(repo, SCRIPT);
  assert.strictEqual(result.status, 'installed');
  const content = fs.readFileSync(path.join(repo, '.git/hooks/post-commit'), 'utf8');
  assert.ok(content.includes(MARKER_START));
  assert.ok(!content.includes('kairos'), 'no legacy marker is ever written');
});

test('a hook installed under the legacy marker is adopted, not orphaned', () => {
  const repo = tempRepo();
  const hookPath = path.join(repo, '.git/hooks/post-commit');
  fs.writeFileSync(hookPath, legacyHook('/tmp/old-path.js'), 'utf8');
  fs.chmodSync(hookPath, 0o755);

  const result = ensurePostCommitHook(repo, SCRIPT);
  assert.notStrictEqual(result.status, 'skipped-foreign-hook',
    'a legacy block is ours; treating it as foreign is the orphaning bug');
  assert.strictEqual(result.status, 'migrated');

  const content = fs.readFileSync(hookPath, 'utf8');
  assert.ok(content.includes(MARKER_START), 'rewritten under the new marker');
  assert.ok(!content.includes('kairos'), 'the legacy marker is gone after migration');
  assert.ok(content.includes(SCRIPT), 'and it points at the current script path');
});

test('migration preserves surrounding lines byte for byte', () => {
  const repo = tempRepo();
  const hookPath = path.join(repo, '.git/hooks/post-commit');
  const before = '#!/bin/sh\necho "somebody else was here first"\n';
  const after = '\necho "and here too"\n';
  fs.writeFileSync(hookPath, before + legacyHook('/tmp/old.js').replace('#!/bin/sh\n', '') + after, 'utf8');

  ensurePostCommitHook(repo, SCRIPT);
  const content = fs.readFileSync(hookPath, 'utf8');
  assert.ok(content.includes('somebody else was here first'), 'preceding lines untouched');
  assert.ok(content.includes('and here too'), 'trailing lines untouched');
});

test('migrating twice is a no-op the second time', () => {
  const repo = tempRepo();
  const hookPath = path.join(repo, '.git/hooks/post-commit');
  fs.writeFileSync(hookPath, legacyHook('/tmp/old.js'), 'utf8');

  assert.strictEqual(ensurePostCommitHook(repo, SCRIPT).status, 'migrated');
  assert.strictEqual(ensurePostCommitHook(repo, SCRIPT).status, 'unchanged');
});

test('a genuinely foreign hook is still never touched', () => {
  const repo = tempRepo();
  const hookPath = path.join(repo, '.git/hooks/post-commit');
  const foreign = '#!/bin/sh\n# husky\nnpx husky run post-commit\n';
  fs.writeFileSync(hookPath, foreign, 'utf8');

  assert.strictEqual(ensurePostCommitHook(repo, SCRIPT).status, 'skipped-foreign-hook');
  assert.strictEqual(fs.readFileSync(hookPath, 'utf8'), foreign, 'byte for byte');
});

test('a hook holding both markers is left with only the new one', () => {
  const repo = tempRepo();
  const hookPath = path.join(repo, '.git/hooks/post-commit');
  fs.writeFileSync(hookPath, `${legacyHook('/tmp/old.js')}\n${MARKER_START}\nfi\n${MARKER_END}\n`, 'utf8');

  ensurePostCommitHook(repo, SCRIPT);
  const content = fs.readFileSync(hookPath, 'utf8');
  assert.ok(!content.includes('kairos'), 'legacy block removed');
  assert.strictEqual(
    content.split(MARKER_START).length - 1, 1,
    'exactly one current block remains; a duplicate would run the hook twice per commit'
  );
});

process.exit(failures === 0 ? 0 : 1);
