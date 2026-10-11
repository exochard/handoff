#!/usr/bin/env node
'use strict';
/**
 * Lexical index over a directory of markdown notes — the gateway's reader.
 *
 * handoff does not own the notes. The user keeps them wherever they keep
 * them (an Obsidian vault, a docs/ tree, a memory directory); this module
 * reads that tree and answers "which notes speak to this text, and which
 * line in them". Every answer carries provenance a reader can check:
 * relative path, line number, the note's date. The model is never asked to
 * summarise a note it has not seen; only the note's own line is quoted.
 *
 * Mechanical and dependency-free, like the rest of the core: tokenize.js
 * tokens, inverse document frequency over the tree, a fixed weighting for
 * where a token appears (title, description, heading, body). No model call,
 * so it is safe on every prompt.
 *
 * Configuration, first found wins: HANDOFF_NOTES_DIR, then `notesDir` in
 * the project's .handoff/config.json, then in
 * $XDG_CONFIG_HOME/handoff/config.json (~/.config/handoff/config.json).
 * A project's notesDir comes from the repository, so it is trusted only
 * when it resolves inside the project root, or when the user config lists
 * it (or a parent of it) in `allowedNotesDirs`. Otherwise it is ignored
 * with a stderr note and the user config decides.
 *   HANDOFF_NOTES_DIR      the notes tree. Nothing configured: every reader
 *                          returns nothing and every hook stays silent.
 *   HANDOFF_NOTES_CACHE    where the index cache lives. Default: the
 *                          store directory (~/.local/share/handoff), never
 *                          inside the notes tree, which belongs to the user.
 *
 * A project's own `.handoff/sessions/` is indexed alongside the notes tree
 * (loadCombinedIndex): every note line of a session file (`- [HH:MM] text`)
 * is a note of its own, scored as a description, so the two sources share one
 * idf and one stopword filter and rank against each other honestly.
 *
 * The cache is keyed on the file count and a hash of every path with its
 * mtime and size, so an edited or renamed note invalidates it and an
 * unchanged tree costs one directory walk per prompt. The walk, the bytes
 * read and the cache are bounded (WALK_LIMITS): past a cap the index is
 * built from what was read and marked `partial`.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { tokenize } = require('./tokenize.js');
const sessionNotes = require('./session-notes.js');

const WEIGHTS = { title: 3, description: 2, heading: 1.5, body: 1 };
// Bump when the shape of a cached session index changes: a stale one is
// rebuilt instead of read.
const SESSION_FORMAT = 4;
const BODY_CAP = 3; // repeated body hits stop counting past this
const EXCERPT_MAX = 140;
const TITLE_MAX = 80; // a title is display only; a long one must not crowd out the line
// Confidence looks at the rarest tokens of the prompt only: a long prompt is
// mostly common words, and a note that covers its few distinctive words is
// the note it is about. Calibrated on 77 real prompts (CHANGELOG 3.1.0).
const SIGNAL_TOKENS = 6;
const SKIP_DIRS = new Set(['.git', '.obsidian', '.trash', 'node_modules', '_archive', '.handoff']);
// Index files at the tree root list every note and would match every prompt.
const SKIP_ROOT_FILES = new Set(['MEMORY.md', 'index.md', 'README.md', 'HANDOFF.md']);
// The walk and the index run on every prompt. A notesDir of "/" once took
// 23 to 35 s and 3.8 GB per prompt, and 124 MB of real notes 1.4 GB through
// a 342 MB cache; these caps bound the walk, the bytes read and the cache.
const WALK_LIMITS = Object.freeze({
  maxFiles: 5000,
  maxDepth: 8,
  maxMs: 1500, // one deadline for the walk, the stamp and the build
  maxNoteBytes: 64 * 1024,
  maxTotalBytes: 8 * 1024 * 1024,
  maxCacheBytes: 4 * 1024 * 1024,
  // Session notes are one index note per line, so the file caps above do not
  // bound them: these keep the newest lines of a file and the newest files.
  maxSessionLines: 200,
  maxSessionNotes: 15000, // about 3.9 MB cached, under maxCacheBytes
});

function expandHome(p, base) {
  return path.resolve(base || process.cwd(), p.trim().replace(/^~(?=$|\/)/, os.homedir()));
}

function readConfig(file) {
  try {
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return cfg && typeof cfg === 'object' ? cfg : null;
  } catch {
    return null; // absent or unreadable: not configured here
  }
}

function configuredNotesDir(cfg, base) {
  return cfg && typeof cfg.notesDir === 'string' && cfg.notesDir.trim() ? expandHome(cfg.notesDir, base) : null;
}

function realOrResolved(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isWithin(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/** A project-supplied notesDir is trusted inside the project, or when the
 * user's own config allowlists it. Symlinks are resolved before comparing. */
