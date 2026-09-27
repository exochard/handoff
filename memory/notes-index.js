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

const WEIGHTS = { title: 3, description: 2, heading: 1.5, body: 1 };
const BODY_CAP = 3; // repeated body hits stop counting past this
const EXCERPT_MAX = 140;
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
function dirCacheKey(dir) {
  let h = 0x811c9dc5;
  const s = path.resolve(dir);
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}

function cacheFile(dir) {
  const base = String(process.env.HANDOFF_NOTES_CACHE || '').trim()
    || String(process.env.HANDOFF_MEMORY_DIR || '').trim()
    || path.join(os.homedir(), '.local', 'share', 'handoff');
  return path.join(base, `notes-index-${dirCacheKey(dir)}.json`);
}

/** Markdown files under `root`, bounded by `limits` and `late()`. `stopped`
 * names the cap that ended the walk early (files, time); `deep` says a
 * directory past maxDepth was skipped. Symlinked directories are never
 * followed. */
function walk(root, limits, late) {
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

function readCache(cf, dir, stamp, maxBytes) {
  try {
    if (fs.statSync(cf).size > maxBytes) return null;
    const cached = JSON.parse(fs.readFileSync(cf, 'utf8'));
    if (cached && cached.dir === dir && cached.stamp === stamp && Array.isArray(cached.notes)) return cached;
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
 */
function loadIndex(dir, { limits = {}, clock = Date.now } = {}) {
  if (!dir || !fs.existsSync(dir)) return null;
  const lim = { ...WALK_LIMITS, ...limits };
  const deadline = clock() + lim.maxMs;
  const late = () => clock() > deadline;
  const walked = walk(dir, lim, late);
  const { files, deep } = walked;
  let stopped = walked.stopped;
  const { stamp, stats } = stopped === 'time' ? { stamp: null, stats: [] } : treeStamp(files, late);
  if (!stamp) stopped = 'time';
  const cf = cacheFile(dir);
  const cached = stamp ? readCache(cf, dir, stamp, lim.maxCacheBytes) : null;
  if (cached) return cached;

  const notes = [];
  const buf = Buffer.allocUnsafe(lim.maxNoteBytes);
  let bytes = 0;
  for (let i = 0; i < files.length && stopped !== 'time'; i++) {
    if (late()) { stopped = 'time'; break; }
    if (bytes >= lim.maxTotalBytes) { stopped = stopped || 'bytes'; break; }
    if (!stats[i]) continue;
    try {
      const text = readHead(files[i], Math.min(lim.maxNoteBytes, lim.maxTotalBytes - bytes), buf);
      bytes += Buffer.byteLength(text);
      notes.push(buildNote(files[i], dir, text, stats[i]));
    } catch {
      /* unreadable note: skip, never fail the hook */
    }
  }
  const partial = Boolean(stopped);
  if (stopped || deep) {
    const why = { files: `the ${lim.maxFiles}-file cap`, time: `the ${lim.maxMs} ms cap`, bytes: `the ${lim.maxTotalBytes}-byte cap` }[stopped]
      || `depth ${lim.maxDepth}`;
    process.stderr.write(`handoff notes: indexing ${dir} stopped at ${why}; `
      + `${partial ? 'the index is partial' : 'deeper directories were skipped'} (${notes.length} notes)\n`);
  }
  const df = {};
  for (const n of notes) {
    const seen = new Set([...n.titleTokens, ...n.descTokens, ...n.headingTokens]);
    for (const b of n.bodyLines) for (const t of b.tokens) seen.add(t);
    for (const t of seen) df[t] = (df[t] || 0) + 1;
  }
  const index = { dir, stamp: stopped === 'time' ? null : stamp, partial, builtAt: new Date().toISOString(), notes, df };
  if (index.stamp) {
    try {
      const json = JSON.stringify(index);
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

function idf(index, token) {
  const n = index.notes.length || 1;
  const d = index.df[token] || 0;
  return Math.log(1 + n / (1 + d));
}

/**
 * Score every note against `text`. Returns notes sorted by score with the
 * best body line as the excerpt, plus `confidence`: the share of the query's
 * idf weight the top note matched (0..1), and `matched`: distinct query
 * tokens found in it. Callers decide thresholds; this only measures.
 */
function query(index, text, { limit = 5 } = {}) {
  if (!index || !index.notes.length) return { hits: [], confidence: 0, matched: 0, queryTokens: [] };
  // A token in more than half the notes says nothing about which note; it
  // is a stopword of this corpus, whatever the language.
  const n = index.notes.length;
  const qt = tokenize(text).filter((t) => t.length >= 3 && (index.df[t] || 0) > 0 && index.df[t] / n <= 0.5);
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
    for (const t of qt) {
      const w = weights[t];
      if (tt.has(t)) { score += WEIGHTS.title * w; matched.add(t); }
      if (dt.has(t)) { score += WEIGHTS.description * w; matched.add(t); }
      if (ht.has(t)) { score += WEIGHTS.heading * w; matched.add(t); }
    }
    let best = null;
    let bestOverlap = 0;
    const bodyHits = {};
    for (const b of n.bodyLines) {
      let overlap = 0;
      for (const t of qt) if (b.tokens.includes(t)) { overlap += weights[t]; bodyHits[t] = (bodyHits[t] || 0) + 1; matched.add(t); }
      if (overlap > bestOverlap) { bestOverlap = overlap; best = b; }
    }
    for (const t of Object.keys(bodyHits)) score += WEIGHTS.body * weights[t] * Math.min(bodyHits[t], BODY_CAP) / BODY_CAP;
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
  const top = hits[0];
  return {
    hits: hits.slice(0, limit),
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
    const line = `- ${h.title}: ${h.excerpt} · ${h.path}:${h.line} · ${h.date}`.replace(/[\r\n]+/g, ' ');
    if (used + line.length + 1 > budget) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (lines.length === head) return '';
  if (close) lines.push(close);
  return lines.join('\n');
}

module.exports = { notesDir, loadIndex, query, formatHits, readFrontmatter, cacheFile, WEIGHTS, WALK_LIMITS };
