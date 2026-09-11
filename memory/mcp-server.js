#!/usr/bin/env node
'use strict';

/**
 * MCP server for the handoff memory core — stdio transport, hand-rolled
 * JSON-RPC loop with ZERO dependencies (unlike the family's delegate
 * server, handoff stays zero-runtime-dependency, so this implements the
 * minimal MCP protocol surface directly on process stdin/stdout).
 *
 * Framing: newline-delimited JSON-RPC 2.0 messages, one per line, per the
 * MCP stdio transport spec.
 *
 * Implemented surface: initialize, notifications/initialized (ignored),
 * ping, tools/list, tools/call. Tools: memory_recall, memory_remember,
 * memory_forget, memory_confirm, memory_status. Anything else answers with
 * JSON-RPC error -32601; tool-level failures answer with an MCP result
 * carrying isError:true (per spec) rather than a transport error.
 *
 * Storage location: HANDOFF_MEMORY_DIR env (tests MUST set it; the default
 * is ~/.local/share/handoff, deliberately outside ~/.claude so other tools
 * share the same brain). Backend: HANDOFF_MEMORY_BACKEND override, else
 * auto-detected (node:sqlite+FTS5 when available, JSONL otherwise).
 *
 * No network, no model calls: every tool is a local read/write against the
 * store; tests/memory/no-network.test.js pins that contract.
 */

const path = require('path');
const { openStore } = require('./store.js');
const capture = require('./capture.js');
const links = require('./links.js');
const playbooks = require('./playbooks.js');
const contrastModule = require('./contrast.js');
const consolidateModule = require('./consolidate.js');
const { idKind } = require('./rows.js');
const { recall, formatForInjection, HALF_LIFE_DAYS } = require('./recall.js');

const recallDefaults = { fanout: process.env.HANDOFF_MEMORY_LINK_FANOUT || '8' };

const PROTOCOL_VERSION = '2025-06-18';
const SERVER_NAME = 'handoff-memory';

function serverVersion() {
  try {
    return require(path.join(__dirname, '..', 'package.json')).version;
  } catch {
    return '0.0.0';
  }
}

// --- tool definitions (schemas are plain JSON Schema; hand-rolled means no
// zod, so handlers validate argument shapes themselves, loudly) ---

