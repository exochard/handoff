#!/usr/bin/env node
'use strict';

/**
 * Session identity and per-session notes — one small markdown file per
 * Claude Code session under `<projectRoot>/.handoff/sessions/`, so a later
 * session can find what an earlier one did without re-deriving it, and
 * HANDOFF.md's Session Log can shrink to a pointer instead of a narrative.
 *
 * A session file looks like:
 *
 *   ---
 *   name: mods-port
 *   session_id: a1b2c3d4-e5f6-...
 *   date: 2026-09-27
 *   branch: main
 *   outcome: ported the mods loader to the new plugin API
 *   ---
 *
 *   # mods-port
 *
 *   - [14:02] tried X, failed because Y
 *   - [15:40] settled on Z, see commit abc123
 *
 * `name`/`outcome` are best-effort: `name` comes from Claude Code's own
 * session title (see sessionName below) and may be empty until the title
 * exists; `outcome` is written by the `/handoff` skill, not by this module.
 * A note line is `- ` at line start, anywhere in the body after the
 * heading.
 *
 * Zero dependencies, like its neighbours (notes.js, notes-index.js). Every
 * entry point that a hook calls (ensureSessionFile, finalizeSession) must
 * never throw — a broken session-notes file must not break SessionStart or
 * SessionEnd.
 */

const fs = require('fs');
const path = require('path');

function sessionsDir(root) {
  return path.join(root, '.handoff', 'sessions');
}

/** Flat `key: value` frontmatter, same shape as the rest of the plugin's
 * markdown (HANDOFF.md, notes-index.js's notes) — first colon splits,
 * matching quotes are stripped. Returns { data, body }; body is everything
 * after the closing `---` line (the blank line right after it included). */
function parseFrontmatter(text) {
  if (typeof text !== 'string' || !text.startsWith('---\n')) return { data: {}, body: String(text || '') };
  const end = text.indexOf('\n---', 4);
  if (end === -1) return { data: {}, body: text };
  const data = {};
  for (const line of text.slice(4, end).split('\n')) {
    const m = /^([A-Za-z_][\w-]*):[ \t]?(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) value = value.slice(1, -1);
    }
    data[m[1]] = value;
  }
  let bodyStart = text.indexOf('\n', end + 1);
  bodyStart = bodyStart === -1 ? text.length : bodyStart + 1;
  return { data, body: text.slice(bodyStart) };
}

function formatFrontmatter(fields) {
  const lines = ['---'];
  for (const [key, value] of fields) {
    // A title is free text; folded to one line it cannot add a key.
    const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (flat === '') continue;
    lines.push(`${key}: ${flat}`);
  }
  lines.push('---', '');
  return lines.join('\n');
}

/**
 * The session's own name: the last `custom-title` record if one exists
 * (a user `--name`/`/rename`, or a hook's SessionStart `sessionTitle`),
 * else the last `ai-title` record (Claude Code's own short auto-slug),
 * else null. Transcripts are JSONL and can run into the megabytes with
 * thousands of message records, so this scans for the two marker
 * substrings first and only JSON.parses the handful of lines that could
 * possibly match — never every line.
 */
function sessionName(transcriptPath) {
  if (!transcriptPath) return null;
  let text;
  try {
    text = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }
  let lastCustom = null;
  let lastAi = null;
  const len = text.length;
  let start = 0;
  while (start <= len) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = len;
    if (end > start) {
      const line = text.slice(start, end);
      if (line.indexOf('"custom-title"') !== -1 || line.indexOf('"ai-title"') !== -1) {
        try {
          const rec = JSON.parse(line);
          if (rec && rec.type === 'custom-title' && typeof rec.customTitle === 'string') {
            lastCustom = rec.customTitle;
          } else if (rec && rec.type === 'ai-title' && typeof rec.aiTitle === 'string') {
            lastAi = rec.aiTitle;
          }
        } catch {
          /* not a title record after all — skip */
        }
      }
    }
    start = end + 1;
  }
  // One line: the name lands in frontmatter and in a heading.
  const oneLine = (s) => (s ? s.replace(/\s+/g, ' ').trim() : '');
  const name = oneLine(lastCustom) || oneLine(lastAi);
  return name || null;
}

