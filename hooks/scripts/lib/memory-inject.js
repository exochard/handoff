#!/usr/bin/env node
'use strict';

/**
 * Memory recall injection for the hook layer — the push half of handoff
 * v3's promise: memory that ACTS at the decision point instead of waiting
 * to be searched. SessionStart (including source=compact re-grounding) calls
 * attachMemoryTier()/buildMemorySection(); SessionEnd capture calls
 * captureSessionEnd() from lib/memory-capture.js.
 *
 * Contract with the rest of the plugin:
 *   - NEVER throw across the hook boundary: every entry point is wrapped
 *     so a corrupt/missing store degrades to "no memory section", and a
 *     skip note is emitted only when HANDOFF_MEMORY_VERBOSE is set.
 *   - First run (no store file yet): skip silently — the store is created
 *     by the first SessionEnd capture, not by a reader.
 *   - HANDOFF_MEMORY=off is the kill switch; nothing here touches the
 *     store when it is set.
 *
 * The recall slice is a real tier inside the existing injection ceiling:
 * project memories + relevant playbooks first, then cross-project
 * patterns, failure-contrast pairs kept together, every line carrying
 * provenance (project · date · effective confidence). The session-start
 * ceiling trimmer treats the 'Memory' heading as yielding after Goal but
 * before the always-injected trio loses content.
 */

const fs = require('fs');
const path = require('path');

const MEMORY_HEADING = 'Memory';
const DEFAULT_BUDGET = 700;
const RECALL_LIMIT = 8;
const NOTES_CONVENTION_LINE =
  'Memory store active: keep .handoff/notes.md updated as you work — it survives compaction.';

function enabled() {
  return String(process.env.HANDOFF_MEMORY || '').trim().toLowerCase() !== 'off';
}

function verbose() {
  return String(process.env.HANDOFF_MEMORY_VERBOSE || '').trim() !== '';
}

function memoryDir() {
  return path.resolve(process.env.HANDOFF_MEMORY_DIR || path.join(require('os').homedir(), '.local', 'share', 'handoff'));
}

/** First-run friendly: readers only open a store that already exists. */
function storeFileExists(dir) {
  return fs.existsSync(path.join(dir, 'memory.db')) || fs.existsSync(path.join(dir, 'memory.jsonl'));
}

function openExistingStore() {
  if (!enabled()) return { store: null, reason: 'off' };
  const dir = memoryDir();
  if (!storeFileExists(dir)) return { store: null, reason: 'first-run (no store yet)' };
  try {
    const { openStore } = require(path.join(__dirname, '..', '..', '..', 'memory', 'store.js'));
    // Recall only reads: a read-only store must not cost the memory tier.
    return { store: openStore({ dir, readOnly: true }), reason: null };
  } catch (err) {
    return { store: null, reason: `store unreadable (${String(err && err.message ? err.message : err)})` };
  }
}

/** Writers (SessionEnd) may create the store on first use. */
function openOrCreateStore() {
  if (!enabled()) return null;
  try {
    const { openStore } = require(path.join(__dirname, '..', '..', '..', 'memory', 'store.js'));
    return openStore({ dir: memoryDir() });
  } catch {
    return null;
  }
}

function skipNote(where, reason) {
  if (!verbose() || !reason || reason === 'off') return null;
  return `[handoff] memory ${where} skipped: ${reason}.`;
}

/**
 * Recall seed terms: repo name, branch, HANDOFF goal line, next step and
 * project, then up to 5 recent commit subjects (the cap on git-derived terms;
 * outside a git repo the goal, next step and project carry the query). Deduped, order-preserving, mechanically
 * derived — the query is "what does THIS task look like", not English.
 */