function projectDirAllowed(dir, root, userCfg) {
  const real = realOrResolved(dir);
  if (isWithin(real, realOrResolved(root))) return true;
  const allowed = userCfg && Array.isArray(userCfg.allowedNotesDirs) ? userCfg.allowedNotesDirs : [];
  return allowed.some((a) => typeof a === 'string' && a.trim() && isWithin(real, realOrResolved(expandHome(a))));
}

/** Order: HANDOFF_NOTES_DIR, the project's .handoff/config.json (when
 * allowed, see projectDirAllowed), then the user's
 * $XDG_CONFIG_HOME/handoff/config.json. Null means the feature is off. */
function notesDir(root) {
  const env = String(process.env.HANDOFF_NOTES_DIR || '').trim();
  if (env) return expandHome(env);
  const xdg = String(process.env.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config');
  const userCfg = readConfig(path.join(xdg, 'handoff', 'config.json'));
  if (root) {
    const projectCfg = path.join(root, '.handoff', 'config.json');
    const fromProject = configuredNotesDir(readConfig(projectCfg), root);
    if (fromProject) {
      if (projectDirAllowed(fromProject, root, userCfg)) return fromProject;
      process.stderr.write(`handoff notes: ignoring notesDir ${fromProject} from ${projectCfg}: `
        + 'it is outside the project and not in allowedNotesDirs of the user config\n');
    }
  }
  return configuredNotesDir(userCfg);
}

/** FNV-1a of the resolved tree path (same algorithm as treeStamp's mix, not
 * crypto — see the cost note above). Two different trees indexed in the
 * same process (a user's notesDir and, since 3.3, a project's
 * `.handoff/sessions`) must not share one cache file: without a per-tree
 * key the second `loadIndex` call would see `cached.dir !== dir`, rebuild,
 * and overwrite the first tree's cache entry, so the two trees would keep
 * evicting each other's cache on every prompt. */
function dirCacheKey(dir, kind) {
  let h = 0x811c9dc5;
  // A session tree is indexed differently from a notes tree, so the same
  // directory read both ways must not share a cache file.
  const s = path.resolve(dir) + (kind ? `\0${kind}` : '');
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}

function cacheFile(dir, kind) {
  const base = String(process.env.HANDOFF_NOTES_CACHE || '').trim()
    || String(process.env.HANDOFF_MEMORY_DIR || '').trim()
    || path.join(os.homedir(), '.local', 'share', 'handoff');
  return path.join(base, `notes-index-${dirCacheKey(dir, kind)}.json`);
}

/** Markdown files under `root`, bounded by `limits` and `late()`. `stopped`
 * names the cap that ended the walk early (files, time); `deep` says a
 * directory past maxDepth was skipped. Symlinked directories are never
 * followed. */
function walk(root, limits, late, newestFirst = false) {
  const files = [];
  let stopped = null;
  let deep = false;
  const visit = (dir, depth) => {
    if (late()) stopped = 'time';
    if (stopped) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // Session files are named for their date: the file cap must drop the oldest.
    if (newestFirst) entries.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    for (const e of entries) {
      if (!stopped && late()) stopped = 'time';
      if (stopped) return;
      if (e.name.startsWith('.') && e.isDirectory()) continue;
      if (SKIP_DIRS.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < limits.maxDepth) visit(p, depth + 1);
        else deep = true;
      } else if (e.isFile() && e.name.endsWith('.md') && !(depth === 0 && SKIP_ROOT_FILES.has(e.name))) {
        if (files.length >= limits.maxFiles) stopped = 'files';
        else files.push(p);
      }
    }
  };
  visit(root, 0);
  return { files, stopped, deep };
}