/**
 * Filesystem- and injection-safe slug: lowercase ascii letters, digits and
 * single dashes only. Every run of anything else (spaces, punctuation,
 * unicode, `/`, `..`) collapses to one dash, so no path separator and no
 * `../` can ever survive into a filename. Empty after trimming -> null.
 */
function slug(name) {
  if (typeof name !== 'string') return null;
  let s = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (s.length > 48) s = s.slice(0, 48).replace(/-+$/g, '');
  return s.length > 0 ? s : null;
}

function isoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function id8(sessionId) {
  const s = String(sessionId || '').trim();
  return s ? s.slice(0, 8) : null;
}

function listMdFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  } catch {
    return [];
  }
}

function findBySessionId(dir, sessionId) {
  for (const name of listMdFiles(dir)) {
    const file = path.join(dir, name);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const { data } = parseFrontmatter(text);
    if (data.session_id === sessionId) return file;
  }
  return null;
}

/**
 * Find (by session_id, across resume/compaction/a second SessionStart) or
 * create this session's notes file. Creation always uses the mechanical
 * `<date>-<id8>.md` name — a human-readable slug only arrives later, at
 * finalizeSession, once the session actually has a name. Returns the path
 * relative to `root`, or null if it could not be created (never throws).
 */
function ensureSessionFile(root, { sessionId, transcriptPath, now, branch } = {}) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  try {
    const dir = sessionsDir(root);
    fs.mkdirSync(dir, { recursive: true });

    const existing = findBySessionId(dir, id);
    if (existing) return path.relative(root, existing);

    const when = now ? new Date(now) : new Date();
    const dateStr = isoDate(when);
    const short = id8(id);
    const name = sessionName(transcriptPath) || '';
    const file = path.join(dir, `${dateStr}-${short}.md`);
    const frontmatter = formatFrontmatter([
      ['name', name],
      ['session_id', id],
      ['date', dateStr],
      ['branch', branch || ''],
    ]);
    const heading = `# ${name || short}`;
    fs.writeFileSync(file, `${frontmatter}\n${heading}\n`, 'utf8');
    return path.relative(root, file);
  } catch {
    return null;
  }
}

/** Note lines of a body: `raw` is the trimmed line, `line` its 1-based
 * number counted from `offset` lines above the body. */
function entriesOf(body, offset) {
  const entries = [];
  let heading = null;
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (raw.startsWith('- ')) entries.push({ line: offset + i + 1, raw });
    else if (heading === null && /^#\s+\S/.test(lines[i])) heading = lines[i].replace(/^#\s+/, '');
  }
  return { entries, heading };
}

/** A whole session file: its frontmatter, first heading and note lines,
 * each numbered as in the file (frontmatter counted), and `outcomeLine`, the
 * line of the `outcome:` key (1 when there is none). The reader in
 * notes-index.js indexes every entry, and the outcome, as a note of its own.
 * For a file too long to read whole, `text` is its head and `tail` is
 * `{ text, line }`, its last complete lines with the number of the first one:
 * frontmatter and heading come from the head, the note lines from the tail. */
function parseNoteEntries(text, tail = null) {
  const { data, body } = parseFrontmatter(text);
  const head = String(text).slice(0, String(text).length - body.length).split('\n');
  const outcomeAt = head.findIndex((l) => /^outcome:/.test(l));
  const parsed = entriesOf(body, head.length - 1);
  const entries = tail ? entriesOf(tail.text, tail.line - 1).entries : parsed.entries;
  return { data, heading: parsed.heading, entries, outcomeLine: outcomeAt === -1 ? 1 : outcomeAt + 1 };
}

function noteLinesOf(body) {
  return entriesOf(body, 0).entries.map((e) => e.raw.slice(2).trim());
}

