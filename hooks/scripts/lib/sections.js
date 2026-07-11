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
 * conditions. This module only does the mechanical split; it has no
 * opinion about tiering, caps, or thresholds.
 */

const HEADING_RE = /^##\s+(.+?)\s*$/;
const RULE_RE = /^---\s*$/;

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

module.exports = { parseSections };
