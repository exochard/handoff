#!/usr/bin/env node
'use strict';

/**
 * Playbooks — the compounding engine. A playbook is a procedure that
 * graduated from observed pattern to named, verifiable recipe:
 *
 *   candidate  created by mechanical promotion from a 'worked' pattern
 *   verified   a re-application succeeded (or its verify command passed)
 *   demoted    failed too often (fail_count > success_count / 2) — recall
 *              still finds it but sinks it and labels it
 *
 * Promotion rule (mechanical, no judgment): a 'worked' pattern whose
 * success_count reaches PROMOTION_MIN_SUCCESSES and which carries a
 * verify_command becomes a candidate playbook. Re-promotion is a no-op —
 * one playbook per pattern, ever.
 *
 * recordApplication() is the feedback loop: it records an application
 * outcome and, when a verify_command exists, checks that outcome
 * mechanically (spawnSync, bounded timeout, caller's cwd). The verify
 * result OVERRIDES a claimed success — if the environment says the check
 * fails, the application failed no matter what the caller believed. This
 * file is the ONLY place in memory/ that spawns a subprocess, and the
 * command it runs is the user's own locally-configured verify command —
 * never a network call (pinned by tests/memory/no-network.test.js).
 * Sandbox note: the command runs with the host user's privileges in the
 * given cwd; playbooks are local-only tooling, do not point verify
 * commands at untrusted code.
 */

const { spawnSync } = require('child_process');

const PROMOTION_MIN_SUCCESSES = 3;
const DEFAULT_VERIFY_TIMEOUT_MS = 10000;
const VERIFY_STDOUT_CAP = 400;

/**
 * Promote a pattern to a candidate playbook when the threshold is met.
 * Returns the created playbook, or null when promotion does not apply.
 * Idempotent: an existing playbook for the pattern is returned as-is.
 */
function maybePromote(store, pattern, now) {
  if (!pattern || pattern.kind !== 'worked') return null;
  if (pattern.success_count < PROMOTION_MIN_SUCCESSES) return null;
  if (typeof pattern.verify_command !== 'string' || pattern.verify_command.trim() === '') return null;

  const existing = store.getPlaybookByPattern(pattern.id);
  if (existing) return existing;

  return store.insertPlaybook({
    name: pattern.content.split('\n')[0].slice(0, 120),
    project: pattern.project,
    preconditions: '',
    steps: pattern.content,
    verify_command: pattern.verify_command,
    success_count: 0,
    fail_count: 0,
    last_applied_at: null,
    status: 'candidate',
    created_from_pattern_id: pattern.id,
    created_at: now,
  });
}

function runVerify(command, { cwd, timeoutMs } = {}) {
  const started = Date.now();
  let result;
  try {
    result = spawnSync(command, {
      shell: true,
      cwd: cwd || process.cwd(),
      timeout: timeoutMs || DEFAULT_VERIFY_TIMEOUT_MS,
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
    });
  } catch (err) {
    return { ran: true, passed: false, error: String(err && err.message ? err.message : err), durationMs: Date.now() - started };
  }
  const timedOut = result.error && result.error.code === 'ETIMEDOUT';
  return {
    ran: true,
    passed: !timedOut && result.status === 0,
    exitCode: result.status,
    timedOut: timedOut === true,
    stdout: String(result.stdout || '').slice(0, VERIFY_STDOUT_CAP),
    stderr: String(result.stderr || '').slice(0, VERIFY_STDOUT_CAP),
    durationMs: Date.now() - started,
  };
}

/**
 * Record a playbook application. When the playbook has a verify_command
 * it runs mechanically and its result decides the outcome (overriding a
 * claimed success); otherwise the caller's `success` is recorded.
 * Returns { playbook, verify } — verify is null when no command ran.
 */
function recordApplication(store, id, { success = true, cwd = null, now, timeoutMs } = {}) {
  const playbook = store.getPlaybook(id);
  if (!playbook) return null;

  let verify = null;
  let effectiveSuccess = success === true;
  if (typeof playbook.verify_command === 'string' && playbook.verify_command.trim() !== '') {
    verify = runVerify(playbook.verify_command, { cwd, timeoutMs });
    effectiveSuccess = verify.passed;
  }

  let successCount = playbook.success_count;
  let failCount = playbook.fail_count;
  let status = playbook.status;
  if (effectiveSuccess) {
    successCount += 1;
    if (status === 'candidate') status = 'verified';
  } else {
    failCount += 1;
    // Demotion: more failures than half the successes — the procedure is
    // wrong more often than the tally can excuse.
    if (failCount > successCount / 2) status = 'demoted';
  }

  return {
    playbook: store.updatePlaybook(id, {
      success_count: successCount,
      fail_count: failCount,
      last_applied_at: now,
      status,
    }),
    verify,
  };
}

module.exports = {
  maybePromote,
  recordApplication,
  runVerify,
  PROMOTION_MIN_SUCCESSES,
  DEFAULT_VERIFY_TIMEOUT_MS,
};