/**
 * SessionEnd: refresh the file's name from the transcript and, once a name
 * exists and the file is still sitting under its mechanical `<date>-<id8>`
 * name, rename it to `<date>-<slug>.md` (appending `-<id8>` on a slug
 * collision). A session that never got a single note line leaves nothing
 * worth keeping, so the file is deleted instead. Never throws — always
 * returns a result object or null, and a hook can ignore either.
 */
function finalizeSession(root, { sessionId, transcriptPath } = {}) {
  try {
    const id = String(sessionId || '').trim();
    if (!id) return null;
    const dir = sessionsDir(root);
    const file = findBySessionId(dir, id);
    if (!file) return null;

    const text = fs.readFileSync(file, 'utf8');
    const { data, body } = parseFrontmatter(text);
    const notes = noteLinesOf(body);
    if (notes.length === 0 && !data.outcome) {
      fs.unlinkSync(file);
      return { deleted: true, file: path.relative(root, file) };
    }

    const short = id8(id) || '';
    const refreshedName = sessionName(transcriptPath) || data.name || '';
    const dateStr = data.date || isoDate(new Date());
    const base = path.basename(file, '.md');
    const wasIdNamed = base === `${dateStr}-${short}`;

    let targetFile = file;
    if (wasIdNamed && refreshedName) {
      const slugged = slug(refreshedName);
      if (slugged) {
        let candidate = path.join(dir, `${dateStr}-${slugged}.md`);
        if (candidate !== file && fs.existsSync(candidate)) {
          candidate = path.join(dir, `${dateStr}-${slugged}-${short}.md`);
        }
        targetFile = candidate;
      }
    }

    const frontmatter = formatFrontmatter([
      ['name', refreshedName],
      ['session_id', id],
      ['date', dateStr],
      ['branch', data.branch || ''],
      ['outcome', data.outcome || ''],
    ]);
    const bodyLines = body.split('\n');
    const headingIdx = bodyLines.findIndex((l) => /^#\s+/.test(l));
    const newHeading = `# ${refreshedName || short}`;
    if (headingIdx === -1) {
      bodyLines.unshift(newHeading, '');
    } else {
      bodyLines[headingIdx] = newHeading;
    }
    // `body` (from parseFrontmatter) already carries the blank line between
    // the closing fence and the heading, so frontmatter and body concatenate
    // directly — an extra '\n' here would double that blank line.
    fs.writeFileSync(targetFile, `${frontmatter}${bodyLines.join('\n')}`, 'utf8');
    if (targetFile !== file) fs.unlinkSync(file);
    return { renamed: targetFile !== file, deleted: false, file: path.relative(root, targetFile) };
  } catch {
    return null;
  }
}

/**
 * Every session file, newest first (by the `date` frontmatter field, then
 * by mtime when dates tie or are missing). `outcome` is the frontmatter
 * `outcome:` line when present, else the first note line — always a
 * mechanical fallback, never a summary.
 */
function listSessions(root, { limit } = {}) {
  const dir = sessionsDir(root);
  const rows = [];
  for (const name of listMdFiles(dir)) {
    const file = path.join(dir, name);
    let text;
    let stat;
    try {
      text = fs.readFileSync(file, 'utf8');
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    const { data, body } = parseFrontmatter(text);
    const notes = noteLinesOf(body);
    const outcome = (data.outcome && data.outcome.trim()) || notes[0] || '';
    rows.push({
      file: path.relative(root, file),
      name: data.name || '',
      date: data.date || '',
      outcome,
      notes,
      mtimeMs: stat.mtimeMs,
    });
  }
  rows.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    return b.mtimeMs - a.mtimeMs;
  });
  const trimmed = rows.map(({ mtimeMs, ...rest }) => rest);
  return typeof limit === 'number' && Number.isFinite(limit) ? trimmed.slice(0, limit) : trimmed;
}

module.exports = {
  sessionsDir,
  sessionName,
  slug,
  ensureSessionFile,
  finalizeSession,
  listSessions,
  parseNoteEntries,
  // exported for tests only — not part of the file-format contract
  parseFrontmatter,
};
