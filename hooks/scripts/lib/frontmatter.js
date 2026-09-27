#!/usr/bin/env node
'use strict';

/**
 * Minimal, zero-dependency parser for the HANDOFF.md digest frontmatter:
 * a `---`-delimited block of flat `key: value` lines at the top of the
 * file. Deliberately does not support nested YAML, arrays, or explicit
 * null/boolean literals — the digest schema is small and flat by design,
 * so a full YAML parser would be unnecessary complexity for what this needs.
 *
 * The flat-format contract, pinned by tests/lib/frontmatter.test.js:
 *   - the block opens on the first line and closes at the next line that is
 *     exactly '---'; LF or CRLF endings and a leading BOM are accepted, and
 *     an empty block is a valid (empty) digest.
 *   - one key per line; the key/value separator is the FIRST ':' on the
 *     line. Everything after that first colon is the value, verbatim minus
 *     surrounding whitespace — so unquoted values may freely contain
 *     colons: ISO-8601 timestamps ('last_updated: 2026-07-13T10:13:05Z'),
 *     'Talk to Y: confirm the schema', URLs. A line with no colon is
 *     skipped, not an error.
 *   - values may be single- or double-quoted; matching surrounding quotes
 *     are stripped (quotes are the escape hatch for values that would
 *     otherwise start or end with whitespace).
 *   - only schema_version and blockers_count coerce to numbers; every other
 *     key stays a string.
 *   - unknown keys are kept in `data` but ignored by callers that don't
 *     look for them, so adding a field later doesn't require a
 *     schema_version bump.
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
  if (typeof raw !== 'string') return { ok: false, data: null, body: raw };
  // A byte-order mark or CRLF line endings (an editor's choice, not the
  // writer's) must not demote the file to the legacy path.
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const open = /^---[ \t]*\r?\n/.exec(text);
  if (!open) return { ok: false, data: null, body: raw };

  const rest = text.slice(open[0].length);
  const close = /^---[ \t]*\r?$/m.exec(rest);
  if (!close) {
    // Unterminated block — treat the whole thing as unparseable rather
    // than guessing.
    return { ok: false, data: null, body: raw };
  }

  const block = rest.slice(0, close.index);
  let bodyStart = close.index + close[0].length;
  if (rest[bodyStart] === '\n') bodyStart += 1;
  const body = rest.slice(bodyStart);

  const data = {};
  const lines = block.split('\n').map((l) => l.replace(/\r$/, ''));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().length === 0) continue;
    // A continuation line belongs to the block scalar handled below.
    if (/^\s/.test(line)) continue;
    const sepIndex = line.indexOf(':');
    if (sepIndex === -1) continue;
    const key = line.slice(0, sepIndex).trim();
    if (key.length === 0) continue;
    let value = line.slice(sepIndex + 1).trim();
    // YAML block scalars (>-, >, |, |-): writers that wrap a long goal or
    // next_step this way used to be read as the literal marker, so episodes
    // were captured with the goal ">-". The indented lines that follow are
    // the value: folded into one line for ">" forms, newline-joined for "|".
    if (/^[>|][+-]?$/.test(value)) {
      const parts = [];
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        i += 1;
        parts.push(lines[i].trim());
      }
      value = value.startsWith('>') ? parts.filter(Boolean).join(' ') : parts.join('\n').trim();
    }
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
