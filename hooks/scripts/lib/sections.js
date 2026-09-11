#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency splitter for the fixed `## Heading` sections used by
 * HANDOFF.md's prose body (Goal, Current State, What NOT to Retry,
 * Decisions Made, Open Questions / Blockers, Next Step, Session Log).
 *
 * parseSections(body) walks the body line by line and splits on lines that
 * are exactly a markdown h2 (`## <heading>`), collecting everything between
 * one heading and the next (or end of body) as that section's trimmed
 * content. Any content before the first `## ` heading (a leading `# HANDOFF`
 * h1, or stray text) is not part of any section and is dropped from the
 * returned array — callers that need it should slice the raw body
 * themselves.
 *
 * The template separates sections with a standalone `---` horizontal-rule
 * line; those lines are stripped from section content rather than kept as
 * trailing noise on the preceding section (they carry no information and
 * would otherwise appear in every injected section's tail).
 *
 * Used by hooks/scripts/session-start.js for section-aware tiering — see
 * that file for the policy of which sections get injected under what
 * conditions. This module only does the mechanical split and lookup; it
 * has no opinion about tiering, caps, or thresholds.
 */

const HEADING_RE = /^##\s+(.+?)\s*$/;
const RULE_RE = /^---\s*$/;

/**
 * Known-heading alias map, normalized (lowercase, whitespace-collapsed)
 * on both sides. A HANDOFF.md written by an older template, by hand, or by
 * a differently-worded /handoff run may use the short form of a heading;
 * the tiering policy asks for the canonical one. Matching a section must
 * not fail (and fall through to "(not found in HANDOFF.md)") just because
 * the file says "Open Questions" where the canonical template says
 * "Open Questions / Blockers".
 */
const HEADING_ALIASES = {
  'open questions': 'open questions / blockers',
  'questions / blockers': 'open questions / blockers',
  'decisions': 'decisions made',
  'next steps': 'next step',
  'not to retry': 'what not to retry',
};

function normalizeHeading(heading) {
  return String(heading || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function canonicalHeading(heading) {
  const normalized = normalizeHeading(heading);
  return HEADING_ALIASES[normalized] || normalized;
}

/**
 * Case-insensitive section lookup with alias resolution: finds the first
 * section whose heading matches `heading` exactly (ignoring case/whitespace)
 * or via a known alias. Returns the section's content, or '' when no
 * section matches — callers render their own "(not found)" line.
 */
function findSection(sections, heading) {
  const wanted = canonicalHeading(heading);
  const found = (sections || []).find(
    (s) => canonicalHeading(s.heading) === wanted
  );
  return found ? found.content : '';
}

function parseSections(body) {
  const text = typeof body === 'string' ? body : '';
  const lines = text.split('\n');
  const rawSections = [];
  let current = null;

  for (const line of lines) {
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      if (current) rawSections.push(current);
      current = { heading: headingMatch[1].trim(), lines: [] };
      continue;
    }
    if (current) {
      if (RULE_RE.test(line)) continue;
      current.lines.push(line);
    }
  }
  if (current) rawSections.push(current);

  return rawSections.map((s) => ({
    heading: s.heading,
    content: s.lines.join('\n').trim(),
  }));
}

module.exports = { parseSections, findSection, canonicalHeading };
