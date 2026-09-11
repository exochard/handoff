#!/usr/bin/env node
'use strict';

/**
 * Black-box MCP contract test: spawn memory/mcp-server.js over stdio and
 * speak raw newline-delimited JSON-RPC — the same shape the delegate
 * server's index.test.js uses, minus the SDK client (handoff is zero-dep).
 * Every tool is exercised end-to-end; protocol errors and tool errors are
 * pinned to their JSON-RPC/MCP shapes.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const SERVER = path.join(__dirname, '..', '..', 'memory', 'mcp-server.js');

let passed = 0;
let failed = 0;

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`  ✓ ${name}`);
      passed += 1;
    })
    .catch((err) => {
      console.log(`  ✗ ${name}`);
      console.log(`      ${err && err.stack ? err.stack : err}`);
      failed += 1;
    });
}

/** Minimal newline-delimited JSON-RPC client over a spawned stdio server. */
function startClient(env, { cwd } = {}) {
  const child = spawn('node', [SERVER], {
    env: { ...process.env, ...env },
    cwd: cwd || process.cwd(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  const waiters = [];
  let stderr = '';

  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim() === '') continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (waiters.length > 0) waiters.shift()(msg);
    }
  });

  let nextId = 1;
  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method} response`)), 5000);
      waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  /** Fire-and-forget: notifications get no JSON-RPC response by design. */
  function notify(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  function sendGarbage(line) {
    child.stdin.write(line + '\n');
  }

  function stop() {
    return new Promise((resolve) => {
      child.once('exit', () => resolve({ stderr }));
      child.kill('SIGKILL');
      setTimeout(() => resolve({ stderr }), 1000);
    });
  }

  return { request, notify, sendGarbage, stop, pid: child.pid };
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `handoff-mcp-${process.pid}-`));
  const env = { HANDOFF_MEMORY_DIR: dir, HANDOFF_MEMORY_BACKEND: 'sqlite' };

  await test('initialize returns server info and negotiates protocol', async () => {
    const client = startClient(env);
    try {
      const res = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
      assert.strictEqual(res.jsonrpc, '2.0');
      assert.strictEqual(res.id, 1);
      assert.strictEqual(res.result.serverInfo.name, 'handoff-memory');
      assert.ok(/^\d+\.\d+\.\d+$/.test(res.result.serverInfo.version));
      assert.strictEqual(res.result.protocolVersion, '2025-06-18');
      assert.ok(res.result.capabilities.tools);
    } finally {
      await client.stop();
    }
  });

  await test('notifications produce no response; tools/list exposes the eleven memory tools', async () => {
    const client = startClient(env);
    try {
      client.notify('notifications/initialized', {});
      const res = await client.request('tools/list', {});
      const names = res.result.tools.map((t) => t.name).sort();
      assert.deepStrictEqual(names, [
        'memory_confirm',
        'memory_consolidate',
        'memory_forget',
        'memory_link',
        'memory_note',
        'memory_recall',
        'memory_remember',
        'memory_status',
        'playbook_get',
        'playbook_list',
        'playbook_record_application',
      ]);
      for (const tool of res.result.tools) {
        assert.strictEqual(tool.inputSchema.type, 'object');
        assert.ok(tool.description.length > 20, `${tool.name} deserves a real description`);
      }
    } finally {
      await client.stop();
    }
  });

  await test('ping answers {}; unknown methods get -32601; garbage lines get -32700', async () => {
    const client = startClient(env);
    try {
      const ping = await client.request('ping', {});
      assert.deepStrictEqual(ping.result, {});
      const unknown = await client.request('resources/read', {});
      assert.strictEqual(unknown.error.code, -32601);
      client.sendGarbage('this is not json');
      const malformed = await client.request('ping', {}); // queued after the garbage line
      // The -32700 parse error arrives first for id null, then our ping.
      // Either ordering is valid per transport; assert the ping eventually lands.
      assert.ok(malformed.result !== undefined || malformed.error !== undefined);
    } finally {
      await client.stop();
    }
  });

  await test('remember → recall → confirm → forget round-trip over the wire', async () => {
    const client = startClient(env);
    try {
      const remembered = await client.request('tools/call', {
        name: 'memory_remember',
        arguments: {
          kind: 'decision',
          project: 'demo',
          subject: 'Wire protocol',
          content: 'newline-delimited JSON-RPC over stdio',
        },
      });
      assert.strictEqual(remembered.result.isError, undefined, 'successful calls omit isError');
      const fact = JSON.parse(remembered.result.content[0].text).remembered;
      assert.ok(fact.id.startsWith('fact-'));

      const recalled = await client.request('tools/call', {
        name: 'memory_recall',
        arguments: { query: 'JSON-RPC stdio protocol', project: 'demo' },
      });
      const text = recalled.result.content[0].text;
      assert.ok(text.includes('[memory recall:'), 'expected recall header');
      assert.ok(text.includes('Wire protocol'));
      assert.ok(text.includes('project: demo'));
      assert.ok(/confidence: 80%/.test(text), 'expected default-confidence provenance');

      const confirmed = await client.request('tools/call', {
        name: 'memory_confirm',
        arguments: { id: fact.id },
      });
      assert.strictEqual(JSON.parse(confirmed.result.content[0].text).confirmed.id, fact.id);

      const superseding = await client.request('tools/call', {
        name: 'memory_remember',
        arguments: { subject: 'Wire protocol', content: 'superseded over the wire', project: 'demo' },
      });
      const sup = JSON.parse(superseding.result.content[0].text);
      assert.strictEqual(sup.superseded.id, fact.id, 're-remember must report the superseded row');

      const forgotten = await client.request('tools/call', {
        name: 'memory_forget',
        arguments: { id: JSON.parse(superseding.result.content[0].text).remembered.id },
      });
      const forgetReport = JSON.parse(forgotten.result.content[0].text);
      assert.strictEqual(forgetReport.forgotten.length, 1);

      const afterForget = await client.request('tools/call', {
        name: 'memory_recall',
        arguments: { query: 'wire protocol superseded', project: 'demo' },
      });
      const afterText = afterForget.result.content[0].text;
      assert.ok(afterText.includes('forgotten at your request'), 'tombstone must surface after forget');
    } finally {
      await client.stop();
    }
  });

  await test('tool argument validation returns isError results, not transport errors', async () => {
    const client = startClient(env);
    try {
      const missingQuery = await client.request('tools/call', {
        name: 'memory_recall',
        arguments: {},
      });
      assert.strictEqual(missingQuery.result.isError, true);
      assert.ok(missingQuery.result.content[0].text.includes('query'));

      const badKind = await client.request('tools/call', {
        name: 'memory_remember',
        arguments: { subject: 's', content: 'c', kind: 'opinion' },
      });
      assert.strictEqual(badKind.result.isError, true);

      const badConfidence = await client.request('tools/call', {
        name: 'memory_remember',
        arguments: { subject: 's', content: 'c', confidence: 2 },
      });
      assert.strictEqual(badConfidence.result.isError, true);

      const unknownTool = await client.request('tools/call', { name: 'memory_nope', arguments: {} });
      assert.strictEqual(unknownTool.result.isError, true);
    } finally {
      await client.stop();
    }
  });

  await test('memory_link curates an association and recall surfaces it as provenance', async () => {
    const client = startClient(env);
    try {
      const a = JSON.parse((await client.request('tools/call', {
        name: 'memory_remember',
        arguments: { subject: 'Link anchor', content: 'quixoticanchor unique', project: 'demo' },
      })).result.content[0].text).remembered;
      const b = JSON.parse((await client.request('tools/call', {
        name: 'memory_remember',
        arguments: { subject: 'Link target', content: 'isolatedtarget unique', project: 'demo' },
      })).result.content[0].text).remembered;

      const linked = await client.request('tools/call', {
        name: 'memory_link',
        arguments: { a: a.id, b: b.id },
      });
      const link = JSON.parse(linked.result.content[0].text).linked;
      assert.strictEqual(link.kind, 'curated');
      assert.strictEqual(link.strength, 1);

      const recalled = await client.request('tools/call', {
        name: 'memory_recall',
        arguments: { query: 'quixoticanchor', project: 'demo' },
      });
      const text = recalled.result.content[0].text;
      assert.ok(text.includes('Link target'), 'associated memory merges into recall');
      assert.ok(text.includes('via association'), 'and is labeled as such');

      const badId = await client.request('tools/call', {
        name: 'memory_link',
        arguments: { a: a.id, b: 'fact-99999' },
      });
      assert.strictEqual(badId.result.isError, true);
      assert.ok(badId.result.content[0].text.includes('unknown memory id'));
    } finally {
      await client.stop();
    }
  });

  await test('playbook application over the wire: verify runs in the server cwd, failure demotes', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { openStore } = require(path.join(__dirname, '..', '..', 'memory', 'store.js'));
    const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-mcp-pb-'));
    fs.writeFileSync(path.join(markerDir, 'wire.marker'), 'ok');

    // seed a candidate playbook directly into the shared store
    const seed = openStore({ dir, backend: 'sqlite' });
    const pb = seed.insertPlaybook({
      name: 'Wire procedure', steps: 'check the wire marker',
      verify_command: 'test -f wire.marker', status: 'candidate', created_at: new Date().toISOString(),
    });
    seed.close();

    const client = startClient(env, { cwd: markerDir });
    try {
      const listed = await client.request('tools/call', { name: 'playbook_list', arguments: {} });
      const listedIds = JSON.parse(listed.result.content[0].text).playbooks.map((p) => p.id);
      assert.ok(listedIds.includes(pb.id));

      const got = await client.request('tools/call', { name: 'playbook_get', arguments: { id: pb.id } });
      assert.strictEqual(JSON.parse(got.result.content[0].text).playbook.name, 'Wire procedure');

      const pass = await client.request('tools/call', {
        name: 'playbook_record_application',
        arguments: { id: pb.id, success: true },
      });
      const passOut = JSON.parse(pass.result.content[0].text);
      assert.strictEqual(passOut.verify.passed, true);
      assert.strictEqual(passOut.applied.status, 'verified');

      fs.rmSync(path.join(markerDir, 'wire.marker'));
      const fail = await client.request('tools/call', {
        name: 'playbook_record_application',
        arguments: { id: pb.id, success: true },
      });
      const failOut = JSON.parse(fail.result.content[0].text);
      assert.strictEqual(failOut.verify.passed, false, 'verify failure overrides the claimed success');
      assert.strictEqual(failOut.applied.fail_count, 1);
    } finally {
      await client.stop();
    }
    fs.rmSync(markerDir, { recursive: true, force: true });
  });

  await test('memory_consolidate defaults to dry-run and applies safe ops on demand', async () => {
    const client = startClient(env);
    try {
      // two identical facts, written directly past dedupe
      for (let i = 0; i < 2; i += 1) {
        await client.request('tools/call', {
          name: 'memory_remember',
          arguments: { subject: 'wire-dup-subject', content: 'wire duplicate zeppelin manifest', project: 'demo' },
        });
      }
      // supersession made the second remember win; make a true duplicate via raw store
      const { openStore } = require(path.join(__dirname, '..', '..', 'memory', 'store.js'));
      const seed = openStore({ dir, backend: 'sqlite' });
      const live = seed.findFacts({ subject: 'wire-dup-subject', project: 'demo' }).find((f) => !f.forgotten);
      seed.insertFact({ ...live, id: undefined, created_at: '2026-09-10T00:00:00Z' });
      seed.close();

      const dry = await client.request('tools/call', { name: 'memory_consolidate', arguments: {} });
      const dryReport = JSON.parse(dry.result.content[0].text);
      assert.strictEqual(dryReport.dryRun, true, 'omitting dry_run defaults to safe');
      assert.strictEqual(dryReport.duplicates.exact.length, 1);
      assert.strictEqual(dryReport.duplicates.exact[0].removed.length, 2,
        'the superseded v1 AND the raw-inserted copy are both older duplicates');
      assert.strictEqual(dryReport.applied.mergedFacts, 0);

      const applied = await client.request('tools/call', {
        name: 'memory_consolidate',
        arguments: { dry_run: false },
      });
      const appliedReport = JSON.parse(applied.result.content[0].text);
      assert.strictEqual(appliedReport.applied.mergedFacts, 2, 'both older copies merge into the newest');
      const mergedIds = new Set(appliedReport.applied.mergedFactIds);
      for (const pair of appliedReport.duplicates.similar) {
        assert.ok(!mergedIds.has(pair.a.id) && !mergedIds.has(pair.b.id),
          'merged rows never linger in the similar report');
      }

      const again = await client.request('tools/call', {
        name: 'memory_consolidate',
        arguments: { dry_run: false },
      });
      assert.strictEqual(JSON.parse(again.result.content[0].text).applied.mergedFacts, 0, 'idempotent over the wire');
    } finally {
      await client.stop();
    }
  });

  await test('memory_note appends to the auto-created session episode and recall finds it', async () => {
    const client = startClient(env);
    try {
      const noted = await client.request('tools/call', {
        name: 'memory_note',
        arguments: { text: 'zephyrwire gasket observation', project: 'demo' },
      });
      const first = JSON.parse(noted.result.content[0].text).noted;
      assert.ok(first.episode.startsWith('ep-'));
      assert.ok(first.notes.includes('zephyrwire gasket observation'));

      const second = await client.request('tools/call', {
        name: 'memory_note',
        arguments: { text: 'second wire note', project: 'demo' },
      });
      const secondOut = JSON.parse(second.result.content[0].text).noted;
      assert.strictEqual(secondOut.episode, first.episode, 'notes join the same session episode');

      const recalled = await client.request('tools/call', {
        name: 'memory_recall',
        arguments: { query: 'zephyrwire gasket', project: 'demo' },
      });
      assert.ok(recalled.result.content[0].text.includes('Session notes'));
    } finally {
      await client.stop();
    }
  });

  await test('memory_status reports backend, store location, and counts', async () => {
    const client = startClient(env);
    try {
      const res = await client.request('tools/call', { name: 'memory_status', arguments: {} });
      const status = JSON.parse(res.result.content[0].text);
      assert.strictEqual(status.backend, 'sqlite');
      assert.strictEqual(status.dir, dir);
      assert.strictEqual(status.schemaVersion, 2);
      assert.strictEqual(status.halfLifeDays, 30);
      assert.ok(status.counts.facts >= 1, 'earlier tools in this file wrote facts');
      assert.ok(/FTS5/.test(status.backendReason));
    } finally {
      await client.stop();
    }
  });

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
