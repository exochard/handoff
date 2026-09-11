#!/usr/bin/env node
'use strict';

/**
 * Importer: seed the memory store from what already exists — a project's
 * HANDOFF.md (frontmatter digest + prose sections) and Claude Code's
 * per-project memory files (~/.claude/projects/<encoded>/memory/*.md).
 *
 * Mappings (all mechanical, no judgment):
 *   HANDOFF.md frontmatter + Current State  -> one episode (goal, outcome,
 *     source 'manual', digest capped at 1500 chars)
 *   "Decisions Made" bullets                -> facts (kind 'decision')
 *   "What NOT to Retry" bullets             -> patterns (kind 'avoid',
 *     fingerprint = content hash — the import-time analog of the
 *     normalized tool+shape+error-class fingerprint)
 *   Claude memory/*.md files                -> global facts (project NULL),
 *     subject = the file's `name:`, content = description + body. The
 *     directory name is a lossy encoding of the original path (Claude Code
 *     replaces every non-alphanumeric with '-'), so it is not trustworthy
 *     enough to use as a project label; global scope is the honest choice.
 *     MEMORY.md index files are skipped — importing them would duplicate
 *     the individual memory files they link to.
 *   Markdown vaults (the owner's ~/Brain by default; --brain [dir]) -> global
 *     facts with provenance subject 'brain:<vault-relative-path>' (extension
 *     dropped), so a note can be superseded or forgotten cleanly by that
 *     exact subject. The whole file body is the content — the vault is the
 *     source of truth, nothing is summarized. A missing directory is a clean
 *     skip message, not an error.
 *
 * Idempotency is content-hash dedupe: re-running imports nothing already
 * present with identical content (including tombstoned facts — an import
 * never resurrects something you asked to forget). A subject whose content
 * CHANGED is not a duplicate: recording it supersedes the old fact through
 * the normal capture path.
 *
 * --dry-run plans against the existing store (read-only) and writes
 * nothing; when no store exists yet it plans against an empty one. It must
 * never create store files.
 *
 * Source scoping: with no source flags the run imports every default it
 * can find (cwd HANDOFF.md + ~/.claude/projects). Any source flag narrows
 * the run to exactly the named sources — `--brain [dir]` alone imports
 * only the vault (defaulting to ~/Brain), never the ambient corpora.
 *
 * Usage: node memory/migrate.js [--dry-run] [--handoff <path>]
 *          [--claude-projects <dir>] [--brain [dir]] [--dir <storeDir>]
 *          [--backend <name>]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const { openStore } = require('./store.js');
const capture = require('./capture.js');

const HOOKS_LIB = path.join(__dirname, '..', 'hooks', 'scripts', 'lib');
const { parseFrontmatter } = require(path.join(HOOKS_LIB, 'frontmatter.js'));
const { parseSections, findSection } = require(path.join(HOOKS_LIB, 'sections.js'));

const DIGEST_CAP = 1500;
const CONTENT_CAP = 2000;
const IMPORT_CONFIDENCE = 0.7; // imported, not self-attested in-session

function contentHash(text) {
  return crypto
    .createHash('sha1')
    .update(String(text).trim().toLowerCase().replace(/\s+/g, ' '))
    .digest('hex');
}

function cap(text, max) {
  const flat = String(text || '').trim();
  return flat.length <= max ? flat : flat.slice(0, max) + '…';
}

function normalizeBullet(line) {
  return line.replace(/^[-*]\s+/, '').replace(/\s+/g, ' ').trim();
}

function bulletsFrom(content) {
  if (typeof content !== 'string' || content.trim() === '') return [];
  return content
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[-*]\s+/.test(l))
    .map(normalizeBullet)
    .filter((b) => b.length > 0);
}

/**
 * Deterministic subject: the bullet's first sentence in full (so a later
 * edit to the same sentence supersedes instead of forking a new subject);
 * bullets without sentence-ending punctuation get a hard cap.
 */
