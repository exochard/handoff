---
schema_version: 1
last_updated: 2026-07-10T16:45:00Z
project: beacon-search-indexer
branch: perf/incremental-reindex
commit_sha: 9a1f4c7e2d8b5063af71c94e0d8b3a5f6c2e9107
status: in-progress
goal: Replace the nightly full reindex with an incremental indexer that only reprocesses documents changed since the last successful run, to cut indexing latency from hours to minutes.
next_step: Backfill the change-tracking table for existing documents, then flip the scheduler from full to incremental mode behind a feature flag.
blockers_count: 2
---

# HANDOFF

## Goal

The search indexer currently does a full reindex of the entire document corpus every
night, which now takes just under 4 hours and is starting to bump into the maintenance
window. Most documents don't change day to day, so an incremental indexer — reprocessing
only what changed since the last successful run — should cut that to minutes for a
typical night and free up the maintenance window for other jobs.

---

## Current State

| Area / File | Status | Notes |
| --- | --- | --- |
| `indexer/change_tracker.py` | Done | Listens to the document-store's change stream, writes `(doc_id, changed_at)` rows to a tracking table. Deployed to staging, running for 3 days with no missed events so far. |
| `indexer/incremental_run.py` | In progress | Reads the tracking table since last checkpoint, reindexes only those docs. Works against staging's tracking table, but hasn't been tested against a cold/empty tracking table (the real production migration case). |
| `indexer/full_run.py` | Done | Unchanged, still the fallback path if the feature flag is off. |
| `scheduler/nightly_job.py` | Not started | Still hardcoded to call `full_run.py`; needs the feature-flag branch added. |
| `migrations/0042_change_tracking_table.sql` | Done | Applied to staging. Not yet applied to production. |
| `test/indexer/incremental_run_test.py` | In progress | 9 of a planned 14 cases written; missing coverage for the cold-tracking-table backfill scenario specifically. |

---

## What NOT to Retry

- **Deriving "changed since last run" from document `updated_at` timestamps alone**
  — failed because: the document store's `updated_at` field is set by upstream services
  that don't reliably update it on every write (confirmed by sampling 200 docs where the
  content differed from the previous index but `updated_at` hadn't moved). The change
  stream is the only source that's actually reliable, which is why `change_tracker.py`
  subscribes to it directly instead of polling `updated_at`.
- **Running the backfill as one single transaction over the whole corpus** — failed
  because: staging's corpus backfill took long enough to hit the document store's
  default statement timeout partway through, leaving the tracking table in a partial
  state that had to be truncated and restarted. Backfill needs to run in batches with
  its own checkpointing, not as one shot.

---

## Decisions Made

- **Incremental indexing gated behind a feature flag, not a hard cutover** — reason: the
  full reindex path is a known-good fallback; flipping a flag is much safer than deleting
  the old code path before the incremental path has run in production for at least a
  week.
- **Change tracking table is separate from the document store's own tables, not a column
  added to the documents table** — reason: keeps the indexer's bookkeeping fully
  decoupled from the document schema, which other teams also write to; a shared column
  would need coordination with those teams for every schema change.
- **Backfill runs in batches of 5,000 documents with its own checkpoint row** — reason:
  avoids the single-transaction timeout problem found in staging (see What NOT to Retry
  above), and makes a failed backfill resumable instead of needing a full restart.

---

## Open Questions / Blockers

- Need DBA sign-off before applying `migrations/0042_change_tracking_table.sql` to
  production — it adds a new table but also a trigger on the documents table, and the
  DBA team wants to review trigger overhead before it goes anywhere near production
  write traffic.
- Still deciding whether the backfill should run once, ahead of the cutover, or continue
  running indefinitely as a safety net that reconciles against a periodic corpus scan —
  leaning toward "once, then decommission" but haven't confirmed with the team that owns
  the on-call rotation for this service.

---

## Next Step

Write the cold-tracking-table backfill logic (batched, checkpointed, per the decision
above), get it running against a copy of the production corpus in staging, then bring
the DBA sign-off question back with real trigger-overhead numbers from that run rather
than a hypothetical.

---

## Session Log

- [2026-07-08 09:00] — Built `change_tracker.py`, deployed to staging, started the
  3-day soak to confirm no missed change-stream events before trusting it as the source
  of truth for incremental reindexing.
- [2026-07-09 13:15] — Wrote `incremental_run.py` against staging's already-populated
  tracking table; realized partway through that the cold-start (empty tracking table)
  case wasn't handled and needs its own backfill logic.
- [2026-07-09 17:40] — First backfill attempt as a single transaction hit a statement
  timeout partway through staging's corpus; truncated the partial tracking table and
  redesigned as batched + checkpointed instead of debugging the timeout itself.
- [2026-07-10 16:45] — Confirmed the 3-day change-stream soak test had zero missed
  events. Drafted the batched backfill design; flagged the production migration
  trigger-overhead question for DBA review before writing the migration runbook.
- [2026-07-10 17:10] — Sketched the batch-checkpoint table schema (`batch_id`,
  `last_doc_id`, `completed_at`) so a killed backfill process can resume from the last
  completed batch instead of restarting from zero; not yet implemented.
- [2026-07-10 17:35] — Asked the on-call rotation owner whether the backfill should be a
  one-shot job or a standing reconciliation process; no answer yet, tracked as the
  second open question above rather than blocking on it before writing the backfill code.
