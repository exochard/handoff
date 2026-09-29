#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const paths = require(path.join(__dirname, '..', '..', 'hooks', 'scripts', 'lib', 'paths.js'));
const {
  createTempGitRepo,
  createTempNonGitDir,
  cleanup,
} = require(path.join(__dirname, '..', 'helpers', 'tmp-repo.js'));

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

test('resolveProjectRoot returns the git top-level for a git repo', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  const resolvedDir = fs.realpathSync(dir);
  const root = paths.resolveProjectRoot(dir);
  assert.strictEqual(fs.realpathSync(root), resolvedDir);
});

test('resolveProjectRoot works from a subdirectory of a git repo', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  const sub = path.join(dir, 'nested', 'deeper');
  fs.mkdirSync(sub, { recursive: true });
  const root = paths.resolveProjectRoot(sub);
  assert.strictEqual(fs.realpathSync(root), fs.realpathSync(dir));
});

test('resolveProjectRoot walks up to a parent dir containing HANDOFF.md when not a git repo', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'HANDOFF.md'), '# handoff\n');
  const sub = path.join(dir, 'a', 'b');
  fs.mkdirSync(sub, { recursive: true });
  const root = paths.resolveProjectRoot(sub);
  assert.strictEqual(fs.realpathSync(root), fs.realpathSync(dir));
});

test('resolveProjectRoot walks up to a parent dir containing .handoff/ when not a git repo', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  fs.mkdirSync(path.join(dir, '.handoff'), { recursive: true });
  const sub = path.join(dir, 'x', 'y');
  fs.mkdirSync(sub, { recursive: true });
  const root = paths.resolveProjectRoot(sub);
  assert.strictEqual(fs.realpathSync(root), fs.realpathSync(dir));
});

test('resolveProjectRoot falls back to cwd when nothing is found within the hop limit', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  const root = paths.resolveProjectRoot(dir);
  assert.strictEqual(fs.realpathSync(root), fs.realpathSync(dir));
});

test('resolveProjectRoot returns null when cwd does not exist on disk', () => {
  const parent = createTempNonGitDir();
  cleanupDirs.push(parent);
  const missing = path.join(parent, 'renamed-away');
  const root = paths.resolveProjectRoot(missing);
  assert.strictEqual(root, null);
});

test('a parent dir\'s .handoff/ never hijacks a git repo: the git toplevel wins', () => {
  const outer = createTempNonGitDir();
  cleanupDirs.push(outer);
  fs.mkdirSync(path.join(outer, '.handoff'));
  const repo = path.join(outer, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  require('child_process').execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'ignore' });
  const sub = path.join(repo, 'sub', 'deeper');
  fs.mkdirSync(sub, { recursive: true });

  const root = paths.resolveProjectRoot(sub);
  assert.strictEqual(fs.realpathSync(root), fs.realpathSync(repo));
});

test('walkUpForHandoff stops at a git boundary (no .git marker crossing), even without git', () => {
  // Exercise the walker directly against a plain directory named .git —
  // no git binary involved — pinning the fallback-path behavior for when
  // git is missing, slow, or erroring.
  const outer = createTempNonGitDir();
  cleanupDirs.push(outer);
  fs.mkdirSync(path.join(outer, '.handoff'));
  const repo = path.join(outer, 'repo');
  const sub = path.join(repo, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(path.join(repo, '.git')); // marker only

  const walked = paths.walkUpForHandoff(sub);
  assert.strictEqual(fs.realpathSync(walked), fs.realpathSync(repo),
    'must stop at the repo boundary, not escape to the outer .handoff/');
});

test('walkUpForHandoff still finds HANDOFF.md / .handoff above a non-git cwd', () => {
  const dir = createTempNonGitDir();
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'HANDOFF.md'), '# handoff\n');
  const sub = path.join(dir, 'a', 'b');
  fs.mkdirSync(sub, { recursive: true });
  assert.strictEqual(fs.realpathSync(paths.walkUpForHandoff(sub)), fs.realpathSync(dir));
});

test('handoffPath / checkpointDir / checkpointPath build the expected paths', () => {
  const root = '/abs/project/root';
  assert.strictEqual(paths.handoffPath(root), path.join(root, 'HANDOFF.md'));
  assert.strictEqual(paths.checkpointDir(root), path.join(root, '.handoff'));
  assert.strictEqual(paths.checkpointPath(root), path.join(root, '.handoff', 'checkpoint.json'));
});

