#!/usr/bin/env node
'use strict';

/**
 * Per-turn tool-call ledger: a small, atomically-written JSON record of what
 * tools actually ran this turn, keyed per session so concurrent
 * sessions/worktrees on the same repo never clobber each other's evidence.
 *
 * Deliberately compact: only tool calls that could corroborate a claim
 * (test runs, build runs, file writes) get a `detail`/`outcome`; everything
 * else is recorded as category "other" with no extra fields, so the ledger
 * doesn't balloon on turns that run many Read/Grep/Glob calls.
 */

const fs = require('fs');
const path = require('path');

const { ledgerDir, ledgerPath } = require('./paths.js');

const SCHEMA_VERSION = 1;

const TEST_COMMAND_PATTERNS = [
  /\bnpm\s+(?:run\s+)?test\b/i,
  /\byarn\s+(?:run\s+)?test\b/i,
  /\bpnpm\s+(?:run\s+)?test\b/i,
  /\bbun\s+(?:run\s+)?test\b/i,
  /\bdeno\s+test\b/i,
  /\bpytest\b/i,
  /\bpy\.test\b/i,
  /\bpython3?\s+-m\s+pytest\b/i,
  /\bpython3?\s+manage\.py\s+test\b/i,
  /\btox\b/i,
  /\bjest\b/i,
  /\bvitest\b/i,
  /\bgo\s+test\b/i,
  /\bcargo\s+test\b/i,
  /\bmvn\s+test\b/i,
  /\bgradle\w*\s+test\b/i,
  /\bdotnet\s+test\b/i,
  /\brspec\b/i,
  /\bphpunit\b/i,
  /\brake\s+test\b/i,
  // Monorepo task runners — "turbo run test" / "turbo test", "nx test <proj>" / "nx run proj:test".
  /\bturbo\s+(?:run\s+)?test\b/i,
  /\bnx\s+(?:run\s+\S+:)?test\b/i,
  // Generic "node <path containing a test/tests path segment>.js" — covers
  // zero-dependency custom test runners (e.g. this very repo's own
  // `node tests/run-all.js`) that don't go through npm/yarn/pnpm test.
  // \btests?\b requires a word boundary so "latest-report.js" doesn't match.
  /\bnode\s+\S*\btests?\b\S*\.js\b/i,
];

const BUILD_COMMAND_PATTERNS = [
  /\bnpm\s+run\s+build\b/i,
  /\byarn\s+(?:run\s+)?build\b/i,
  /\bpnpm\s+(?:run\s+)?build\b/i,
  /\bbun\s+(?:run\s+)?build\b/i,
  /\bmake\b/i,
  /\bcargo\s+build\b/i,
  /\bgo\s+build\b/i,
  /\btsc\b/i,
  /\bwebpack\b/i,
  /\bvite\s+build\b/i,
  /\bmvn\s+package\b/i,
  /\bgradle\w*\s+build\b/i,
  /\bdotnet\s+build\b/i,
  /\bcmake\s+--build\b/i,
  /\bturbo\s+(?:run\s+)?build\b/i,
  /\bnx\s+(?:run\s+\S+:)?build\b/i,
];

function matchesAny(patterns, text) {
  return patterns.some((re) => re.test(text));
}

function truncate(str, max) {
  if (typeof str !== 'string') return '';
  const oneLine = str.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

/**
 * Mechanically classifies one tool call into a category receipts cares
 * about. Returns { category, detail } — detail is omitted (undefined) for
 * category "other".
 */
function classifyToolCall(toolName, toolInput) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};

  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit') {
    return { category: 'file_write', detail: typeof input.file_path === 'string' ? input.file_path : '' };
  }
  if (toolName === 'NotebookEdit') {
    return { category: 'file_write', detail: typeof input.notebook_path === 'string' ? input.notebook_path : '' };
  }
  if (toolName === 'Bash') {
    const command = typeof input.command === 'string' ? input.command : '';
    if (matchesAny(TEST_COMMAND_PATTERNS, command)) {
      return { category: 'test', detail: truncate(command, 300) };
    }
    if (matchesAny(BUILD_COMMAND_PATTERNS, command)) {
      return { category: 'build', detail: truncate(command, 300) };
    }
    return { category: 'other' };
  }
  return { category: 'other' };
}

/**
 * Best-effort tri-state outcome from a PostToolUse tool_response payload.
 *
 * Empirically confirmed live: a real Bash tool_response is
 * {stdout, stderr, interrupted, isImage, noOutputExpected} — no is_error/
 * isError/error field at all. More notably, PostToolUse does not appear to
 * fire at all for a Bash call that itself errors (non-zero exit, the kind
 * surfaced to the model as `<error>Exit code N</error>`) — a failing test
 * or build command simply produces no ledger entry, rather than an entry
 * with outcome "error". So in practice the "error" branch below mainly
 * exists for forward/other-tool compatibility; it's the *absence* of an
 * entry (checkClaims' "unverified" path, not "contradicted") that catches
 * most real command failures. "unknown" is treated the same as "evidence
 * present, not contradicted" by the claim checker.
 */
function deriveOutcome(toolResponse) {
  if (!toolResponse || typeof toolResponse !== 'object') return 'unknown';
  if (typeof toolResponse.is_error === 'boolean') {
    return toolResponse.is_error ? 'error' : 'ok';
  }
  if (typeof toolResponse.isError === 'boolean') {
    return toolResponse.isError ? 'error' : 'ok';
  }
  if (toolResponse.error) return 'error';
  if (typeof toolResponse.interrupted === 'boolean' && toolResponse.interrupted) return 'unknown';
  return 'unknown';
}

function emptyLedger(sessionId) {
  const now = new Date().toISOString();
  return {
    schema_version: SCHEMA_VERSION,
    session_id: sessionId,
    turn_started_at: now,
    updated_at: now,
    entries: [],
    last_check: null,
  };
}

function writeAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readLedger(root, sessionId) {
  const filePath = ledgerPath(root, sessionId);
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.entries)) return parsed;
    return null;
  } catch {
    return null;
  }
}

function resetLedger(root, sessionId) {
  const fresh = emptyLedger(sessionId);
  writeAtomic(ledgerPath(root, sessionId), fresh);
  return fresh;
}

/**
 * Appends one entry to the session's ledger, defensively re-initializing
 * the ledger first if it's missing (e.g. the first hook-covered turn of a
 * resumed session, before any UserPromptSubmit fired under receipts).
 */
function appendEntry(root, sessionId, toolName, toolInput, toolResponse) {
  const existing = readLedger(root, sessionId) || emptyLedger(sessionId);
  const { category, detail } = classifyToolCall(toolName, toolInput);

  const entry = {
    seq: existing.entries.length + 1,
    tool: toolName,
    ts: new Date().toISOString(),
    category,
  };
  if (category !== 'other') {
    entry.detail = detail;
    entry.outcome = deriveOutcome(toolResponse);
  }

  existing.entries.push(entry);
  existing.updated_at = entry.ts;
  writeAtomic(ledgerPath(root, sessionId), existing);
  return existing;
}

function writeLastCheck(root, sessionId, lastCheck) {
  const existing = readLedger(root, sessionId) || emptyLedger(sessionId);
  existing.last_check = lastCheck;
  existing.updated_at = new Date().toISOString();
  writeAtomic(ledgerPath(root, sessionId), existing);
  return existing;
}

module.exports = {
  ledgerDir,
  ledgerPath,
  classifyToolCall,
  deriveOutcome,
  emptyLedger,
  readLedger,
  resetLedger,
  appendEntry,
  writeLastCheck,
};