const TOOLS = [
  {
    name: 'memory_recall',
    description:
      'Recall ranked memories (facts, episodes, patterns, playbooks) matching a natural-language query. ' +
      'Results are labeled with project, learned date, and decayed confidence. Forgotten facts ' +
      'matching the query are reported separately as tombstones, never as active memory. ' +
      'Pass as_of (ISO date or YYYY-MM-DD) to ask what was true at that time instead of what is true now. ' +
      'Pass contrast: true to get failure-contrast pairs — the best worked pattern beside the best avoid pattern ' +
      'for the task (optionally anchored via fingerprint).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural-language context to search memory for.' },
        project: { type: 'string', description: 'Optional project scope. Global (project-less) memories always match.' },
        limit: { type: 'number', description: 'Maximum results (default 8).' },
        as_of: { type: 'string', description: 'Optional "what was true at" time (ISO-8601 or YYYY-MM-DD, interpreted as end of that UTC day).' },
        contrast: { type: 'boolean', description: 'When true, render failure-contrast pairs (worked vs avoid patterns) instead of the plain recall list.' },
        fingerprint: { type: 'string', description: 'With contrast: anchor to the pattern carrying this fingerprint.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_remember',
    description:
      'Record a fact, decision, or entity in memory. Recording a subject+project that already ' +
      'exists supersedes the old row via a chain (the old content is never silently overwritten).',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['fact', 'decision', 'entity'] },
        subject: { type: 'string', description: 'Short identifying subject (used for supersession matching).' },
        content: { type: 'string', description: 'The memory content itself.' },
        project: { type: 'string', description: 'Optional project scope; omit for global memory.' },
        confidence: { type: 'number', description: 'Initial confidence in [0, 1] (default 0.8).' },
      },
      required: ['subject', 'content'],
    },
  },
  {
    name: 'memory_link',
    description:
      'Create or strengthen an association between two memory ids (fact-*, ep-*, pat-*, pb-*). ' +
      'Curated links (default) are agent-authored and stronger than mechanically seeded ones; ' +
      'kinds same-entity, same-file, and co-occurs are normally seeded automatically at write time.',
    inputSchema: {
      type: 'object',
      properties: {
        a: { type: 'string', description: 'First memory id.' },
        b: { type: 'string', description: 'Second memory id.' },
        kind: { type: 'string', enum: ['same-entity', 'same-file', 'co-occurs', 'curated'], description: "Defaults to 'curated'." },
        strength: { type: 'number', description: 'Link strength in [0, 1] (default 1).' },
      },
      required: ['a', 'b'],
    },
  },
  {
    name: 'playbook_list',
    description:
      'List playbooks (procedures promoted from worked patterns), optionally filtered by project and/or status.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional project filter.' },
        status: { type: 'string', enum: ['candidate', 'verified', 'demoted'], description: 'Optional status filter.' },
      },
    },
  },
  {
    name: 'playbook_get',
    description: 'Get one playbook by id, including steps, verify command, tallies, and status.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Playbook id, e.g. pb-1.' } },
      required: ['id'],
    },
  },
  {
    name: 'playbook_record_application',
    description:
      'Record applying a playbook. When the playbook has a verify_command it runs mechanically ' +
      '(bounded timeout, your cwd) and its result decides the outcome, overriding a claimed success. ' +
      'Failures past fail_count > success_count/2 demote the playbook.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Playbook id, e.g. pb-1.' },
        success: { type: 'boolean', description: 'Claimed outcome when no verify_command exists (default true).' },
      },
      required: ['id'],
    },
  },
  {
    name: 'memory_consolidate',
    description:
      'Run the deterministic consolidation sweep: exact-duplicate merging and episode-cap archiving ' +
      'are the only mutations, and only when dry_run is false; near-duplicate candidates, contradiction ' +
      'candidates, and vague-time references are report-only for a later judgment pass. ' +
      'Idempotent — safe operations do not re-fire.',
    inputSchema: {
      type: 'object',
      properties: {
        dry_run: { type: 'boolean', description: 'Report without mutating (default true — the safe default).' },
        episode_cap: { type: 'number', description: 'Live-episode cap before archiving kicks in (default 500 or HANDOFF_MEMORY_EPISODE_CAP).' },
      },
    },
  },
  {
    name: 'memory_note',
    description:
      'Append a timestamped, model-authored note to the current episode (the newest episode without an ' +
      'end time, optionally project-scoped; created automatically if none is open). SessionEnd capture ' +
      'later folds the .handoff/notes.md companion file into the same record.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The note to append.' },
        project: { type: 'string', description: 'Optional project scope for resolving the current episode.' },
        episode_id: { type: 'string', description: 'Optional explicit episode id (overrides resolution).' },
      },
      required: ['text'],
    },
  },
  {
    name: 'memory_forget',
    description:
      'Forget a memory: facts are tombstoned (recall will say you asked to forget them), ' +
      'episodes and patterns are really deleted. Provide either an id (fact-N, ep-N, pat-N) ' +
      'or a subject+project pair (facts only).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory id, e.g. fact-3.' },
        subject: { type: 'string', description: 'Fact subject to forget (alternative to id).' },
        project: { type: 'string', description: 'Project scope when forgetting by subject.' },
      },
    },
  },
  {
    name: 'memory_confirm',
    description:
      'Confirm a fact (by id): refreshes its confidence age to now, so decayed confidence ' +
      'returns to its stored value.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Fact id, e.g. fact-3.' } },
      required: ['id'],
    },
  },
  {
    name: 'memory_status',
    description:
      'Report memory-core status: backend in use (and why), store location, schema version, ' +
      'and per-table counts including forgotten/superseded tallies.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function requireString(args, name) {
  const value = args && args[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required and must be a non-empty string`);
  }
  return value.trim();
}

function optionalNumber(args, name, fallback) {
  const value = args && args[name];
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return Math.trunc(n);
}

function textResult(text, isError = false) {
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] };
}

function jsonResult(value, isError = false) {
  return textResult(JSON.stringify(value, null, 2), isError);
}

function dispatchTool(store, name, args = {}) {
  switch (name) {
    case 'memory_recall': {
      const query = requireString(args, 'query');
      const project = typeof args.project === 'string' && args.project.trim() !== '' ? args.project.trim() : null;
      const limit = optionalNumber(args, 'limit', 8);
      if (args.contrast === true) {
        const out = contrastModule.contrast(store, {
          query,
          fingerprint: args.fingerprint === undefined ? null : args.fingerprint,
          project,
          now: new Date(),
          limit,
        });
        return textResult(contrastModule.formatContrast(out));
      }
      const out = recall(store, { query, project, limit, as_of: args.as_of === undefined ? null : args.as_of });
      return textResult(formatForInjection(out));
    }
    case 'memory_remember': {
      const subject = requireString(args, 'subject');
      const content = requireString(args, 'content');
      const kind = args.kind === undefined ? 'fact' : args.kind;
      const project = typeof args.project === 'string' && args.project.trim() !== '' ? args.project.trim() : null;
      const confidence = args.confidence === undefined ? undefined : Number(args.confidence);
      if (confidence !== undefined && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
        throw new Error('confidence must be within [0, 1]');
      }
      const { fact, superseded } = capture.recordFact(store, { kind, subject, content, project, confidence });
      return jsonResult({
        remembered: fact,
        superseded: superseded ? { id: superseded.id, subject: superseded.subject, content: superseded.content } : null,
      });
    }
    case 'memory_link': {
      const a = requireString(args, 'a');
      const b = requireString(args, 'b');
      if (a === b) throw new Error('a and b must differ');
      const kind = args.kind === undefined ? 'curated' : args.kind;
      const strength = args.strength === undefined ? 1 : Number(args.strength);
      for (const id of [a, b]) {
        const kindName = idKind(id);
        const row = kindName === 'fact' ? store.getFact(id)
          : kindName === 'episode' ? store.getEpisode(id)
          : kindName === 'pattern' ? store.getPattern(id)
          : kindName === 'playbook' ? store.getPlaybook(id)
          : null;
        if (!row) throw new Error(`unknown memory id: ${id}`);
      }
      const link = links.curate(store, a, b, { kind, strength, now: new Date().toISOString() });
      return jsonResult({ linked: link });
    }
    case 'playbook_list': {
      const project = typeof args.project === 'string' && args.project.trim() !== '' ? args.project.trim() : undefined;
      const status = typeof args.status === 'string' && args.status.trim() !== '' ? args.status.trim() : undefined;
      return jsonResult({ playbooks: store.listPlaybooks({ project, status }) });
    }
    case 'playbook_get': {
      const id = requireString(args, 'id');
      const playbook = store.getPlaybook(id);
      if (!playbook) return jsonResult({ playbook: null, notFound: id }, true);
      return jsonResult({ playbook });
    }
    case 'playbook_record_application': {
      const id = requireString(args, 'id');
      const out = playbooks.recordApplication(store, id, {
        success: args.success !== false,
        cwd: process.cwd(),
        now: new Date().toISOString(),
      });
      if (!out) return jsonResult({ applied: null, notFound: id }, true);
      return jsonResult({ applied: out.playbook, verify: out.verify });
    }
    case 'memory_consolidate': {
      const dryRun = args.dry_run !== false; // safe default: report only
      const report = consolidateModule.consolidate(store, {
        dryRun,
        episodeCap: args.episode_cap === undefined ? undefined : Number(args.episode_cap),
        now: new Date().toISOString(),
      });
      return jsonResult(report);
    }
    case 'memory_note': {
      const text = requireString(args, 'text');
      const project = typeof args.project === 'string' && args.project.trim() !== '' ? args.project.trim() : undefined;
      const episodeId = typeof args.episode_id === 'string' && args.episode_id.trim() !== '' ? args.episode_id.trim() : undefined;
      const episode = capture.appendNote(store, { text, project, episodeId, now: new Date().toISOString() });
      return jsonResult({ noted: { episode: episode.id, notes: episode.notes } });
    }
    case 'memory_forget': {
      const id = typeof args.id === 'string' && args.id.trim() !== '' ? args.id.trim() : undefined;
      const subject = typeof args.subject === 'string' && args.subject.trim() !== '' ? args.subject.trim() : undefined;
      if (!id && !subject) throw new Error('provide either id or subject');
      const project = typeof args.project === 'string' && args.project.trim() !== '' ? args.project.trim() : undefined;
      const report = capture.forget(store, { id, subject, project });
      return jsonResult({
        forgotten: report.forgotten.map((f) => ({ id: f.id, subject: f.subject || f.goal || f.content })),
        deleted: report.deleted === true,
        alreadyForgotten: (report.alreadyForgotten || []).map((f) => f.id),
        notFound: report.notFound || null,
      });
    }
    case 'memory_confirm': {
      const id = requireString(args, 'id');
      const fact = capture.confirm(store, id);
      if (!fact) return jsonResult({ confirmed: null, notFound: id }, true);
      return jsonResult({ confirmed: fact });
    }
    case 'memory_status': {
      return jsonResult({
        server: SERVER_NAME,
        version: serverVersion(),
        backend: store.backend,
        backendReason: store.reason,
        dir: store.dir,
        storeFile: store.dbFile || store.logFile || null,
        schemaVersion: store.schemaVersion(),
        counts: store.counts(),
        playbooksByStatus: {
          candidate: store.listPlaybooks({ status: 'candidate' }).length,
          verified: store.listPlaybooks({ status: 'verified' }).length,
          demoted: store.listPlaybooks({ status: 'demoted' }).length,
        },
        halfLifeDays: HALF_LIFE_DAYS,
        promotionMinSuccesses: playbooks.PROMOTION_MIN_SUCCESSES,
        linkTraversal: { defaultMaxDepth: 2, defaultMaxFanout: recallDefaults.fanout },
        episodeCap: consolidateModule.DEFAULT_EPISODE_CAP,
      });
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

/**
 * Handle one parsed JSON-RPC message. Returns the response object to send,
 * or null for notifications (messages without an id).
 */
function handleMessage(store, msg) {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (typeof method !== 'string') {
    return { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'missing method' } };
  }

  if (method === 'notifications/initialized') return null;
  if (isNotification) return null; // any other notification: acknowledge by silence

  switch (method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (params && params.protocolVersion) || PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: serverVersion() },
        },
      };
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    case 'tools/call': {
      const name = params && params.name;
      if (typeof name !== 'string' || name === '') {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'params.name is required' } };
      }
      let result;
      try {
        result = dispatchTool(store, name, params.arguments || {});
      } catch (err) {
        result = textResult(`${SERVER_NAME}: ${err.message}`, true);
      }
      return { jsonrpc: '2.0', id, result };
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
  }
}

/** Wire the JSON-RPC loop to arbitrary input/output streams (tests use this). */
function serveStreams({ input, output, store }) {
  let buffer = '';
  input.on('data', (chunk) => {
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
        output.write(JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'parse error' },
        }) + '\n');
        continue;
      }
      let response;
      try {
        response = handleMessage(store, msg);
      } catch (err) {
        response = {
          jsonrpc: '2.0',
          id: msg && msg.id !== undefined ? msg.id : null,
          error: { code: -32603, message: String(err && err.message ? err.message : err) },
        };
      }
      if (response) output.write(JSON.stringify(response) + '\n');
    }
  });
}

function main() {
  const store = openStore({});
  serveStreams({ input: process.stdin, output: process.stdout, store });
}

if (require.main === module) {
  main();
}

module.exports = { handleMessage, serveStreams, TOOLS };
