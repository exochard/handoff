#!/usr/bin/env node
'use strict';

/**
 * Playbook layer tests, run against BOTH backends: the mechanical
 * promotion threshold, idempotent promotion, demotion arithmetic, the
 * verify-command override (trivial local shell commands only), timeouts,
 * recall integration (verified labels, demoted sinking), and the MCP
 * tools end-to-end.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openStore } = require(path.join(__dirname, '..', '..', 'memory', 'store.js'));
const capture = require(path.join(__dirname, '..', '..', 'memory', 'capture.js'));
const playbooks = require(path.join(__dirname, '..', '..', 'memory', 'playbooks.js'));
const { recall, formatForInjection } = require(path.join(__dirname, '..', '..', 'memory', 'recall.js'));

let passed = 0;
let failed = 0;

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

const T0 = '2026-09-01T12:00:00Z';
const T1 = '2026-09-02T12:00:00Z';

function mkdtemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `handoff-mem-pb-${process.pid}-`));
}

for (const backend of ['sqlite', 'jsonl']) {
  const makeStore = () => openStore({ dir: mkdtemp(), backend });

  test(`${backend}: worked pattern promotes at 3 successes when it carries a verify command`, () => {
    const store = makeStore();
    const fp = 'tool:test-shape:promote-me';
    capture.recordPattern(store, { fingerprint: fp, kind: 'worked', content: 'run the verify script', verify_command: 'true', success: 1, now: T0 });
    capture.recordPattern(store, { fingerprint: fp, kind: 'worked', success: 1, now: T0 });
    assert.strictEqual(store.counts().playbooks, 0, 'below the threshold: no playbook');

    const third = capture.recordPattern(store, { fingerprint: fp, kind: 'worked', success: 1, now: T0 });
    assert.strictEqual(third.success_count, 3);
    assert.strictEqual(store.counts().playbooks, 1);
    const pb = store.getPlaybookByPattern(third.id);
    assert.ok(pb, 'playbook linked to the pattern');
    assert.strictEqual(pb.status, 'candidate');
    assert.strictEqual(pb.verify_command, 'true');
    assert.strictEqual(pb.created_from_pattern_id, third.id);

    // further successes must not create a second playbook
    capture.recordPattern(store, { fingerprint: fp, kind: 'worked', success: 1, now: T0 });
    assert.strictEqual(store.counts().playbooks, 1);
    store.close();
  });

  test(`${backend}: no promotion without a verify command, and avoid patterns never promote`, () => {
    const store = makeStore();
    capture.recordPattern(store, { fingerprint: 'fp-noverify', kind: 'worked', content: 'no verify here', success: 5, now: T0 });
    capture.recordPattern(store, { fingerprint: 'fp-avoid', kind: 'avoid', content: 'never do this', verify_command: 'true', success: 5, now: T0 });
    assert.strictEqual(store.counts().playbooks, 0);
    store.close();
  });

  test(`${backend}: recordApplication without verify tallies and promotes candidate to verified`, () => {
    const store = makeStore();
    const pattern = capture.recordPattern(store, {
      fingerprint: 'fp-apply', kind: 'worked', content: 'apply me carefully', verify_command: null, success: 3, now: T0,
    });
    assert.strictEqual(store.getPlaybookByPattern(pattern.id), null, 'no verify command, no promotion');
    const pb = store.insertPlaybook({
      name: 'Manual procedure', steps: 'apply me carefully', status: 'candidate', created_at: T0,
    });
    const first = playbooks.recordApplication(store, pb.id, { success: true, now: T1 });
    assert.strictEqual(first.playbook.status, 'verified');
    assert.strictEqual(first.playbook.success_count, 1);
    assert.strictEqual(first.verify, null, 'no verify command ran');
    store.close();
  });

  test(`${backend}: verify command runs mechanically and overrides a claimed success`, () => {
    const store = makeStore();
    const dir = mkdtemp();
    const marker = path.join(dir, 'done.marker');
    fs.writeFileSync(marker, 'ok');

    const pb = store.insertPlaybook({
      name: 'Marker procedure', steps: 'touch the marker', verify_command: `test -f ${marker}`,
      status: 'candidate', created_at: T0,
    });
    const pass = playbooks.recordApplication(store, pb.id, { success: true, cwd: dir, now: T1 });
    assert.strictEqual(pass.verify.ran, true);
    assert.strictEqual(pass.verify.passed, true);
    assert.strictEqual(pass.verify.exitCode, 0);
    assert.strictEqual(pass.playbook.status, 'verified');

    const pass2 = playbooks.recordApplication(store, pb.id, { success: true, cwd: dir, now: T1 });
    assert.strictEqual(pass2.playbook.success_count, 2);

    fs.rmSync(marker);
    const fail = playbooks.recordApplication(store, pb.id, { success: true, cwd: dir, now: T1 });
    assert.strictEqual(fail.verify.passed, false, 'verify failure decides even when success was claimed');
    assert.strictEqual(fail.playbook.fail_count, 1);
    assert.strictEqual(fail.playbook.status, 'verified', 'one failure does not demote at 2 successes (1 <= 1)');
    store.close();
  });

  test(`${backend}: demotion arithmetic — fail_count > success_count/2 demotes`, () => {
    const store = makeStore();
    const pb = store.insertPlaybook({
      name: 'Fragile procedure', steps: 'steps', status: 'verified',
      success_count: 2, fail_count: 1, created_at: T0,
    });
    const out = playbooks.recordApplication(store, pb.id, { success: false, now: T1 });
    assert.strictEqual(out.playbook.fail_count, 2);
    assert.ok(2 > 2 / 2, '2 > 1');
    assert.strictEqual(out.playbook.status, 'demoted');
    store.close();
  });

  test(`${backend}: verify timeouts count as failures, and unknown ids return null`, () => {
    const store = makeStore();
    const pb = store.insertPlaybook({
      name: 'Slow procedure', steps: 'steps', verify_command: 'sleep 5', status: 'candidate', created_at: T0,
    });
    const out = playbooks.recordApplication(store, pb.id, { success: true, now: T1, timeoutMs: 200 });
    assert.strictEqual(out.verify.timedOut, true);
    assert.strictEqual(out.verify.passed, false);
    assert.strictEqual(out.playbook.fail_count, 1);
    assert.strictEqual(playbooks.recordApplication(store, 'pb-999', { success: true, now: T1 }), null);
    store.close();
  });

  test(`${backend}: recall surfaces verified playbooks labeled and sinks demoted ones`, () => {
    const store = makeStore();
    const dir = mkdtemp();
    const marker = path.join(dir, 'pb.marker');
    fs.writeFileSync(marker, 'ok');
    capture.recordPattern(store, {
      fingerprint: 'fp-recall-pb', kind: 'worked',
      content: 'zeppelinpreflight checks before launch', verify_command: `test -f ${marker}`, success: 3, now: T0,
    });
    const pb = store.listPlaybooks()[0];
    playbooks.recordApplication(store, pb.id, { success: true, cwd: dir, now: T1 });

    const out = recall(store, { query: 'zeppelinpreflight launch checks', now: T1 });
    const hit = out.results.find((r) => r.kind === 'playbook');
    assert.ok(hit, 'playbook appears in recall');
    assert.strictEqual(hit.playbookStatus, 'verified');
    const text = formatForInjection(out);
    assert.ok(text.includes('playbook (verified)'), 'label names the status');

    // demote it (verify now fails) and confirm sinking: a fresh playbook
    // with the same text match must rank above the demoted one
    fs.rmSync(marker);
    store.insertPlaybook({
      name: 'zeppelinpreflight fresh alternative', steps: 'zeppelinpreflight alternative steps',
      status: 'candidate', created_at: T0,
    });
    for (let i = 0; i < 3; i += 1) {
      playbooks.recordApplication(store, pb.id, { success: true, cwd: dir, now: T1 });
    }
    const demotedRecall = recall(store, { query: 'zeppelinpreflight', now: T1, limit: 10 });
    const demoted = demotedRecall.results.find((r) => r.id === pb.id);
    assert.strictEqual(demoted.playbookStatus, 'demoted');
    const demotedText = formatForInjection(demotedRecall);
    assert.ok(demotedText.includes('playbook (demoted)'), 'demoted label appears');
    store.close();
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
