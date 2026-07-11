#!/usr/bin/env node
'use strict';

/**
 * PostToolUse hook — appends one compact entry to this session's ledger for
 * every tool call, so stop.js has a mechanical record of what actually ran
 * this turn to cross-check claims against.
 *
 * Fires many times per turn; must stay fast and silent (no stdout) so it
 * never adds visible latency/noise after every single tool call. Always
 * exits 0 — must never break a tool call that already happened.
 */

const fs = require('fs');

const { resolveProjectRoot } = require('./lib/paths.js');
const { appendEntry } = require('./lib/ledger.js');

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function main() {
  const raw = readStdin();
  let input = null;
  try {
    input = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  if (!input || typeof input !== 'object') process.exit(0);

  const cwd = typeof input.cwd === 'string' && input.cwd.length > 0 ? input.cwd : process.cwd();
  const sessionId = typeof input.session_id === 'string' && input.session_id.length > 0 ? input.session_id : 'unknown';
  const toolName = typeof input.tool_name === 'string' ? input.tool_name : 'Unknown';
  const toolInput = input.tool_input;
  const toolResponse = input.tool_response;

  const root = resolveProjectRoot(cwd);
  appendEntry(root, sessionId, toolName, toolInput, toolResponse);
  process.exit(0);
}

try {
  main();
} catch {
  process.exit(0);
}
