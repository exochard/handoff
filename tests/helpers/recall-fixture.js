#!/usr/bin/env node
'use strict';

/**
 * A notes tree plus a project with per-session notes, for the recall tests
 * that must rank a session line against vault notes: 24 notes, six of them
 * about a "clock", and a project whose `.handoff/sessions/` holds a line that
 * only a query naming its rare words can find.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SESSION_FILE = '2026-09-27-syscall-hunt.md';
const SESSION_REL = `.handoff/sessions/${SESSION_FILE}`;
const SIGCONT_LINE = '- [16:24] ninth call is restart_syscall (SIGCONT resumes clock_nanosleep), owner approved; no further calls expected';

const NOTES = [
  // Six notes that speak of a clock, in title, description and body.
  ['clock-skew-ntp', 'Clock skew on the build host', 'chrony keeps the build host clock within a few milliseconds', 'Skew above one second fails the signature check.'],
  ['wall-clock-timeouts', 'Timeouts', 'test timeouts count wall clock time, never CPU time', 'A slow runner needs a longer budget, not a retry.'],
  ['monotonic-time', 'Monotonic time for intervals', 'measure intervals with a monotonic source', 'Use the monotonic clock for intervals; the wall clock can jump backwards.'],
  ['nightly-schedule', 'Nightly schedule', 'the nightly job runs before the office opens', 'The job fires by the system clock at 02:10 local time.'],
  ['status-bar-widget', 'Clock widget layout', 'the status bar shows the local time', 'The widget redraws once a minute.'],
  ['fake-timers', 'Fake timers in unit tests', 'fake timers replace the clock in unit tests', 'Restore the real timers in the teardown hook.'],
  // Notes about other things.
  ['deploy-path', 'Deploy path', 'the deploy script runs on the server host', 'Deploys go through the script; the workstation only builds.'],
  ['panes-not-windows', 'Panes, not windows', 'parallel lanes open as split panes of one window', 'Every lane stays visible at once.'],
  ['commit-style', 'Commit style', 'conventional subjects with a short body', 'Subjects stay under seventy characters.'],
  ['branch-naming', 'Branch naming', 'branches carry a type prefix and a short slug', 'Fix branches start with fix, features with feat.'],
  ['lint-config', 'Lint configuration', 'the linter runs with the shared ruleset', 'Warnings fail the pipeline after the grace period.'],
  ['release-checklist', 'Release checklist', 'bump the version before tagging a release', 'The changelog entry names what was wrong and what changed.'],
  ['secrets-policy', 'Secrets policy', 'credentials live in the vault, never in the repository', 'Rotate a leaked credential before anything else.'],
  ['database-migrations', 'Database migrations', 'migrations are reversible and reviewed by a second person', 'Backfills run outside the deploy window.'],
  ['cache-invalidation', 'Cache invalidation', 'the edge cache is purged by key after a publish', 'A full purge needs an owner sign-off.'],
  ['logging-format', 'Logging format', 'logs are single-line JSON with a request identifier', 'Never log a token or a session cookie.'],
  ['backup-schedule', 'Backup schedule', 'snapshots of the primary volume run every six hours', 'Restore drills happen quarterly.'],
  ['onboarding-steps', 'Onboarding steps', 'new contributors get a sandbox account on day one', 'Pair on the first small task.'],
  ['api-versioning', 'API versioning', 'breaking changes ship under a new path prefix', 'Old prefixes live for two release cycles.'],
  ['error-budget', 'Error budget', 'the monthly error budget gates risky launches', 'Spend it on features, not on rework.'],
  ['dependency-updates', 'Dependency updates', 'updates arrive weekly as one grouped change', 'A failing group is split and retried.'],
  ['code-review-rules', 'Code review rules', 'every change needs one approval from the owning team', 'Reviewers reply within one working day.'],
  ['incident-handoff', 'Incident handoff', 'the incident lead writes a status note every hour', 'The note names the next decision and its owner.'],
  // One moderately common word, "referee": in every field of the first note,
  // in the body only of the next two.
  ['referee-helper-idiom', 'Referee helper idiom', 'the referee helper is the idiom for arbitrating child processes', 'Start the referee first; the referee reports which child finished.'],
  ['match-scheduling', 'Match scheduling', 'fixtures are drawn once per season', 'A neutral referee is booked for every derby.'],
  ['test-harness', 'Test harness', 'the harness starts each scenario in a fresh process', 'The referee process collects the verdicts at the end.'],
  ['zephyr-rollout-checklist', 'Zephyr rollout checklist', 'steps to roll the zephyr board support package out to the fleet', 'Stage it on one bench unit first.'],
];

const SESSIONS = {
  [SESSION_FILE]: [
    '---',
    'name: syscall-hunt',
    'session_id: cccc3333-z',
    'date: 2026-09-27',
    '---',
    '',
    '# syscall-hunt',
    '',
    '- [15:02] traced the first three calls under strace, nothing unusual',
    '- [15:40] fourth call blocks on futex until the worker thread exits',
    SIGCONT_LINE,
    '- [16:51] wrote the trace summary into the review thread',
    '- [17:10] getpriority on the referee child returns nice value five',
    '',
  ],
  '2026-09-21-config-cleanup.md': [
    '---',
    'name: config-cleanup',
    'session_id: dddd4444-y',
    'date: 2026-09-21',
    '---',
    '',
    '# config-cleanup',
    '',
    '- [09:00] renamed the config loader module for clarity, no behavior change',
    '',
  ],
  // Its title names a word that none of its lines carries.
  '2026-09-28-zephyr-rollout.md': [
    '---',
    'name: zephyr-rollout',
    'session_id: eeee5555-x',
    'date: 2026-09-28',
    '---',
    '',
    '# zephyr-rollout',
    '',
    '- [10:05] bumped the linker flags after the compiler upgrade',
    '- [10:40] reran the integration suite twice, both green',
    '',
  ],
};

function writeLines(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n'));
}

function makeRecallFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-recall-fixture-'));
  const notesRoot = path.join(base, 'vault');
  const project = path.join(base, 'project');
  const cache = path.join(base, 'cache');
  fs.mkdirSync(cache, { recursive: true });
  let submodules = 0;
  for (const [slug, title, description, body] of NOTES) {
    writeLines(path.join(notesRoot, `${slug}.md`), ['---', `description: ${description}`, 'modified: 2026-09-10', '---', `# ${title}`, '', body, '']);
  }
  const sessionsDir = path.join(project, '.handoff', 'sessions');
  for (const [name, lines] of Object.entries(SESSIONS)) writeLines(path.join(sessionsDir, name), lines);
  return {
    base,
    notesRoot,
    project,
    cache,
    sessionsDir,
    sessionFile: path.join(sessionsDir, SESSION_FILE),
    sessionRel: SESSION_REL,
    sigcontLine: SIGCONT_LINE,
    noteCount: NOTES.length,
    // A git project whose `.handoff` is a submodule holding the fixture's
    // sessions, as `git clone --recurse-submodules` would leave it. Git lists
    // nothing inside a submodule; only its gitlink entry (and, unless removed
    // here, the `.git` file) shows that it is there.
    submoduleProject({ keepGitFile = false } = {}) {
      const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com',
        '-c', 'protocol.file.allow=always', ...args], { stdio: 'ignore' });
      const tag = ++submodules;
      const src = path.join(base, `submodule-src-${tag}`);
      fs.cpSync(sessionsDir, path.join(src, 'sessions'), { recursive: true });
      git(src, 'init', '-q');
      git(src, 'add', '-A');
      git(src, 'commit', '-q', '-m', 'sessions');
      const proj = path.join(base, `project-submodule-${tag}`);
      fs.mkdirSync(proj);
      git(proj, 'init', '-q');
      git(proj, 'submodule', 'add', '-q', src, '.handoff');
      if (!keepGitFile) fs.rmSync(path.join(proj, '.handoff', '.git'), { force: true });
      return proj;
    },
    // A project whose sessions directory is reached through a symlink to a
    // copy outside it: `kind` "sessions" links `.handoff/sessions`, "handoff"
    // links `.handoff` itself.
    linkedProject(kind) {
      const outside = path.join(base, `outside-${kind}`);
      fs.cpSync(sessionsDir, path.join(outside, 'sessions'), { recursive: true });
      const proj = path.join(base, `project-${kind}`);
      fs.mkdirSync(proj);
      if (kind === 'handoff') {
        fs.symlinkSync(outside, path.join(proj, '.handoff'));
      } else {
        fs.mkdirSync(path.join(proj, '.handoff'));
        fs.symlinkSync(path.join(outside, 'sessions'), path.join(proj, '.handoff', 'sessions'));
      }
      return proj;
    },
    // Every session note line: the count of index notes the sessions add.
    sessionLineCount: Object.values(SESSIONS).reduce((n, lines) => n + lines.filter((l) => l.startsWith('- ')).length, 0),
    cleanup() {
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

module.exports = { makeRecallFixture };