function subjectFromBullet(bullet) {
  const sentenceEnd = bullet.search(/[.!?](\s|$)/);
  if (sentenceEnd > 0) return bullet.slice(0, sentenceEnd + 1);
  return cap(bullet, 120);
}

/**
 * Parse a Claude per-project memory file: a --- frontmatter block carrying
 * at least `name:` (and usually `description:`), then markdown body. Only
 * those two keys are read; the nested `metadata:` block is ignored.
 */
function parseMemoryFile(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('---\n')) return null;
  const closing = raw.indexOf('\n---', 4);
  if (closing === -1) return null;
  const block = raw.slice(4, closing);
  const bodyStart = raw.indexOf('\n', closing + 1);
  const body = bodyStart === -1 ? '' : raw.slice(bodyStart + 1).trim();
  const fields = {};
  for (const line of block.split('\n')) {
    const sep = line.indexOf(':');
    if (sep === -1) continue;
    const key = line.slice(0, sep).trim();
    let value = line.slice(sep + 1).trim();
    if (
      value.length >= 2 &&
      ((value[0] === '"' && value[value.length - 1] === '"') ||
        (value[0] === "'" && value[value.length - 1] === "'"))
    ) {
      value = value.slice(1, -1);
    }
    fields[key] = value;
  }
  return { name: fields.name || '', description: fields.description || '', body };
}

function storeExists(dir) {
  return (
    fs.existsSync(path.join(dir, 'memory.db')) ||
    fs.existsSync(path.join(dir, 'memory.jsonl'))
  );
}

// --- planning: pure reads (store may be null = assume empty) ---

function planHandoff(store, handoffPath, now) {
  const planned = { episode: null, facts: [], patterns: [], skipped: 0 };
  let raw;
  try {
    raw = fs.readFileSync(handoffPath, 'utf8');
  } catch {
    planned.error = `unreadable: ${handoffPath}`;
    return planned;
  }
  const { ok, data, body } = parseFrontmatter(raw);
  if (!ok || !data || typeof data.goal !== 'string' || data.goal.trim() === '') {
    planned.error = 'no v2 frontmatter digest (or no goal) — nothing to import';
    return planned;
  }

  const projectRoot = path.dirname(path.resolve(handoffPath));
  const project = (data.project || path.basename(projectRoot)).trim();
  const stamp = Number.isNaN(Date.parse(data.last_updated)) ? now : data.last_updated;
  const sections = parseSections(typeof body === 'string' ? body : '');

  const currentState = findSection(sections, 'Current State');
  const digest = cap(
    [data.next_step ? `Next step: ${data.next_step}` : '', currentState]
      .filter(Boolean)
      .join('\n\n'),
    DIGEST_CAP
  );

  const episodeKey = { project, goal: data.goal.trim(), digest };
  const duplicate = store
    ? store.findEpisodes({ project, goal: data.goal.trim() })
        .some((ep) => ep.digest === episodeKey.digest)
    : false;
  if (duplicate) {
    planned.skipped += 1;
  } else {
    planned.episode = {
      project,
      project_path: projectRoot,
      branch: data.branch || null,
      started_at: stamp,
      ended_at: stamp,
      goal: data.goal.trim(),
      outcome: data.status || null,
      digest,
      source: 'manual',
    };
  }

  for (const bullet of bulletsFrom(findSection(sections, 'Decisions Made'))) {
    const subject = subjectFromBullet(bullet);
    const existing = store ? store.findFacts({ subject, project }) : [];
    if (existing.some((f) => f.content === bullet)) {
      planned.skipped += 1;
      continue;
    }
    planned.facts.push({ kind: 'decision', subject, content: bullet, project });
  }

  for (const bullet of bulletsFrom(findSection(sections, 'What NOT to Retry'))) {
    const fingerprint = `handoff-md:${contentHash(bullet)}`;
    const existing = store ? store.getPatternByFingerprint(fingerprint) : null;
    if (existing) {
      planned.skipped += 1;
      continue;
    }
    planned.patterns.push({ fingerprint, kind: 'avoid', content: bullet, project });
  }

  return planned;
}

