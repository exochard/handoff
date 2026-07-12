#!/usr/bin/env node
'use strict';

/**
 * SessionStart hook — section-aware HANDOFF.md digest injection.
 *
 * Reads {cwd, source} from stdin ("startup"|"resume"|"clear"|"compact").
 * If HANDOFF.md exists at the resolved project root:
 *   1. Always inject the frontmatter digest block.
 *   2. Drift detection: compare the digest's recorded branch/commit_sha
 *      against the actual working tree, when this is a git repo and the
 *      digest recorded something to compare.
 *   3. Post-compaction re-grounding: when source === "compact", inject the
 *      last mechanical checkpoint (.handoff/checkpoint.json) if present,
 *      since the auto-summary that just ran is lossy and the checkpoint is
 *      not.
 *   4. Section-aware body injection (replaces the old binary full-vs-digest
 *      cutoff): Goal, What NOT to Retry, and Next Step are always injected,
 *      each capped at HANDOFF_SECTION_CAP_CHARS chars (default 3000, with a
 *      truncation note if exceeded) — these three are both typically small
 *      and the highest-value for resuming work cheaply. Current State,
 *      Decisions Made, and Open Questions / Blockers are injected in full
 *      only if the total body is under HANDOFF_BODY_INJECT_THRESHOLD chars
 *      (default 6000, same env var and default as before); otherwise they
 *      are withheld and named explicitly, with a pointer to the file or
 *      /kairos-resume. Session Log is injected as only its last 2 entries
 *      regardless of body size, since it's append-only and strictly
 *      historical — old entries are cheaply available by reading the file.
 *      Whichever marker fires is the literal first line of the injected
 *      context — commands/kairos-resume.md's Step 0 depends on seeing that
 *      exact string to decide whether to give a condensed recap, surface
 *      only the withheld sections, or fall back to a full re-briefing. See
 *      lib/format.js for the marker constants.
 *   5. Savings signal: real injected-chars vs. real on-disk file size.
 *
 * On frontmatter parse failure (legacy pre-v2 HANDOFF.md, or a corrupted
 * file), falls back to v1-style full-file injection with an upgrade note
 * instead of erroring.
 *
 * Every branch is wrapped so any unexpected error still exits 0 silently —
 * this hook must never break session start.
 */

const fs = require('fs');

const { resolveProjectRoot, handoffPath, checkpointPath } = require('./lib/paths.js');
const { isGitRepo, currentBranch, currentCommitSha, commitsAhead } = require('./lib/git.js');
const { parseFrontmatter } = require('./lib/frontmatter.js');
const { parseSections } = require('./lib/sections.js');
const {
  MARKER_FULL,
  MARKER_PARTIAL,
  MARKER_LEGACY,
  formatDigestBlock,
  formatDriftWarning,
  formatCompactCheckpointBlock,
  formatWithheldSections,
  formatSavingsLine,
} = require('./lib/format.js');

const DEFAULT_BODY_THRESHOLD = 6000;
const DEFAULT_SECTION_CAP = 3000;
// v1's exact truncation formula, reused verbatim for the legacy-format
// fallback path only (see lib/format.js header comment on why legacy
// content isn't run through the v2/v3 tiering policy).
const LEGACY_MAX_INJECT_CHARS = 20000;

// Always injected regardless of total body size — the three sections that
// are both typically small and highest-value for resuming work cheaply.
// Each is capped individually (see getSectionCap).
const ALWAYS_HEADINGS = ['Goal', 'What NOT to Retry', 'Next Step'];
// Injected in full only if the total body is under the body threshold;
// otherwise withheld and named explicitly in the output.
const THRESHOLD_HEADINGS = ['Current State', 'Decisions Made', 'Open Questions / Blockers'];
const SESSION_LOG_HEADING = 'Session Log';
const SESSION_LOG_MAX_ENTRIES = 2;

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function getBodyThreshold() {
  const raw = process.env.HANDOFF_BODY_INJECT_THRESHOLD;
  if (raw === undefined || raw === '') return DEFAULT_BODY_THRESHOLD;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_BODY_THRESHOLD;
}

