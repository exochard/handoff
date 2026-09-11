#!/usr/bin/env node
'use strict';

/**
 * Depth-counted batch bracket shared by both storage backends. Bulk writes
 * (the importer is the hot path: thousands of rows per run) must not pay
 * per-write durability costs: the JSONL backend defers its whole-index
 * persistence during a batch, the SQLite backend wraps the batch in one
 * transaction instead of autocommitting every statement. Both need the
 * same outermost-bracket bookkeeping and the same failure rule — a failed
 * batch must leave no half-written durable state — so that logic lives
 * here once.
 *
 * onFirstBegin runs when the outermost bracket opens; onLastEnd(failed)
 * runs when it closes, with `failed` true if any endBatch in the bracket
 * reported a failure (commit vs rollback / flush vs discard is the
 * backend's call).
 */
function createBatchBracket({ onFirstBegin = () => {}, onLastEnd }) {
  let depth = 0;
  let failed = false;
  return {
    begin() {
      if (depth === 0) {
        failed = false;
        onFirstBegin();
      }
      depth += 1;
    },
    end(wasFailed = false) {
      if (depth === 0) return;
      if (wasFailed) failed = true;
      depth -= 1;
      if (depth === 0) {
        onLastEnd(failed);
        failed = false;
      }
    },
    get active() {
      return depth > 0;
    },
  };
}

module.exports = { createBatchBracket };
