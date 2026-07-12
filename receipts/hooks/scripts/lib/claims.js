#!/usr/bin/env node
'use strict';

/**
 * Mechanical (regex-only, zero LLM judgment) claim detection and
 * evidence cross-checking against a turn's tool-call ledger.
 *
 * Exactly 3 claim categories in v1 — test-pass, file-modified/bug-fix, and
 * build/compile-pass — chosen because each has a concrete, checkable
 * tool-call signal. Deliberately does NOT parse tool stdout for pass/fail
 * banners; it only asks "did a matching command run, and did it error."
 */

const NEGATION_WINDOW = 15;
const NEGATION_RE = /(not|n't|no longer)/i;

const TEST_CLAIM_PATTERNS = [
  /\b(tests?|test suite)\b[^.\n]{0,40}\b(pass(?:es|ed|ing)?|succeed(?:s|ed)?|green)\b/i,
  /\ball\s+\d+\s+tests?\s+pass/i,
  /\b0\s+failing\b|no failing tests\b/i,
  // Generic CI/testing jargon that reliably implies "the tests" even without
  // the word "test" nearby — kept narrow (exact phrases, not loose synonyms)
  // to limit false-positive risk.
  /\ball\s+green\b/i,
  /\beverything\s+passes?\b/i,
  /\bno\s+failures?\b/i,
];

const BUILD_CLAIM_PATTERNS = [
  /\b(build|compil(?:e|es|ation))\b[^.\n]{0,40}\b(succeed(?:s|ed)?|passes?|passed|clean|no errors|without errors|works?)\b/i,
];

const FILE_CLAIM_PATTERNS = [
  /\b(fixed|updated|modified|edited|changed|rewrote|refactored)\b[^.\n]{0,60}\b(?:in|to)\s+[`"']?([\w./-]+\.\w{1,10})[`"']?/gi,
  /[`"']?([\w./-]+\.\w{1,10})[`"']?\b[^.\n]{0,30}\b(?:was|has been|is now)\s+(?:fixed|updated|modified|edited|changed)/gi,
];

function stripNoise(text) {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
}

// Negation words can appear either just before the match (e.g. "not tests
// pass") or *inside* it (e.g. "tests do not pass" — the whole phrase is one
// regex match spanning "tests" through "pass"), so the check window covers
// a lookback plus the full matched text itself.
function isNegatedAt(text, matchIndex, matchLength = 0) {
  const start = Math.max(0, matchIndex - NEGATION_WINDOW);
  const end = matchIndex + matchLength;
  const window = text.slice(start, end);
  return NEGATION_RE.test(window);
}

function anyNonNegatedMatch(patterns, text) {
  for (const pattern of patterns) {
    const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
    let match;
    while ((match = re.exec(text)) !== null) {
      if (!isNegatedAt(text, match.index, match[0].length)) return true;
      if (match.index === re.lastIndex) re.lastIndex += 1; // avoid infinite loop on zero-width matches
    }
  }
  return false;
}

function detectTestClaim(cleanText) {
  return anyNonNegatedMatch(TEST_CLAIM_PATTERNS, cleanText);
}

function detectBuildClaim(cleanText) {
  return anyNonNegatedMatch(BUILD_CLAIM_PATTERNS, cleanText);
}

function detectFileClaims(cleanText) {
  const basenames = new Map(); // basename -> original claimed token
  for (const pattern of FILE_CLAIM_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags);
    let match;
    while ((match = re.exec(cleanText)) !== null) {
      if (isNegatedAt(cleanText, match.index, match[0].length)) {
        if (match.index === re.lastIndex) re.lastIndex += 1;
        continue;
      }
      // FILE_CLAIM_PATTERNS[0] captures (verb, filename) in that order;
      // FILE_CLAIM_PATTERNS[1] captures only (filename). Prefer match[2]
      // (the filename in pattern 0) and fall back to match[1] (the
      // filename in pattern 1, where there is no group 2).
      const claimed = match[2] || match[1];
      if (claimed) {
        const basename = claimed.split('/').pop();
        if (!basenames.has(basename)) basenames.set(basename, claimed);
      }
      if (match.index === re.lastIndex) re.lastIndex += 1;
    }
  }
  return Array.from(basenames.values());
}

function latestOfCategory(entries, category) {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].category === category) return entries[i];
  }
  return null;
}

function hasFileWriteForBasename(entries, claimedFilename) {
  const claimedBasename = claimedFilename.split('/').pop();
  return entries.some(
    (e) => e.category === 'file_write' && typeof e.detail === 'string' && e.detail.split('/').pop() === claimedBasename
  );
}

/**
 * Cross-checks claims detected in `text` against `entries` (a ledger's
 * `entries` array, in turn order). Returns an array of findings — only for
 * claims that are unverified or contradicted; corroborated claims produce
 * no finding (silent by design, see stop.js).
 */
function checkClaims(text, entries) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const list = Array.isArray(entries) ? entries : [];
  const clean = stripNoise(text);
  const findings = [];

  if (detectTestClaim(clean)) {
    const latest = latestOfCategory(list, 'test');
    if (!latest) {
      findings.push({
        category: 'test',
        status: 'unverified',
        label: 'claimed tests are passing, but no test-runner command ran this turn',
      });
    } else if (latest.outcome === 'error') {
      findings.push({
        category: 'test',
        status: 'contradicted',
        label: 'claimed tests are passing, but the last test command this turn appears to have errored',
      });
    }
  }

  if (detectBuildClaim(clean)) {
    const latest = latestOfCategory(list, 'build');
    if (!latest) {
      findings.push({
        category: 'build',
        status: 'unverified',
        label: 'claimed the build/compile succeeded, but no build command ran this turn',
      });
    } else if (latest.outcome === 'error') {
      findings.push({
        category: 'build',
        status: 'contradicted',
        label: 'claimed the build/compile succeeded, but the last build command this turn appears to have errored',
      });
    }
  }

  for (const filename of detectFileClaims(clean)) {
    if (!hasFileWriteForBasename(list, filename)) {
      findings.push({
        category: 'file',
        status: 'unverified',
        label: `claimed \`${filename}\` was fixed/updated, but no Edit/Write tool call touched a file named ${filename} this turn`,
        filename,
      });
    }
  }

  return findings;
}

module.exports = {
  stripNoise,
  isNegatedAt,
  detectTestClaim,
  detectBuildClaim,
  detectFileClaims,
  checkClaims,
};
