#!/usr/bin/env node
'use strict';

/**
 * Id helpers for the JSONL backend: sequential ids per collection
 * (fact-1, ep-2, pb-3, link-4, pat-5) recovered from the log at load so
 * numbering stays monotonic across reopen, plus prefix-based collection
 * routing for log lines.
 */

const PREFIX_BY_KIND = {
  episode: 'ep',
  fact: 'fact',
  pattern: 'pat',
  playbook: 'pb',
  link: 'link',
};

const SEQ_RE = /^(ep|fact|pat|pb|link)-(\d+)$/;

/** Track the highest numeric suffix seen so ids never collide after reopen. */
function rememberSeq(seqs, id) {
  const m = SEQ_RE.exec(String(id));
  if (!m) return;
  const prev = seqs.get(m[1]) || 0;
  const n = Number(m[2]);
  if (n > prev) seqs.set(m[1], n);
}

function nextId(seqs, kind) {
  const prefix = PREFIX_BY_KIND[kind] || 'x';
  const n = (seqs.get(prefix) || 0) + 1;
  seqs.set(prefix, n);
  return `${prefix}-${n}`;
}

/** Which collection a log line's id belongs to (links are not in `state`). */
function collectionOf(id) {
  const s = String(id);
  if (s.startsWith('ep-')) return 'episode';
  if (s.startsWith('fact-')) return 'fact';
  if (s.startsWith('pat-')) return 'pattern';
  if (s.startsWith('pb-')) return 'playbook';
  return null;
}

module.exports = { rememberSeq, nextId, collectionOf, PREFIX_BY_KIND };