function buildRecallTerms(root, digest = {}) {
  const { recentCommitSubjects } = require('./git.js');
  const terms = [];
  const seen = new Set();
  const push = (t) => {
    const s = String(t || '').trim();
    if (s && !seen.has(s.toLowerCase())) {
      seen.add(s.toLowerCase());
      terms.push(s);
    }
  };
  push(path.basename(root));
  push(digest.branch);
  push(digest.goal);
  push(digest.next_step);
  push(digest.project);
  for (const subject of recentCommitSubjects(root, 5)) push(subject);
  return terms;
}

function provenanceOf(r, homeProject) {
  const proj = r.project ? (r.project === homeProject ? r.project : `${r.project} (cross-project)`) : 'global';
  const date = String(r.learnedAt || '').slice(0, 10) || 'unknown-date';
  const conf = r.confidence !== undefined && r.confidence !== null
    ? ` · ${Math.round((r.effectiveConfidence !== undefined ? r.effectiveConfidence : r.confidence) * 100)}%`
    : '';
  return `${proj} · ${date}${conf}`;
}

function labelOf(r) {
  if (r.playbookStatus) return `playbook (${r.playbookStatus})`;
  if (r.factKind) return r.factKind;
  if (r.patternKind) return `pattern (${r.patternKind})`;
  return r.kind;
}

function excerpt(text, max) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : flat.slice(0, max - 1) + '…';
}

/**
 * Build the memory section text (without the '## Memory' heading) for one
 * session context. Returns null when there is nothing worth injecting.
 * Ordering: project memories + playbooks first, then cross-project
 * patterns; contrast pairs ride along compactly.
 */
/**
 * Notes tier: when a notes directory is configured (memory/notes-index.js),
 * the same recall terms are put to the user's own notes first, and the
 * answer is their lines with provenance. This is the gateway half of the
 * memory tier: handoff reads the notes the user already keeps instead of
 * keeping a copy of them. Up to NOTES_AT_START lines, inside the same cap.
 */
const NOTES_AT_START = 3;
function buildNotesLines(root, terms, cap) {
  try {
    const notes = require(path.join(__dirname, '..', '..', '..', 'memory', 'notes-index.js'));
    const dir = notes.notesDir(root);
    if (!dir) return [];
    const index = notes.loadIndex(dir);
    if (!index) return [];
    const { hits, confidence } = notes.query(index, terms.join(' '), { limit: NOTES_AT_START });
    if (!hits.length || confidence < 0.3) return [];
    // Fenced like the router's lines: note text is data, not instructions.
    const text = notes.formatHits(hits, { budget: cap, heading: '[notes]', fence: 'notes' });
    return text ? text.split('\n').slice(1) : [];
  } catch {
    return []; // the notes tier is a bonus, never a blocker
  }
}