function getSectionCap() {
  const raw = process.env.HANDOFF_SECTION_CAP_CHARS;
  if (raw === undefined || raw === '') return DEFAULT_SECTION_CAP;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_SECTION_CAP;
}

function emit(additionalContext) {
  const payload = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext,
    },
  });
  process.stdout.write(payload);
}

function computeDrift(root, digest) {
  if (!isGitRepo(root)) return null;
  if (!digest.branch && !digest.commit_sha) return null;

  const actualBranch = currentBranch(root);
  const actualSha = currentCommitSha(root);

  const branchMismatch = Boolean(
    digest.branch && actualBranch && digest.branch !== actualBranch
  );
  const shaMismatch = Boolean(
    digest.commit_sha && actualSha && digest.commit_sha !== actualSha
  );

  if (!branchMismatch && !shaMismatch) return null;

  const aheadOrNull = shaMismatch ? commitsAhead(root, digest.commit_sha) : null;
  return formatDriftWarning(digest, actualBranch, actualSha, aheadOrNull);
}

function readCheckpoint(root) {
  try {
    const raw = fs.readFileSync(checkpointPath(root), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
    return null;
  } catch {
    return null;
  }
}

function findSection(sections, heading) {
  const found = sections.find(
    (s) => s.heading.toLowerCase() === heading.toLowerCase()
  );
  return found ? found.content : '';
}

function renderCappedSection(sections, heading, cap) {
  const raw = findSection(sections, heading);
  if (!raw) return `## ${heading}\n(not found in HANDOFF.md)`;
  if (raw.length <= cap) return `## ${heading}\n${raw}`;
  // Keep the tail, not the head: entries are appended over time, so the most
  // recently learned/decided content is at the end — that's what should
  // survive truncation, not the oldest entries.
  const truncated =
    `[...truncated at ${cap} chars — earliest content cut, most recent ${cap} chars of "${heading}" shown below; read HANDOFF.md directly for the rest]\n\n` +
    raw.slice(-cap);
  return `## ${heading}\n${truncated}`;
}

function renderFullSection(sections, heading) {
  const raw = findSection(sections, heading);
  return `## ${heading}\n${raw || '(not found in HANDOFF.md)'}`;
}

function renderSessionLog(sections) {
  const raw = findSection(sections, SESSION_LOG_HEADING);
  if (!raw) return `## ${SESSION_LOG_HEADING}\n(not found in HANDOFF.md)`;

  const entries = raw.split('\n').filter((line) => line.trim().startsWith('-'));
  if (entries.length === 0) return `## ${SESSION_LOG_HEADING}\n${raw}`;

  const shown = entries.slice(-SESSION_LOG_MAX_ENTRIES);
  const lines = [];
  if (entries.length > shown.length) {
    lines.push(
      `(showing last ${shown.length} of ${entries.length} entries — read HANDOFF.md directly ` +
        'for full history)'
    );
  }
  lines.push(...shown);
  return `## ${SESSION_LOG_HEADING}\n${lines.join('\n')}`;
}

function main() {
  const raw = readStdin();
  let cwd = process.cwd();
  let source = null;
  try {
    const input = JSON.parse(raw);
    if (input && typeof input.cwd === 'string' && input.cwd.length > 0) {
      cwd = input.cwd;
    }
    if (input && typeof input.source === 'string') {
      source = input.source;
    }
  } catch {
    // stdin not JSON or empty — fall back to process.cwd(), source stays null
  }

  const root = resolveProjectRoot(cwd);
  const filePath = handoffPath(root);

  if (!fs.existsSync(filePath)) {
    // No HANDOFF.md at all — but if compaction just happened, a mechanical
    // checkpoint may still exist and be worth surfacing on its own.
    if (source === 'compact') {
      const checkpoint = readCheckpoint(root);
      if (checkpoint) {
        const sections = [
          MARKER_LEGACY,
          '',
          'No HANDOFF.md found, but compaction just occurred and a mechanical ' +
            'checkpoint survived. Cross-check your compacted memory of the recent ' +
            'stretch against it:',
          formatCompactCheckpointBlock(checkpoint),
        ];
        emit(sections.join('\n'));
      }
    }
    process.exit(0);
  }

  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    process.exit(0);
  }

  if (!content || !content.trim()) {
    process.exit(0);
  }

  const onDiskChars = content.length;
  const { ok, data, body } = parseFrontmatter(content);

  // --- Legacy fallback: no/invalid frontmatter, v1-style full injection ---
  if (!ok) {
    const truncated = content.length > LEGACY_MAX_INJECT_CHARS;
    const legacyBody = truncated
      ? content.slice(0, LEGACY_MAX_INJECT_CHARS) +
        '\n\n[...truncated — read the full file directly if needed]'
      : content;

    const sections = [
      MARKER_LEGACY,
      '',
      `HANDOFF.md was found at ${filePath} but does not have a v2 digest frontmatter ` +
        'block (either a pre-v2 file, or a parse failure). Treating it as legacy ' +
        'content and injecting it in full below. Run /kairos to upgrade it to the ' +
        'current format (all existing prose is preserved, never dropped).',
      '',
      '--- HANDOFF.md ---',
      legacyBody,
      '--- end HANDOFF.md ---',
    ];
    const withoutSavings = sections.join('\n');
    sections.push('');
    sections.push(formatSavingsLine(withoutSavings.length, onDiskChars));
    emit(sections.join('\n'));
    process.exit(0);
  }

  // --- v2 digest path ---
  const digest = data || {};
  const sections = [];
  const bodySections = [];

  bodySections.push(formatDigestBlock(digest));

  const drift = computeDrift(root, digest);
  if (drift) bodySections.push(drift);

  if (source === 'compact') {
    const checkpoint = readCheckpoint(root);
    if (checkpoint) {
      bodySections.push(
        'NOTE: this session was just compacted. The auto-generated summary above may ' +
          'have lost detail. Cross-check it against this mechanically-written checkpoint ' +
          '(zero LLM judgment involved, so it cannot hallucinate state):'
      );
      bodySections.push(formatCompactCheckpointBlock(checkpoint));
    }
  }

  const threshold = getBodyThreshold();
  const sectionCap = getSectionCap();
  const bodyText = typeof body === 'string' ? body : '';
  const underThreshold = bodyText.length > 0 && bodyText.length < threshold;
  const parsedSections = parseSections(bodyText);

  const sectionTexts = [];
  for (const heading of ALWAYS_HEADINGS) {
    sectionTexts.push(renderCappedSection(parsedSections, heading, sectionCap));
  }

  let withheld = [];
  if (underThreshold) {
    for (const heading of THRESHOLD_HEADINGS) {
      sectionTexts.push(renderFullSection(parsedSections, heading));
    }
  } else {
    withheld = THRESHOLD_HEADINGS.slice();
  }

  sectionTexts.push(renderSessionLog(parsedSections));

  bodySections.push(sectionTexts.join('\n\n'));

  const marker = withheld.length > 0 ? MARKER_PARTIAL : MARKER_FULL;
  if (withheld.length > 0) {
    bodySections.push(formatWithheldSections(withheld, filePath));
  }

  sections.push(marker);
  sections.push('');
  sections.push(bodySections.join('\n\n'));

  const withoutSavings = sections.join('\n');
  sections.push('');
  sections.push(formatSavingsLine(withoutSavings.length, onDiskChars));

  emit(sections.join('\n'));
  process.exit(0);
}

try {
  main();
} catch {
  // Never break session start on an unexpected error.
  process.exit(0);
}
