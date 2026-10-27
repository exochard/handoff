#!/usr/bin/env node
'use strict';

/**
 * Text builders for what session-start.js injects as additionalContext,
 * plus the marker-string contract with skills/handoff-resume/SKILL.md.
 *
 * CROSS-FILE CONTRACT: the three MARKER_* constants below must appear
 * verbatim (character-for-character) in skills/handoff-resume/SKILL.md's
 * Step 0 detection logic, since a markdown command can't require() this
 * module. tests/hooks/resume-marker-contract.test.js greps that file for
 * these exact exported strings — if you change a marker here, update
 * skills/handoff-resume/SKILL.md's Step 0 in the same change or that test
 * will fail.
 *
 * The `[handoff:session-start]` prefix identifies which *hook script*
 * produced the line. It is not a mirror of the hook id or the product name,
 * and no code requires the two to stay in sync; only the descriptive suffix
 * after the prefix differs between markers.
 *
 * An earlier version of this comment claimed the prefix was left alone
 * because the hook id "was renamed to kairos:session-start". The rename ran
 * the other way, kairos -> handoff, and the hook id had simply not been
 * updated yet. It has been now.
 */

const MARKER_FULL = '[handoff:session-start] full digest+body injected';
const MARKER_PARTIAL = '[handoff:session-start] partial body injected (some sections withheld)';
const MARKER_LEGACY = '[handoff:session-start] legacy format injected (no digest found)';

function shortSha(sha) {
  return sha ? String(sha).slice(0, 8) : '(none)';
}

// Digest values come from the file and sit in the part of the payload the
// ceiling never trims, so each is bounded here.
const DIGEST_FIELD_MAX = 400;
function clip(value) {
  const text = String(value);
  return text.length > DIGEST_FIELD_MAX ? text.slice(0, DIGEST_FIELD_MAX - 1) + '…' : text;
}

function formatDigestBlock(digest) {
  const lines = [
    'HANDOFF digest:',
    `  project: ${clip(digest.project || '(unnamed)')}`,
    `  status: ${clip(digest.status || '(unspecified)')}`,
    `  branch: ${clip(digest.branch || 'N/A')}`,
    `  commit: ${shortSha(digest.commit_sha)}`,
    `  goal: ${clip(digest.goal || '(none recorded)')}`,
    `  next step: ${clip(digest.next_step || '(none recorded)')}`,
    `  blockers: ${clip(digest.blockers_count != null ? digest.blockers_count : '(unknown)')}`,
    `  last updated: ${clip(digest.last_updated || '(unknown)')}`,
  ];
  return lines.join('\n');
}

// HANDOFF.md records an abbreviated sha while HEAD is the full one, so a
// prefix match (7+ chars, case-insensitive) counts as the same commit.
function sameCommit(recorded, actual) {
  const a = String(recorded).toLowerCase();
  const b = String(actual).toLowerCase();
  if (a === b) return true;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  return short.length >= 7 && long.startsWith(short);
}

function formatDriftWarning(digest, actualBranch, actualSha, commitsAheadOrNull) {
  const branchDrift = Boolean(digest.branch && actualBranch && digest.branch !== actualBranch);
  const shaDrift = Boolean(
    digest.commit_sha && actualSha && !sameCommit(digest.commit_sha, actualSha)
  );
  if (!branchDrift && !shaDrift) return null;
  const parts = ['DRIFT WARNING: recorded state no longer matches the working tree.'];
  if (branchDrift) {
    parts.push(`  recorded branch: ${clip(digest.branch)} — actual branch: ${clip(actualBranch)}`);
  }
  if (shaDrift) {
    if (commitsAheadOrNull === null) {
      parts.push(
        `  recorded commit ${shortSha(digest.commit_sha)} is unreachable from HEAD ` +
          `(history may have been rewritten) — actual: ${shortSha(actualSha)}`
      );
    } else {
      parts.push(
        `  recorded commit ${shortSha(digest.commit_sha)} is ${commitsAheadOrNull} ` +
          `commit(s) behind actual HEAD ${shortSha(actualSha)}`
      );
    }
  }
  parts.push('  Treat "Next Step" and any file/line references with suspicion until verified.');
  return parts.join('\n');
}

function formatCompactCheckpointBlock(checkpoint) {
  const git = checkpoint.git || {};
  const lines = [
    'Last mechanical checkpoint (written automatically, zero LLM judgment involved):',
    `  written by: ${checkpoint.written_by || '(unknown)'} at ${checkpoint.written_at || '(unknown)'}`,
    `  branch: ${git.branch || 'N/A'}`,
    `  commit: ${shortSha(git.commit_sha)}`,
    `  dirty: ${git.dirty === true ? 'yes' : 'no'}`,
  ];
  if (git.diff_stat) {
    lines.push(`  diff stat: ${git.diff_stat}`);
  }
  if (Array.isArray(git.changed_files) && git.changed_files.length > 0) {
    const fileList = git.changed_files.map((f) => `    ${f.status} ${f.path}`).join('\n');
    lines.push('  changed files:');
    lines.push(fileList);
  }
  return lines.join('\n');
}

function formatSavingsLine(injectedChars, onDiskChars) {
  if (!onDiskChars || onDiskChars <= 0) {
    return `Injected ${injectedChars} chars (no on-disk comparison available).`;
  }
  const pct = Math.max(0, Math.round((1 - injectedChars / onDiskChars) * 100));
  return (
    `Injected ${injectedChars} chars into context vs. ${onDiskChars} chars on disk ` +
    `(${pct}% smaller than injecting the full file).`
  );
}

// heading names are used verbatim (case-preserved) so they read naturally
// alongside the section headers already injected above them.
function formatWithheldSections(headings, filePath) {
  if (!Array.isArray(headings) || headings.length === 0) return '';
  return (
    `Not shown this run (body over the injection threshold): ${headings.join(', ')}. ` +
    `Read ${filePath} directly or run /handoff-resume for a structured briefing of just ` +
    'those sections.'
  );
}

module.exports = {
  MARKER_FULL,
  MARKER_PARTIAL,
  MARKER_LEGACY,
  formatDigestBlock,
  formatDriftWarning,
  sameCommit,
  formatCompactCheckpointBlock,
  formatWithheldSections,
  formatSavingsLine,
};
