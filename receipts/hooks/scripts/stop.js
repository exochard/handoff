#!/usr/bin/env node
'use strict';

/**
 * Stop hook — cross-checks claims in the final turn text against this
 * session's ledger of what tools actually ran, and surfaces any unverified
 * or contradicted claim as a non-blocking warning.
 *
 * Silent (no stdout) when nothing is detected or every detected claim is
 * corroborated — Stop fires every turn, so a confirmation line each time
 * would be constant noise. Never returns decision:"block" — this is a
 * mechanical, regex-only signal with real false-positive risk, meant to
 * prompt self-correction, not gate the turn.
 *
 * Always exits 0 — must never break the assistant's ability to stop.
 */

const fs = require('fs');

const { resolveProjectRoot } = require('./lib/paths.js');
const { readLedger, writeLastCheck } = require('./lib/ledger.js');
const { checkClaims } = require('./lib/claims.js');

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function buildOutput(findings) {
  const summary = findings.map((f) => `${f.status}: ${f.label.split(', but ')[0].replace(/^claimed /, '')}`).join('; ');
  const systemMessage = `[receipts] ${findings.length} claim(s) this turn lack tool-call evidence — ${summary}.`;

  const bullets = findings
    .map((f) => `- ${f.status.toUpperCase()} — ${f.label}.`)
    .join('\n');
  const additionalContext =
    `[receipts] Mechanical claim check (regex only, no model judgment) found claims in ` +
    `this response without corroborating tool-call evidence this turn:\n\n${bullets}\n\n` +
    `This check can false-positive (evidence from an earlier turn, unrecognized phrasing) — ` +
    `use judgment, this is not a blocking gate.`;

  return {
    systemMessage,
    hookSpecificOutput: {
      hookEventName: 'Stop',
      additionalContext,
    },
  };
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
  const lastMessage = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : '';

  const root = resolveProjectRoot(cwd);
  const ledger = readLedger(root, sessionId);
  const entries = ledger ? ledger.entries : [];

  const findings = checkClaims(lastMessage, entries);

  writeLastCheck(root, sessionId, {
    ts: new Date().toISOString(),
    claims: findings,
  });

  if (findings.length === 0) {
    process.exit(0);
  }

  process.stdout.write(JSON.stringify(buildOutput(findings)));
  process.exit(0);
}

try {
  main();
} catch {
  process.exit(0);
}