test('gitTracks: a tracked file, a tracked symlink, an untracked path and a non-repository', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  const git = (...args) => require('child_process').execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, '.handoff', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.handoff', 'sessions', 'a.md'), '- [10:00] a note line\n');
  assert.strictEqual(paths.gitTracks(dir, '.handoff/sessions'), false, 'present but untracked');
  assert.strictEqual(paths.gitTracks(dir, 'missing'), false, 'no such path');
  git('add', '.handoff/sessions/a.md');
  assert.strictEqual(paths.gitTracks(dir, '.handoff/sessions'), true, 'a tracked file under the directory');
  assert.strictEqual(paths.gitTracks(dir, '.handoff/sessions/a.md'), true, 'the tracked file itself');
  fs.symlinkSync('/tmp', path.join(dir, 'link'));
  assert.strictEqual(paths.gitTracks(dir, 'link'), false, 'an untracked symlink');
  git('add', 'link');
  assert.strictEqual(paths.gitTracks(dir, 'link'), true, 'a tracked symlink');
  const plain = createTempNonGitDir();
  cleanupDirs.push(plain);
  fs.writeFileSync(path.join(plain, 'a.md'), 'x\n');
  assert.strictEqual(paths.gitTracks(plain, 'a.md'), false, 'not a repository');
  assert.strictEqual(paths.gitTracks(path.join(plain, 'gone'), 'a.md'), false, 'not a directory');
});

test('gitTracks: more tracked paths than the output bound counts as tracked', () => {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'many'));
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(dir, 'many', `a-tracked-file-with-a-long-name-${i}.md`), 'x\n');
  require('child_process').execFileSync('git', ['-C', dir, 'add', 'many'], { stdio: 'ignore' });
  assert.strictEqual(paths.gitTracks(dir, 'many'), true);
});

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

function trackedRepo(file, content = '- [10:00] a note line\n') {
  const dir = createTempGitRepo();
  cleanupDirs.push(dir);
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), content);
  require('child_process').execFileSync('git', ['-C', dir, 'add', file], { stdio: 'ignore' });
  return dir;
}

test('gitTracks: a caller\'s GIT_DIR pointing at another repository does not hide a tracked path', () => {
  const dir = trackedRepo('.handoff/sessions/a.md');
  const elsewhere = createTempGitRepo();
  cleanupDirs.push(elsewhere);
  withEnv({ GIT_DIR: path.join(elsewhere, '.git'), GIT_WORK_TREE: elsewhere, GIT_INDEX_FILE: path.join(elsewhere, '.git', 'index') }, () => {
    assert.strictEqual(paths.gitTracks(dir, '.handoff/sessions'), true);
  });
});

test('gitTracks: git missing from PATH counts as tracked inside a repository, false outside one', () => {
  const dir = trackedRepo('.handoff/sessions/a.md');
  const plain = createTempNonGitDir();
  cleanupDirs.push(plain);
  const emptyBin = createTempNonGitDir();
  cleanupDirs.push(emptyBin);
  withEnv({ PATH: emptyBin }, () => {
    assert.strictEqual(paths.gitTracks(dir, '.handoff/sessions'), true, 'cannot tell, in a repository');
    assert.strictEqual(paths.gitTracks(path.join(dir, '.handoff'), '.handoff/sessions'), true, 'a .git entry in an ancestor counts');
    assert.strictEqual(paths.gitTracks(plain, '.handoff/sessions'), false, 'in no repository');
  });
});

test('gitTracks: a repository git refuses as owned by someone else counts as tracked', () => {
  const dir = trackedRepo('.handoff/sessions/a.md');
  assert.strictEqual(paths.gitTracks(dir, '.handoff/sessions'), true, 'control');
  withEnv({ GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' }, () => {
    const refused = spawnGit(dir);
    assert.ok(refused.status !== 0, 'the environment makes git refuse the repository');
    assert.strictEqual(paths.gitTracks(dir, '.handoff/sessions'), true);
  });
});

function spawnGit(dir) {
  return require('child_process').spawnSync('git', ['-C', dir, 'ls-files'], { encoding: 'utf8' });
}

test('gitTracks: a tracked .handoff/Sessions/ counts as .handoff/sessions', () => {
  const dir = trackedRepo('.handoff/Sessions/evil.md');
  assert.strictEqual(paths.gitTracks(dir, '.handoff/sessions'), true);
  assert.strictEqual(paths.gitTracks(dir, '.handoff/elsewhere'), false, 'a different name is still untracked');
});

function submoduleAt(dirInRepo, sub, { keepGitFile }) {
  const { execFileSync } = require('child_process');
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'protocol.file.allow=always', ...args], { stdio: 'ignore' });
  const src = createTempGitRepo();
  cleanupDirs.push(src);
  fs.mkdirSync(path.join(src, sub), { recursive: true });
  fs.writeFileSync(path.join(src, sub, 'a.md'), '- [10:00] a note line\n');
  git(src, 'add', '-A');
  git(src, 'commit', '-q', '-m', 'notes');
  const repo = createTempGitRepo();
  cleanupDirs.push(repo);
  git(repo, 'submodule', 'add', '-q', src, dirInRepo);
  if (!keepGitFile) fs.rmSync(path.join(repo, dirInRepo, '.git'), { force: true });
  return repo;
}