function planClaudeMemory(store, projectsDir) {
  const planned = { facts: [], skipped: 0, files: 0 };
  let dirs = [];
  try {
    dirs = fs.readdirSync(projectsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return planned; // absent ~/.claude/projects is a normal no-op
  }

  for (const dirName of dirs) {
    const memoryDir = path.join(projectsDir, dirName, 'memory');
    let files = [];
    try {
      files = fs.readdirSync(memoryDir).filter((f) => f.endsWith('.md'));
    } catch {
      continue; // project without a memory dir
    }
    for (const file of files) {
      if (file === 'MEMORY.md') continue; // link index — duplicating it would double-import
      planned.files += 1;
      const parsed = parseMemoryFile(fs.readFileSync(path.join(memoryDir, file), 'utf8'));
      if (!parsed || !parsed.name) {
        planned.skipped += 1;
        continue;
      }
      const content = cap(
        [parsed.description, parsed.body].filter(Boolean).join('\n\n'),
        CONTENT_CAP
      );
      if (content === '') {
        planned.skipped += 1;
        continue;
      }
      const existing = store ? store.findFacts({ subject: parsed.name, project: null }) : [];
      if (existing.some((f) => f.content === content)) {
        planned.skipped += 1;
        continue;
      }
      planned.facts.push({ kind: 'fact', subject: parsed.name, content, project: null });
    }
  }
  return planned;
}

function walkMarkdownFiles(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdownFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Import a markdown vault (the owner's ~/Brain by default) as global facts.
 * Provenance subject is 'brain:<vault-relative-path>' (extension dropped)
 * so a note can be superseded or forgotten cleanly by that exact subject.
 * The whole file body is the content (capped) — the vault IS the source of
 * truth, nothing is summarized. A missing directory is a clean skip, not
 * an error: an import source that was never there imports nothing.
 */
function planBrain(store, brainDir) {
  const planned = { facts: [], skipped: 0, files: 0 };
  if (!fs.existsSync(brainDir)) {
    planned.missing = true;
    return planned;
  }
  for (const file of walkMarkdownFiles(brainDir)) {
    planned.files += 1;
    const rel = path.relative(brainDir, file).replace(/\\/g, '/').replace(/\.md$/, '');
    const subject = `brain:${rel}`;
    const content = cap(fs.readFileSync(file, 'utf8'), CONTENT_CAP);
    if (content.trim() === '') {
      planned.skipped += 1;
      continue;
    }
    const existing = store ? store.findFacts({ subject, project: null }) : [];
    if (existing.some((f) => f.content === content)) {
      planned.skipped += 1;
      continue;
    }
    planned.facts.push({ kind: 'fact', subject, content, project: null });
  }
  return planned;
}

// --- apply: writes (skipped entirely under dryRun) ---

function runImport({ store, handoffPath = null, claudeProjectsDir = null, brainDir = null, now = new Date().toISOString(), dryRun = false } = {}) {
  const report = {
    dryRun,
    episodes: 0,
    facts: 0,
    patterns: 0,
    skipped: 0,
    errors: [],
  };

  const handoff = handoffPath ? planHandoff(store, handoffPath, now) : null;
  const claude = claudeProjectsDir ? planClaudeMemory(store, claudeProjectsDir) : null;
  const brain = brainDir ? planBrain(store, brainDir) : null;

  if (handoff) {
    if (handoff.error) report.errors.push(`HANDOFF.md: ${handoff.error}`);
    report.skipped += handoff.skipped;
  }
  if (claude) report.skipped += claude.skipped;
  if (brain) {
    report.skipped += brain.skipped;
    if (brain.missing) report.errors.push(`brain: directory not found: ${brainDir} (skipped)`);
  }

  if (dryRun) {
    report.episodes = handoff && handoff.episode ? 1 : 0;
    report.facts = (handoff ? handoff.facts.length : 0)
      + (claude ? claude.facts.length : 0)
      + (brain ? brain.facts.length : 0);
    report.patterns = handoff ? handoff.patterns.length : 0;
    return report;
  }

  // Bulk writes: without a batch bracket, every recorded fact re-pays the
  // backend's per-write durability cost (jsonl re-serializes the whole
  // token index; sqlite autocommits) — an O(N^2) import that measured as a
  // hang on a ~1450-fact ~/.claude/projects corpus. Link seeding is
  // deferred the same way: per-fact seeding re-tokenizes the corpus per
  // write; links.seedForBatch seeds all rows against the final corpus in
  // one pass (same strengths as per-row seeding; see links.js).
  const links = require('./links.js');
  const seededRows = [];
  const canBatch = store && typeof store.beginBatch === 'function';
  if (canBatch) store.beginBatch();
  let batchFailed = false;
  try {
    if (handoff && handoff.episode) {
      store.insertEpisode(handoff.episode);
      report.episodes = 1;
    }
    for (const f of [
      ...(handoff ? handoff.facts : []),
      ...(claude ? claude.facts : []),
      ...(brain ? brain.facts : []),
    ]) {
      const { fact } = capture.recordFact(store, {
        kind: f.kind,
        subject: f.subject,
        content: f.content,
        project: f.project,
        confidence: IMPORT_CONFIDENCE,
        now,
        seedLinks: false,
      });
      seededRows.push({ kind: 'fact', row: fact });
      report.facts += 1;
    }
    for (const p of handoff ? handoff.patterns : []) {
      store.insertPattern({
        project: p.project,
        fingerprint: p.fingerprint,
        kind: p.kind,
        content: p.content,
        success_count: 0,
        fail_count: 1,
        last_seen_at: now,
        confidence: 0,
      });
      report.patterns += 1;
    }
    try {
      links.seedForBatch(store, seededRows, now);
    } catch (err) {
      // Best-effort by contract: a link failure never breaks the import.
      report.errors.push(`link seeding: ${err.message}`);
    }
  } catch (err) {
    batchFailed = true;
    throw err;
  } finally {
    if (canBatch) store.endBatch({ failed: batchFailed });
  }
  return report;
}

function parseArgs(argv) {
  const opts = { dryRun: false, handoff: null, claudeProjects: null, brain: null, dir: null, backend: null };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--handoff') opts.handoff = argv[++i];
    else if (arg === '--claude-projects') opts.claudeProjects = argv[++i];
    else if (arg === '--brain') {
      // `--brain` alone imports the default ~/Brain vault; `--brain <dir>`
      // imports an explicit directory.
      opts.brain = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : path.join(os.homedir(), 'Brain');
    }
    else if (arg === '--dir') opts.dir = argv[++i];
    else if (arg === '--backend') opts.backend = argv[++i];
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv);
  // Source scoping: any explicit source flag (--handoff / --claude-projects /
  // --brain) narrows the run to exactly the given sources. With no source
  // flags at all, the run imports the defaults it can find: the cwd's
  // HANDOFF.md and ~/.claude/projects. The brain vault is always an
  // explicit opt-in — `--brain` alone means "the vault only".
  const anySource = Boolean(opts.handoff || opts.claudeProjects || opts.brain);
  const handoffPath = opts.handoff || (anySource ? null : path.join(process.cwd(), 'HANDOFF.md'));
  const claudeProjects = opts.claudeProjects
    || (anySource ? null : path.join(os.homedir(), '.claude', 'projects'));

  // Dry-run against a not-yet-existing store must not create it.
  let store = null;
  if (!opts.dryRun || storeExists(path.resolve(opts.dir || process.env.HANDOFF_MEMORY_DIR || path.join(os.homedir(), '.local', 'share', 'handoff')))) {
    store = openStore({ dir: opts.dir, backend: opts.backend });
  }

  const report = runImport({
    store,
    handoffPath: handoffPath && fs.existsSync(handoffPath) ? handoffPath : null,
    claudeProjectsDir: claudeProjects,
    brainDir: opts.brain,
    dryRun: opts.dryRun,
  });
  console.log(JSON.stringify(report, null, 2));
  if (store) store.close();
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`migrate: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { runImport, planHandoff, planClaudeMemory, planBrain, parseMemoryFile, contentHash };