/** Flat frontmatter: first colon splits; nested keys are read one level deep. */
function readFrontmatter(text) {
  if (!text.startsWith('---\n')) return { data: {}, bodyStart: 0 };
  const end = text.indexOf('\n---', 4);
  if (end === -1) return { data: {}, bodyStart: 0 };
  const data = {};
  for (const line of text.slice(4, end).split('\n')) {
    const m = /^\s*([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!m) continue;
    const v = m[2].trim().replace(/^["']|["']$/g, '');
    if (v && !(m[1] in data)) data[m[1]] = v;
  }
  let bodyStart = text.indexOf('\n', end + 1);
  bodyStart = bodyStart === -1 ? text.length : bodyStart + 1;
  return { data, bodyStart };
}

function noteDate(data, stat) {
  for (const k of ['modified', 'updated', 'last_updated', 'date', 'created']) {
    const v = data[k];
    if (v && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  }
  const m = stat.mtime; // the user's calendar day, not UTC's
  return `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, '0')}-${String(m.getDate()).padStart(2, '0')}`;
}

/** The first `max` bytes of a file (a cut multibyte character decodes as U+FFFD). */
function readHead(file, max, buf) {
  const fd = fs.openSync(file, 'r');
  try {
    const n = fs.readSync(fd, buf, 0, Math.min(max, buf.length), 0);
    return buf.toString('utf8', 0, n);
  } finally {
    fs.closeSync(fd);
  }
}

const SESSION_HEAD_BYTES = 4096; // frontmatter and heading of a session file too long to read whole

/** Newlines in the first `end` bytes of the open file; -1 when the deadline passes first. */
function countNewlines(fd, end, buf, late) {
  let count = 0;
  for (let pos = 0; pos < end;) {
    if (late()) return -1;
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, end - pos), pos);
    if (n <= 0) break;
    for (let i = buf.indexOf(10); i !== -1 && i < n; i = buf.indexOf(10, i + 1)) count++;
    pos += n;
  }
  return count;
}

/**
 * A session file is appended to, so what matters is its end. One that fits in
 * `max` bytes is read whole. A longer one is read as its head (frontmatter,
 * heading) plus its last `max` bytes, never starting inside the frontmatter
 * (whose list items would read as note lines), with the partial first line
 * dropped, and the lines before the tail are counted so that line numbers stay
 * true. The
 * result is `{ text, tail, bytes, cut }`, null for a file too long to count.
 * `cut` says the deadline ended the count.
 */
function readSessionFile(file, size, lim, late, buf, max) {
  const fd = fs.openSync(file, 'r');
  try {
    if (size <= max) {
      const n = fs.readSync(fd, buf, 0, Math.min(max, buf.length), 0);
      return { text: buf.toString('utf8', 0, n), tail: null, bytes: n, cut: false };
    }
    if (size > lim.maxTotalBytes) return null;
    const headN = fs.readSync(fd, buf, 0, Math.min(SESSION_HEAD_BYTES, buf.length), 0);
    let head = buf.toString('utf8', 0, headN);
    const headEnd = head.lastIndexOf('\n');
    if (headEnd !== -1) head = head.slice(0, headEnd + 1);
    // The body starts after the closing `---`; frontmatter that does not close
    // inside the head is taken to run past it.
    const open = head.startsWith('---\n') && head.indexOf('\n---', 4) === -1;
    const bodyAt = open ? headN : Buffer.byteLength(head.slice(0, head.length - sessionNotes.parseFrontmatter(head).body.length));
    const readStart = Math.max(size - max, bodyAt) - 1; // one byte early, to know whether the tail starts on a line
    const n = fs.readSync(fd, buf, 0, Math.min(max + 1, size - readStart), readStart);
    const first = buf[0] === 10 ? 1 : buf.subarray(0, n).indexOf(10) + 1;
    let end = n;
    if (buf[n - 1] !== 10 && fs.fstatSync(fd).size > size) end = buf.subarray(0, n).lastIndexOf(10) + 1; // still being written
    const tailText = first > 0 && end > first ? buf.toString('utf8', first, end) : '';
    const before = countNewlines(fd, readStart + first, buf, late);
    if (before < 0) return { text: head, tail: null, bytes: headN, cut: true };
    return { text: head, tail: { text: tailText, line: before + 1 }, bytes: headN + n, cut: false };
  } finally {
    fs.closeSync(fd);
  }
}

function buildNote(file, dir, text, stat) {
  const { data, bodyStart } = readFrontmatter(text);
  const lines = text.split('\n');
  const bodyLineOffset = text.slice(0, bodyStart).split('\n').length - 1;
  const heading = lines.slice(bodyLineOffset).find((l) => /^#\s+\S/.test(l));
  const title = data.title || data.name || (heading ? heading.replace(/^#\s+/, '') : path.basename(file, '.md'));
  const headings = [];
  const body = [];
  for (let i = bodyLineOffset; i < lines.length; i++) {
    const l = lines[i];
    if (/^#{1,6}\s+\S/.test(l)) headings.push(l.replace(/^#+\s+/, ''));
    else if (/^\s*-\s*\[\[[^\]]+\]\]\s*(—|-|·|$)/.test(l)) continue; // a bare link bullet quotes nothing
    else if (l.trim().length >= 12) body.push({ line: i + 1, text: l.trim() });
  }
  return {
    path: path.relative(dir, file),
    title: String(title),
    description: String(data.description || ''),
    date: noteDate(data, stat),
    titleTokens: tokenize(String(title) + ' ' + path.basename(file, '.md').replace(/[-_]/g, ' ')),
    descTokens: tokenize(String(data.description || '')),
    headingTokens: tokenize(headings.join(' ')),
    bodyLines: body.map((b) => ({ line: b.line, text: b.text.slice(0, EXCERPT_MAX), tokens: tokenize(b.text) })),
  };
}

/**
 * A session file as index notes: one per note line, so a line competes on
 * its own words rather than on the whole file's. The line is the note's
 * whole summary and counts as a description; the session's title is shared
 * by every line of it and would only add noise, so it is display only.
 * `path` is relative to `dir`, the sessions directory. Only the newest
 * `maxLines` notes are kept (a file grows at its end), and `late()` is
 * checked between lines: `cut` says the deadline ended the file early. A
 * file's `outcome:` is a note too, first and inside `maxLines`: /handoff writes
 * it as the session's summary, and a session with an outcome and no lines must
 * stay findable.
 */
function buildSessionNotes(file, dir, text, stat, { maxLines = Infinity, late = () => false, tail = null } = {}) {
  const { data, heading, entries, outcomeLine } = sessionNotes.parseNoteEntries(text, tail);
  const title = String(data.name || heading || path.basename(file, '.md'));
  const date = noteDate(data, stat);
  const rel = path.relative(dir, file);
  const built = [];
  built.cut = false;
  const make = (line, raw) => {
    const tokens = tokenize(raw);
    return {
      path: rel,
      title,
      description: '',
      date,
      titleTokens: [],
      descTokens: tokens,
      headingTokens: [],
      bodyLines: [{ line, text: raw.slice(0, EXCERPT_MAX), tokens }],
    };
  };
  const withOutcome = Boolean(data.outcome && data.outcome.trim()) && maxLines > 0;
  if (withOutcome) built.push(make(outcomeLine, `outcome: ${data.outcome.trim()}`));
  const room = maxLines - (withOutcome ? 1 : 0);
  for (const e of entries.slice(Math.max(0, entries.length - room))) {
    if (late()) { built.cut = true; break; }
    built.push(make(e.line, e.raw));
  }
  return built;
}

/**
 * The cache key: file count plus an FNV-1a hash of every sorted path with
 * its mtime and size, so a rename, an edit and an edit that keeps an old
 * mtime (cp -p, rsync -a) all change it. FNV-1a, not crypto: loading crypto
 * alone costs ~3 ms a prompt. Returns the stats for the build to reuse, and
 * a null stamp when the deadline passed first.
 */
function treeStamp(files, late) {
  const order = files.map((f, i) => i).sort((x, y) => (files[x] < files[y] ? -1 : files[x] > files[y] ? 1 : 0));
  const stats = new Array(files.length).fill(null);
  let h = 0x811c9dc5;
  const mix = (str) => {
    for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193);
    h = Math.imul(h ^ 10, 0x01000193);
  };
  for (const i of order) {
    if (late()) return { stamp: null, stats };
    try {
      stats[i] = fs.statSync(files[i]);
    } catch {
      /* raced away; the count changes next time */
    }
    mix(files[i]);
    if (stats[i]) mix(`${stats[i].mtimeMs}:${stats[i].size}`);
  }
  return { stamp: `${files.length}:${(h >>> 0).toString(16)}`, stats };
}

/** The cached form of a session index: one entry per file, its lines as
 * `[line, excerpt, tokens]`. In memory a line's description tokens and its
 * excerpt's tokens are one array and the empty fields are implied; serialised
 * as they were, every line paid for its tokens twice and for its file's path,
 * title and date, and the cache ceiling came at about 6,700 lines. */
function slimSessionIndex(index) {
  const files = [];
  for (const n of index.notes) {
    let f = files[files.length - 1];
    if (!f || f.path !== n.path) files.push((f = { path: n.path, title: n.title, date: n.date, lines: [] }));
    f.lines.push([n.bodyLines[0].line, n.bodyLines[0].text, n.descTokens]);
  }
  const { notes, ...rest } = index;
  return { ...rest, files };
}

function reviveSessionIndex(cached) {
  cached.notes = [];
  for (const f of cached.files) {
    for (const [line, text, tokens] of f.lines) {
      cached.notes.push({
        path: f.path,
        title: f.title,
        description: '',
        date: f.date,
        titleTokens: [],
        descTokens: tokens,
        headingTokens: [],
        bodyLines: [{ line, text, tokens }],
      });
    }
  }
  delete cached.files;
  return cached;
}

/** The shape reviveSessionIndex and query rely on; a cache file is only a file,
 * and one that is cut, edited or from another build must be rebuilt, not trusted. */
function validSessionCache(c) {
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const isTokens = (t) => Array.isArray(t) && t.every((x) => typeof x === 'string');
  return isObject(c.df) && isObject(c.fileDf) && typeof c.fileCount === 'number' && Array.isArray(c.files)
    && c.files.every((f) => isObject(f) && typeof f.path === 'string' && typeof f.title === 'string' && typeof f.date === 'string'
      && Array.isArray(f.lines)
      && f.lines.every((l) => Array.isArray(l) && typeof l[0] === 'number' && typeof l[1] === 'string' && isTokens(l[2])));
}

function readCache(cf, dir, stamp, maxBytes, format, valid) {
  try {
    if (fs.statSync(cf).size > maxBytes) return null;
    const cached = JSON.parse(fs.readFileSync(cf, 'utf8'));
    if (cached && cached.dir === dir && cached.stamp === stamp && (Array.isArray(cached.notes) || Array.isArray(cached.files))
      && (format === undefined || cached.format === format) && (!valid || valid(cached))) return cached;
  } catch {
    /* absent or unreadable: rebuild */
  }
  return null;
}

/**
 * Load the index for `dir`, from cache when the tree has not changed.
 * One deadline covers the walk, the stamp and the build. A time-capped
 * index is partial in a different way on every run, so it is neither
 * stamped nor cached; a file- or byte-capped one is the same every run and
 * is. `limits` overrides WALK_LIMITS and `clock` Date.now (tests).
 * `kind: 'sessions'` reads `dir` as a session-notes directory.
 */
function loadIndex(dir, { limits = {}, clock = Date.now, kind = null } = {}) {
  if (!dir || !fs.existsSync(dir)) return null;
  const lim = { ...WALK_LIMITS, ...limits };
  const deadline = clock() + lim.maxMs;
  const late = () => clock() > deadline;
  const walked = walk(dir, lim, late, kind === 'sessions');
  const { files, deep } = walked;
  // Session files are named for their date: newest first, so a cap on the
  // whole index drops the oldest.
  if (kind === 'sessions') files.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  let stopped = walked.stopped;
  const { stamp, stats } = stopped === 'time' ? { stamp: null, stats: [] } : treeStamp(files, late);
  if (!stamp) stopped = 'time';
  const cf = cacheFile(dir, kind);
  const sessions = kind === 'sessions';
  const cached = stamp ? readCache(cf, dir, stamp, lim.maxCacheBytes, sessions ? SESSION_FORMAT : undefined, sessions ? validSessionCache : undefined) : null;
  if (cached) {
    if (!sessions) return cached;
    try {
      return reviveSessionIndex(cached);
    } catch {
      /* not the shape it claims: rebuild */
    }
  }

  const notes = [];
  const buf = Buffer.allocUnsafe(lim.maxNoteBytes + 1);
  let bytes = 0;
  for (let i = 0; i < files.length && stopped !== 'time'; i++) {
    if (late()) { stopped = 'time'; break; }
    if (bytes >= lim.maxTotalBytes) { stopped = stopped || 'bytes'; break; }
    if (kind === 'sessions' && notes.length >= lim.maxSessionNotes) { stopped = stopped || 'notes'; break; }
    if (!stats[i]) continue;
    try {
      const max = Math.min(lim.maxNoteBytes, lim.maxTotalBytes - bytes);
      if (kind === 'sessions') {
        const read = readSessionFile(files[i], stats[i].size, lim, late, buf, max);
        if (!read) continue;
        bytes += read.bytes;
        if (read.cut) { stopped = 'time'; break; }
        const built = buildSessionNotes(files[i], dir, read.text, stats[i], {
          maxLines: Math.min(lim.maxSessionLines, lim.maxSessionNotes - notes.length),
          late,
          tail: read.tail,
        });
        for (const n of built) notes.push(n);
        if (built.cut) stopped = 'time';
      } else {
        const text = readHead(files[i], max, buf);
        bytes += Buffer.byteLength(text);
        notes.push(buildNote(files[i], dir, text, stats[i]));
      }
    } catch {
      /* unreadable note: skip, never fail the hook */
    }
  }
  const partial = Boolean(stopped);
  if (stopped || deep) {
    const why = { files: `the ${lim.maxFiles}-file cap`, time: `the ${lim.maxMs} ms cap`, bytes: `the ${lim.maxTotalBytes}-byte cap`, notes: `the ${lim.maxSessionNotes}-note cap` }[stopped]
      || `depth ${lim.maxDepth}`;
    process.stderr.write(`handoff notes: indexing ${dir} stopped at ${why}; `
      + `${partial ? 'the index is partial' : 'deeper directories were skipped'} (${notes.length} notes)\n`);
  }
  const df = {};
  const tokensOf = (n) => {
    const seen = new Set([...n.titleTokens, ...n.descTokens, ...n.headingTokens]);
    for (const b of n.bodyLines) for (const t of b.tokens) seen.add(t);
    return seen;
  };
  for (const n of notes) for (const t of tokensOf(n)) df[t] = (df[t] || 0) + 1;
  const index = { dir, stamp: stopped === 'time' ? null : stamp, partial, builtAt: new Date().toISOString(), notes, df };
  if (kind === 'sessions') {
    // Merged with a notes tree, a session file counts as one document however
    // many lines it has: `fileDf` and `fileCount` are that view of `df`.
    const byFile = new Map();
    for (const n of notes) {
      const seen = byFile.get(n.path) || new Set();
      for (const t of tokensOf(n)) seen.add(t);
      byFile.set(n.path, seen);
    }
    const fileDf = {};
    for (const seen of byFile.values()) for (const t of seen) fileDf[t] = (fileDf[t] || 0) + 1;
    Object.assign(index, { format: SESSION_FORMAT, fileDf, fileCount: byFile.size });
  }
  if (index.stamp) {
    try {
      const json = JSON.stringify(kind === 'sessions' ? slimSessionIndex(index) : index);
      if (Buffer.byteLength(json) <= lim.maxCacheBytes) {
        fs.mkdirSync(path.dirname(cf), { recursive: true });
        fs.writeFileSync(cf, json);
      }
    } catch {
      /* cache is a convenience */
    }
  }
  return index;
}

/**
 * The project's `.handoff/sessions` when it may be read, else null. The
 * directory belongs to the repository, so a clone can carry a symlink there
 * (or for `.handoff` itself) that points at any directory of markdown on the
 * machine. Neither may be a symlink, and the real path must stay inside the
 * project root. Absent counts as null.
 */
function safeSessionsDir(root) {
  if (!root) return null;
  const dir = sessionNotes.sessionsDir(root);
  try {
    for (const p of [path.join(root, '.handoff'), dir]) if (fs.lstatSync(p).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  return isWithin(realOrResolved(dir), realOrResolved(root)) ? dir : null;
}

/** True for a hit that came from the project's session notes. */
function fromSessions(index, hit) {
  return Boolean(index.sessionsPrefix) && hit.path.startsWith(index.sessionsPrefix + path.sep);
}

/**
 * One index over the notes tree and a project's session notes, for a single
 * query. `dir` is the notes directory (or null) and `root` the project root
 * whose `.handoff/sessions` is added (or null); either side may be absent.
 * Each side keeps its own cache. `docCount` and `df` are the sums over both
 * sides, so idf and the stopword filter cover everything the query can
 * return. A session file counts as one document and a token once per file,
 * however many lines it has, so a long session repeating a note's words
 * cannot thin out idf. The stopword cut is the notes tree's own counts
 * (`cutDf`, `cutCount`), so no amount of session notes can make a word a
 * stopword. A project with session notes alone has no notes tree to be
 * drowned out, and keeps per-line counts for both.
 * Session hits carry their path relative to the project root,
 * `.handoff/sessions/<file>`; `sessionsPrefix` names that prefix. Null when
 * neither side has an index.
 */
function loadCombinedIndex({ dir = null, root = null, limits, clock } = {}) {
  const opts = { limits, clock };
  const main = dir ? loadIndex(dir, opts) : null;
  const sessionsDir = safeSessionsDir(root);
  const sess = sessionsDir ? loadIndex(sessionsDir, { ...opts, kind: 'sessions' }) : null;
  if (!main && !sess) return null;
  if (!sess) return main;
  const prefix = path.relative(root, sessionsDir);
  const sessNotes = sess.notes.map((n) => ({ ...n, path: path.join(prefix, n.path) }));
  if (!main) return { ...sess, notes: sessNotes, sessionsPrefix: prefix };
  const df = { ...main.df };
  for (const [t, c] of Object.entries(sess.fileDf)) df[t] = (df[t] || 0) + c;
  return {
    dir: main.dir,
    stamp: null,
    partial: Boolean(main.partial || sess.partial),
    builtAt: new Date().toISOString(),
    notes: main.notes.concat(sessNotes),
    docCount: (main.docCount || main.notes.length) + sess.fileCount,
    df,
    // The stopword cut is the notes tree's alone, unless the tree is empty.
    ...(main.notes.length ? { cutDf: main.df, cutCount: main.docCount || main.notes.length } : {}),
    sessionsPrefix: prefix,
  };
}

/** Documents the df counts are out of: `docCount` when the index says, else its notes. */
function docCountOf(index) {
  return index.docCount || index.notes.length;
}

function idf(index, token) {
  const n = docCountOf(index) || 1;
  const d = index.df[token] || 0;
  return Math.log(1 + n / (1 + d));
}

/**
 * Score every note against `text`. Returns notes sorted by score with the
 * best body line as the excerpt, plus `confidence`: the share of the query's
 * idf weight the best-covering returned note matched (0..1), and `matched`:
 * distinct query tokens found in that note. A token counts toward both only
 * when it is in the title, description or a heading, or in the single best
 * body line; tokens spread over other lines add to `score` alone. Callers decide thresholds; this only measures.
 */
function query(index, text, { limit = 5 } = {}) {
  if (!index || !index.notes.length) return { hits: [], confidence: 0, matched: 0, queryTokens: [] };
  // A token in more than half the notes says nothing about which note; it
  // is a stopword of this corpus, whatever the language. With a notes tree
  // behind the index the cut is the tree's own (`cutDf` out of `cutCount`), so
  // session notes cannot make a word a stopword; idf still weighs over all.
  const cutDf = index.cutDf || index.df;
  const cutN = index.cutCount || docCountOf(index);
  const qt = tokenize(text).filter((t) => t.length >= 3 && (index.df[t] || 0) > 0 && (cutDf[t] || 0) / cutN <= 0.5);
  if (!qt.length) return { hits: [], confidence: 0, matched: 0, queryTokens: [] };
  const weights = Object.fromEntries(qt.map((t) => [t, idf(index, t)]));
  const signal = [...qt].sort((a, b) => weights[b] - weights[a]).slice(0, SIGNAL_TOKENS);
  const signalSet = new Set(signal);
  const total = signal.reduce((s, t) => s + weights[t], 0) || 1;
  const hits = [];
  for (const n of index.notes) {
    let score = 0;
    const matched = new Set();
    const tt = new Set(n.titleTokens);
    const dt = new Set(n.descTokens);
    const ht = new Set(n.headingTokens);
    let best = null;
    let bestOverlap = 0;
    const bodyHits = {};
    for (const b of n.bodyLines) {
      let overlap = 0;
      for (const t of qt) if (b.tokens.includes(t)) { overlap += weights[t]; bodyHits[t] = (bodyHits[t] || 0) + 1; }
      if (overlap > bestOverlap) { bestOverlap = overlap; best = b; }
    }
    // Only the best line's tokens count toward coverage; tokens scattered over
    // other lines score but do not cover.
    if (best) for (const t of qt) if (best.tokens.includes(t)) matched.add(t);
    // A token counts once per note, at the best field it is in: a common word
    // in the title, description and heading of one note must not outscore a
    // note that matches two different words. Body counts only for a token in
    // no other field.
    for (const t of qt) {
      const w = weights[t];
      const field = Math.max(tt.has(t) ? WEIGHTS.title : 0, dt.has(t) ? WEIGHTS.description : 0, ht.has(t) ? WEIGHTS.heading : 0);
      if (field) { score += field * w; matched.add(t); }
      else if (bodyHits[t]) score += WEIGHTS.body * w * Math.min(bodyHits[t], BODY_CAP) / BODY_CAP;
    }
    if (score <= 0) continue;
    const matchedWeight = [...matched].filter((t) => signalSet.has(t)).reduce((s, t) => s + weights[t], 0);
    hits.push({
      path: n.path,
      title: n.title,
      date: n.date,
      score,
      coverage: matchedWeight / total,
      matched: [...matched].filter((t) => signalSet.has(t)).length,
      excerpt: best ? best.text : n.description.slice(0, EXCERPT_MAX),
      line: best ? best.line : 1,
    });
  }
  hits.sort((a, b) => b.score - a.score);
  const shown = hits.slice(0, limit);
  // Confidence is how well the prompt is covered by the best note returned,
  // not by whichever ranks first: a line matching two rare words can outscore
  // a note that covers every word, and must not hide it. Sorted by score, so a
  // tie in coverage goes to the higher-scoring note.
  let top = null;
  for (const h of shown) if (!top || h.coverage > top.coverage) top = h;
  return {
    hits: shown,
    confidence: top ? Math.min(1, top.coverage) : 0,
    matched: top ? top.matched : 0,
    queryTokens: qt,
  };
}

/**
 * One line per hit, provenance last, within `budget` characters total.
 * With `fence` set, the hit lines sit between `<<<fence TOKEN` and
 * `>>>fence TOKEN` lines, TOKEN random per call: note text is data, and a
 * note cannot guess the token to close the block early.
 */
function formatHits(hits, { budget = 600, heading = '[handoff:recall]', fence = null } = {}) {
  const token = fence ? require('crypto').randomBytes(6).toString('hex') : '';
  const open = fence ? `<<<${fence} ${token}` : null;
  const close = fence ? `>>>${fence} ${token}` : null;
  const lines = open ? [heading, open] : [heading];
  const head = lines.length;
  let used = heading.length + (open ? open.length + close.length + 2 : 0);
  for (const h of hits) {
    const line = `- ${String(h.title).slice(0, TITLE_MAX)}: ${h.excerpt} · ${h.path}:${h.line} · ${h.date}`.replace(/[\r\n]+/g, ' ');
    // A line that does not fit is skipped, not the end of the list: a shorter
    // one further down may.
    if (used + line.length + 1 > budget) continue;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === head) return '';
  if (close) lines.push(close);
  return lines.join('\n');
}

module.exports = { notesDir, loadIndex, loadCombinedIndex, safeSessionsDir, fromSessions, query, formatHits, readFrontmatter, cacheFile, WEIGHTS, WALK_LIMITS };