test('gitTracks: a submodule at .handoff, or at .handoff/sessions, counts as tracked', () => {
  const { execFileSync } = require('child_process');
  for (const keepGitFile of [true, false]) {
    const repo = submoduleAt('.handoff', 'sessions', { keepGitFile });
    assert.ok(fs.existsSync(path.join(repo, '.handoff', 'sessions', 'a.md')), 'the files are there');
    const listed = execFileSync('git', ['-C', repo, 'ls-files', '--', '.handoff/sessions'], { encoding: 'utf8' });
    assert.strictEqual(listed, '', 'git itself lists nothing inside the submodule');
    assert.strictEqual(paths.gitTracks(repo, '.handoff/sessions'), true, `.handoff is a submodule (.git file kept: ${keepGitFile})`);
  }
  const inner = submoduleAt('.handoff/sessions', '.', { keepGitFile: false });
  assert.strictEqual(paths.gitTracks(inner, '.handoff/sessions'), true, '.handoff/sessions is a submodule');
});

test('gitTracks: a submodule beside the session notes (.handoff/vendor) does not hide them', () => {
  for (const keepGitFile of [true, false]) {
    const repo = submoduleAt('.handoff/vendor', 'lib', { keepGitFile });
    fs.mkdirSync(path.join(repo, '.handoff', 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.handoff', 'sessions', 'a.md'), '- [10:00] a note line\n');
    assert.strictEqual(paths.gitTracks(repo, '.handoff/sessions'), false, `untracked session notes beside a submodule (.git file kept: ${keepGitFile})`);
  }
});

test('gitTracks: sixty tracked files under .handoff/checkpoints do not read as tracked session notes', () => {
  const repo = createTempGitRepo();
  cleanupDirs.push(repo);
  fs.mkdirSync(path.join(repo, '.handoff', 'checkpoints'), { recursive: true });
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(repo, '.handoff', 'checkpoints', `checkpoint-${String(i).padStart(2, '0')}-${'x'.repeat(50)}.json`), '{}\n');
  require('child_process').execFileSync('git', ['-C', repo, 'add', '.handoff/checkpoints'], { stdio: 'ignore' });
  fs.mkdirSync(path.join(repo, '.handoff', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.handoff', 'sessions', 'a.md'), '- [10:00] a note line\n');
  assert.strictEqual(paths.gitTracks(repo, '.handoff/sessions'), false);
});

test('gitTracks: a nested repository at .handoff or .handoff/sessions counts as tracked, other tracked files under .handoff do not', () => {
  const { execFileSync } = require('child_process');
  const nestedAt = (rel) => {
    const repo = createTempGitRepo();
    cleanupDirs.push(repo);
    fs.mkdirSync(path.join(repo, rel), { recursive: true });
    fs.writeFileSync(path.join(repo, rel, 'a.md'), '- [10:00] a note line\n');
    execFileSync('git', ['-C', path.join(repo, rel), 'init', '-q'], { stdio: 'ignore' });
    return repo;
  };
  assert.strictEqual(paths.gitTracks(nestedAt('.handoff'), '.handoff/sessions'), true);
  assert.strictEqual(paths.gitTracks(nestedAt('.handoff/sessions'), '.handoff/sessions'), true);
  const cfg = trackedRepo('.handoff/config.json', '{"notesDir": "docs"}\n');
  fs.mkdirSync(path.join(cfg, '.handoff', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(cfg, '.handoff', 'sessions', 'a.md'), '- [10:00] a note line\n');
  assert.strictEqual(paths.gitTracks(cfg, '.handoff/sessions'), false, 'a tracked config beside untracked session notes');
});

test('gitTracks: git\'s pathspec switches in the caller\'s environment change nothing', () => {
  const tracked = trackedRepo('.handoff/sessions/a.md');
  const untracked = createTempGitRepo();
  cleanupDirs.push(untracked);
  fs.mkdirSync(path.join(untracked, '.handoff', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(untracked, '.handoff', 'sessions', 'a.md'), '- [10:00] a note line\n');
  for (const name of ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS']) {
    withEnv({ [name]: '1' }, () => {
      assert.strictEqual(paths.gitTracks(tracked, '.handoff/sessions'), true, `${name}: tracked`);
      assert.strictEqual(paths.gitTracks(untracked, '.handoff/sessions'), false, `${name}: untracked`);
    });
  }
});

for (const dir of cleanupDirs) {
  cleanup(dir);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