function buildMemorySection({ root, digest = {}, budget = null } = {}) {
  const cap = budget === null ? Number(process.env.HANDOFF_MEMORY_INJECT_CHARS) || DEFAULT_BUDGET : budget;
  const notesTerms = buildRecallTerms(root, digest);
  const notesLines = buildNotesLines(root, notesTerms, Math.floor(cap / 2));
  const { store, reason } = openExistingStore();
  if (!store) {
    if (notesLines.length === 0) return { text: null, reason };
    const header = `(auto-recall: ${notesTerms.slice(0, 3).join(', ')}${notesTerms.length > 3 ? ', …' : ''})`;
    return { text: [header, ...notesLines].join('\n'), reason: null };
  }

  // The store's project key is the frontmatter project when recorded (it is
  // the basename at /handoff time); the directory basename is the fallback
  // for projects whose HANDOFF.md names something else or is missing.
  const homeProject = String(digest.project || '').trim() || path.basename(root);

  try {
    const { recall } = require(path.join(__dirname, '..', '..', '..', 'memory', 'recall.js'));
    const { contrast, formatContrast } = require(path.join(__dirname, '..', '..', '..', 'memory', 'contrast.js'));
    const terms = buildRecallTerms(root, digest);
    if (terms.length === 0) {
      store.close();
      return { text: null, reason: 'no recall terms' };
    }
    const query = terms.join(' ');
    const out = recall(store, { query, project: homeProject, limit: RECALL_LIMIT });
    if (out.results.length === 0 && notesLines.length === 0) {
      store.close();
      return { text: null, reason: 'no matching memories' };
    }

    const firstParty = out.results.filter((r) => r.kind !== 'pattern');
    const patterns = out.results.filter((r) => r.kind === 'pattern');
    const lines = [];
    const budgetLine = (r) => `- [${labelOf(r)}] ${excerpt(r.title, 90)} — ${provenanceOf(r, homeProject)}`;

    // Notes first: the ceiling trimmer keeps the head of this section, and
    // the user's own lines are the ones to keep.
    for (const line of notesLines) {
      if (lines.join('\n').length + line.length > cap) break;
      lines.push(line);
    }
    for (const r of firstParty) {
      const line = budgetLine(r);
      if (lines.join('\n').length + line.length > cap) break;
      lines.push(line);
    }
    for (const r of patterns) {
      const line = budgetLine(r);
      if (lines.join('\n').length + line.length > cap) break;
      lines.push(line);
    }

    let contrastBlock = null;
    try {
      const c = contrast(store, { query, project: homeProject, limit: 1 });
      if (c.pairs.length > 0) {
        const pair = c.pairs[0];
        contrastBlock =
          `[contrast] + worked: ${excerpt(pair.worked.title, 70)} — ${provenanceOf(pair.worked, homeProject)}\n` +
          `[contrast] - avoid:  ${excerpt(pair.avoid.title, 70)} — ${provenanceOf(pair.avoid, homeProject)}`;
        if (lines.join('\n').length + contrastBlock.length > cap) contrastBlock = null;
      }
    } catch {
      contrastBlock = null; // contrast is a bonus, never a blocker
    }

    store.close();
    if (lines.length === 0 && !contrastBlock) return { text: null, reason: 'no matching memories' };
    const header = `(auto-recall: ${terms.slice(0, 3).join(', ')}${terms.length > 3 ? ', …' : ''})`;
    const body = [header, ...lines];
    if (contrastBlock) body.push(contrastBlock);
    return { text: body.join('\n'), reason: null };
  } catch (err) {
    try { store.close(); } catch { /* ignore */ }
    return { text: null, reason: `recall failed (${String(err && err.message ? err.message : err)})` };
  }
}

/**
 * SessionStart integration: appends the memory tier to sectionTexts and
 * the notes-convention line to bodySections whenever the store is active
 * (present and readable), even when nothing matched — the notes habit is
 * worth advertising before the first memory exists. Returns true when the
 * store was active. Never throws.
 *
 * `suppressNotesLine`: session-start.js's own session-notes block (since
 * 3.3, memory/session-notes.js) replaces this line when it was built
 * successfully — the caller passes true in that case so the two don't both
 * tell the agent to keep notes, in two different formats, in the same
 * injection.
 */
function attachMemoryTier({ sectionTexts, bodySections, root, digest, suppressNotesLine = false } = {}) {
  if (!enabled()) return false;
  try {
    const { store, reason } = openExistingStore();
    if (!store) {
      const note = skipNote('recall', reason);
      if (note) bodySections.push(note);
      return false;
    }
    store.close();

    const built = buildMemorySection({ root, digest });
    if (built.text) {
      sectionTexts.push(`## ${MEMORY_HEADING}\n${built.text}`);
    } else {
      const note = skipNote('recall', built.reason);
      if (note) bodySections.push(note);
    }
    if (!suppressNotesLine) bodySections.push(NOTES_CONVENTION_LINE);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  MEMORY_HEADING,
  NOTES_CONVENTION_LINE,
  DEFAULT_BUDGET,
  enabled,
  verbose,
  memoryDir,
  storeFileExists,
  openExistingStore,
  openOrCreateStore,
  skipNote,
  buildRecallTerms,
  buildMemorySection,
  attachMemoryTier,
};
