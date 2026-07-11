#!/usr/bin/env node
'use strict';

/**
 * UserPromptSubmit hook — resets this session's per-turn tool-call ledger.
 *
 * This is the ONLY place the ledger is cleared, so a Stop hook that fires
 * more than once for the same turn (e.g. another plugin's hook forcing
 * decision:block) still sees everything accumulated since the real user
 * turn started, not a partial/reset view.
 *
 * Always exits 0 and emits no stdout — must never break prompt submission,
 * and this is a pure side effect with nothing useful to tell the model yet.
 */

const fs = require('fs');

const { resolveProjectRoot } = require('./lib/paths.js');
const { resetLedger } = require('./lib/ledger.js');

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function main() {
  const raw = readStdin();
  let cwd = process.cwd();
  let sessionId = 'unknown';
  try {
    const input = JSON.parse(raw);
    if (input && typeof input.cwd === 'string' && input.cwd.length > 0) {
      cwd = input.cwd;
    }
    if (input && typeof input.session_id === 'string' && input.session_id.length > 0) {
      sessionId = input.session_id;
    }
  } catch {
    // stdin not JSON or empty — fall back to process.cwd()/'unknown'
  }

  const root = resolveProjectRoot(cwd);
  resetLedger(root, sessionId);
  process.exit(0);
}

try {
  main();
} catch {
  process.exit(0);
}
