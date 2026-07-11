#!/usr/bin/env node
'use strict';

/**
 * Minimal, zero-dependency parser for the HANDOFF.md digest frontmatter:
 * a `---`-delimited block of flat `key: value` lines at the top of the
 * file. Deliberately does not support nested YAML, arrays, or explicit
 * null/boolean literals — the digest schema is small and flat by design,
 * so a full YAML parser would be unnecessary complexity for what this needs.
 *
 * Unknown keys are kept in `data` but ignored by callers that don't look
 * for them, so adding a field later doesn't require a schema_version bump.
 */

const NUMERIC_KEYS = new Set(['schema_version', 'blockers_count']);

function stripQuotes(value) {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function parseFrontmatter(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('---\n')) {
    return { ok: false, data: null, body: raw };
  }

  const closingIndex = raw.indexOf('\n---', 4);
  if (closingIndex === -1) {
    // Unterminated block — treat the whole thing as unparseable rather
    // than guessing.
    return { ok: false, data: null, body: raw };
  }

  const block = raw.slice(4, closingIndex);
  // The closing delimiter line itself may be "---" or "---\r"; skip past
  // its newline (or end of string) to find where the body starts.
  let bodyStart = raw.indexOf('\n', closingIndex + 1);
  bodyStart = bodyStart === -1 ? raw.length : bodyStart + 1;
  const body = raw.slice(bodyStart);

  const data = {};
  for (const rawLine of block.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.trim().length === 0) continue;
    const sepIndex = line.indexOf(':');
    if (sepIndex === -1) continue;
    const key = line.slice(0, sepIndex).trim();
    if (key.length === 0) continue;
    let value = line.slice(sepIndex + 1).trim();
    value = stripQuotes(value);

    if (NUMERIC_KEYS.has(key) && value.length > 0 && !Number.isNaN(Number(value))) {
      data[key] = Number(value);
    } else {
      data[key] = value;
    }
  }

  return { ok: true, data, body };
}

module.exports = { parseFrontmatter };
