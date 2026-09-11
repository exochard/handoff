#!/usr/bin/env node
'use strict';

/**
 * Confidence decay for the memory core.
 *
 * Confidence decays with age, computed at READ time — nothing here rewrites
 * stored rows on a schedule, so the hot path stays zero-cost and a frozen
 * clock in tests pins the math exactly.
 *
 * Model: effective = stored * 0.5 ^ (ageDays / HALF_LIFE_DAYS). Confirming a
 * memory refreshes last_confirmed_at, which resets its age to zero — that
 * is the whole refresh mechanism (see capture.js confirm()).
 *
 * Episodes carry no confidence column; their recall ranking is text-match
 * alone, so this module is only applied to facts and patterns.
 */

const HALF_LIFE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

function toMs(at) {
  if (at instanceof Date) return at.getTime();
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) throw new Error(`decay: unparsable timestamp ${JSON.stringify(at)}`);
  return ms;
}

function ageDays(lastConfirmedAt, now) {
  return Math.max(0, (toMs(now) - toMs(lastConfirmedAt)) / DAY_MS);
}

/**
 * Stored confidence halved every HALF_LIFE_DAYS of age. Always within
 * [0, 1]; a future-dated confirmation (clock skew) degrades to "no decay"
 * rather than amplifying past the stored value.
 */
function effectiveConfidence(confidence, lastConfirmedAt, now = new Date(), halfLifeDays = HALF_LIFE_DAYS) {
  const stored = Math.min(1, Math.max(0, Number(confidence) || 0));
  const exponent = ageDays(lastConfirmedAt, now) / halfLifeDays;
  return stored * Math.pow(0.5, Math.max(0, exponent));
}

module.exports = { HALF_LIFE_DAYS, effectiveConfidence, ageDays };
