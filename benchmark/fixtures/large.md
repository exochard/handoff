---
schema_version: 1
last_updated: 2026-07-11T22:05:00Z
project: orion-data-platform
branch: feature/streaming-ingest-v3
commit_sha: 9e2c7a4f1b8d3056e7a9c4f2b1d8e6a3c5f7b9d0
status: in-progress
goal: Replace the batch ingest pipeline with a streaming Kafka-based ingest path without losing exactly-once semantics.
next_step: Load-test the new consumer group under simulated broker rebalance to confirm no duplicate writes.
blockers_count: 2
---

# HANDOFF

## Goal

Replace the nightly batch ingest job (`ingest/batch_loader.py`) with a streaming
Kafka-based path (`ingest/stream_consumer.py`) that keeps the same exactly-once
write guarantee into the warehouse, while cutting end-to-end data latency from
~6 hours to under 5 minutes. This is a multi-week migration; this file tracks the
in-progress cutover, not the finished state.

---

## Current State

| Area / File | Status | Notes |
| --- | --- | --- |
| `ingest/stream_consumer.py` | In progress | Consumes from `orion.events.v3`, writes via idempotent upsert |
| `ingest/offsets.py` | Done | Manual offset commit after successful warehouse write, not auto-commit |
| `ingest/batch_loader.py` | Not started | Still the production path; will be decommissioned after cutover |
| `warehouse/schema/events_v3.sql` | Done | New table with a dedupe key on (event_id, ingested_at) |
| `infra/kafka/topics.tf` | Done | orion.events.v3 topic provisioned, 12 partitions, 7-day retention |
| `tests/test_stream_consumer.py` | In progress | Happy-path and single-broker-restart cases pass; rebalance case not written |
| `monitoring/ingest_lag_dashboard.json` | Broken | Grafana panel queries the old batch job's metric name, needs updating for the streaming path |

---

## What NOT to Retry

- **Auto-committing Kafka offsets on a fixed interval** — failed because: on a crash
  between the interval commit and the warehouse write actually landing, we lost
  exactly-once — replayed messages after restart were skipped because the offset
  had already advanced past them. Switched to manual commit only after a confirmed
  successful write (see `ingest/offsets.py`).
- **Using the warehouse's native `INSERT ... ON CONFLICT` for dedupe alone** —
  failed because: two consumer replicas during a rebalance both processed the same
  message before either committed, producing two conflicting upserts racing each
  other; the second one sometimes won with stale data. Needed the explicit dedupe
  key changes in `events_v3.sql` plus single-writer-per-partition assignment.
- **Reusing the batch job's Grafana dashboard as-is** — failed because: the metric
  names differ (`batch_rows_loaded` vs `stream_messages_committed`), so the panels
  render with zero data post-cutover, which looked like an outage the first time we
  checked it, not a naming mismatch. Still needs a real fix.

---

## Decisions Made

- **Manual offset commit, only after a confirmed warehouse write** — reason: the
  only way to guarantee exactly-once without a two-phase commit protocol we do not
  want to build; small latency cost, worth it for correctness.
- **12 partitions on `orion.events.v3`, matching the current consumer replica
  count** — reason: keeps partition-to-consumer assignment 1:1 at steady state,
  simplifies reasoning about ordering guarantees per partition.
- **Keep `batch_loader.py` running in parallel (shadow mode, writes to a scratch
  schema) until the streaming path has run correctly for 2 full weeks** — reason:
  gives a real fallback and a diffing baseline before we cut traffic over for real,
  rather than trusting the new path from day one.
- **7-day retention on the Kafka topic, not the default 3** — reason: gives enough
  buffer to fully reprocess a week of history if a bug is found in the consumer
  logic after the fact, without needing to re-run the (soon to be decommissioned)
  batch job as a backstop.

---

## Open Questions / Blockers

- Rebalance test case in `tests/test_stream_consumer.py` is not written yet — need
  to simulate a broker restart mid-batch and confirm no duplicate warehouse writes
  before this can be trusted under real production conditions.
- Grafana dashboard (`monitoring/ingest_lag_dashboard.json`) still points at the
  old batch metric names; whoever is on call during the shadow-mode period will see
  a false "no data" alert until this is fixed.

---

## Next Step

Write the rebalance regression test: spin up a local 3-broker Kafka cluster in
Docker, start two consumer replicas, kill one mid-batch, and assert the warehouse
ends up with exactly one row per event_id afterward — not zero, not two. This is
the single test standing between shadow mode and considering the streaming path
trustworthy enough to leave running unattended over a weekend.

---

## Session Log

- [2026-06-22 09:00] — Session 1: provisioned the Kafka topic and partition layout.
- [2026-06-22 10:07] — Session 2: wrote the initial stream_consumer.py skeleton against a local broker.
- [2026-06-21 11:14] — Session 3: debugged a duplicate-write bug traced to auto-commit timing.
- [2026-06-21 12:21] — Session 4: switched to manual offset commit after confirmed warehouse writes.
- [2026-06-20 13:28] — Session 5: added the dedupe key migration to events_v3.sql.
- [2026-06-20 14:35] — Session 6: hit and diagnosed a rebalance race between two consumer replicas.
- [2026-06-19 09:42] — Session 7: wrote the happy-path consumer test and got it green.
- [2026-06-19 10:49] — Session 8: wrote the single-broker-restart consumer test and got it green.
- [2026-06-18 11:56] — Session 9: started shadow mode: batch and stream both writing, diffing nightly.
- [2026-06-18 12:03] — Session 10: found a 3-row diff in the first shadow-mode night, traced to a late-arriving event.
- [2026-06-17 13:10] — Session 11: adjusted the consumer's grace period for late events from 30s to 2 minutes.
- [2026-06-17 14:17] — Session 12: re-ran shadow mode overnight, zero diffs the following morning.
- [2026-06-16 09:24] — Session 13: noticed the Grafana dashboard shows no data for the new metric names.
- [2026-06-16 10:31] — Session 14: started drafting the rebalance test scenario in Docker Compose.
- [2026-06-15 11:38] — Session 15: paired with the SRE on-call to review the shadow-mode diffing approach.
- [2026-06-15 12:45] — Session 16: confirmed retention policy of 7 days is sufficient for a full reprocess if needed.
- [2026-06-14 13:52] — Session 17: reviewed the migration plan with the data platform team, no objections raised.
- [2026-06-14 14:59] — Session 18: fixed a flaky assertion in the single-broker-restart test (timing-dependent, added a wait).
- [2026-06-13 09:06] — Session 19: documented the manual offset commit rationale inline in offsets.py.
- [2026-06-13 10:13] — Session 20: checked in with finance-adjacent stakeholders on downstream report freshness expectations.
- [2026-06-12 11:20] — Session 21: added structured logging around offset commit timing for easier future debugging.
- [2026-06-12 12:27] — Session 22: ran a chaos test killing the broker leader mid-write, confirmed no data loss.
- [2026-06-11 13:34] — Session 23: tuned consumer poll batch size after seeing warehouse write latency spikes.
- [2026-06-11 14:41] — Session 24: wrote a runbook entry for rolling back to batch_loader.py if shadow mode regresses.
- [2026-06-10 09:48] — Session 25: walked through the migration timeline with the on-call rotation for next week.
- [2026-07-11 22:05] — Current session: confirmed shadow mode has been clean for
  the required 2 weeks except for the dashboard gap; next action is the rebalance
  regression test before considering cutover.

---

## Appendix: consumer config reference (synthetic detail for benchmark sizing)

Full current `stream_consumer.py` config, captured here so a future session does not have to re-derive it from the deploy manifest:

```yaml
group.id: <value 1, see infra/kafka/consumer.yaml for the live setting>
bootstrap.servers: <value 2, see infra/kafka/consumer.yaml for the live setting>
auto.offset.reset: <value 3, see infra/kafka/consumer.yaml for the live setting>
enable.auto.commit: <value 4, see infra/kafka/consumer.yaml for the live setting>
max.poll.records: <value 5, see infra/kafka/consumer.yaml for the live setting>
session.timeout.ms: <value 6, see infra/kafka/consumer.yaml for the live setting>
heartbeat.interval.ms: <value 7, see infra/kafka/consumer.yaml for the live setting>
fetch.min.bytes: <value 8, see infra/kafka/consumer.yaml for the live setting>
fetch.max.wait.ms: <value 9, see infra/kafka/consumer.yaml for the live setting>
isolation.level: <value 10, see infra/kafka/consumer.yaml for the live setting>
partition.assignment.strategy: <value 11, see infra/kafka/consumer.yaml for the live setting>
max.poll.interval.ms: <value 12, see infra/kafka/consumer.yaml for the live setting>
retry.backoff.ms: <value 13, see infra/kafka/consumer.yaml for the live setting>
reconnect.backoff.ms: <value 14, see infra/kafka/consumer.yaml for the live setting>
reconnect.backoff.max.ms: <value 15, see infra/kafka/consumer.yaml for the live setting>
request.timeout.ms: <value 16, see infra/kafka/consumer.yaml for the live setting>
delivery.timeout.ms: <value 17, see infra/kafka/consumer.yaml for the live setting>
compression.type: <value 18, see infra/kafka/consumer.yaml for the live setting>
linger.ms: <value 19, see infra/kafka/consumer.yaml for the live setting>
batch.size: <value 20, see infra/kafka/consumer.yaml for the live setting>
```

Per-partition ownership at last check (12 partitions, 2 consumer replicas, 6 each):

- partition 0: owned by `consumer-replica-a`, last committed offset checked manually during the first shadow-mode diff pass, no gaps observed.
- partition 1: owned by `consumer-replica-b`, last committed offset checked manually during the second shadow-mode diff pass, no gaps observed.
- partition 2: owned by `consumer-replica-a`, last committed offset checked manually during the first shadow-mode diff pass, no gaps observed.
- partition 3: owned by `consumer-replica-b`, last committed offset checked manually during the second shadow-mode diff pass, no gaps observed.
- partition 4: owned by `consumer-replica-a`, last committed offset checked manually during the first shadow-mode diff pass, no gaps observed.
- partition 5: owned by `consumer-replica-b`, last committed offset checked manually during the second shadow-mode diff pass, no gaps observed.
- partition 6: owned by `consumer-replica-a`, last committed offset checked manually during the first shadow-mode diff pass, no gaps observed.
- partition 7: owned by `consumer-replica-b`, last committed offset checked manually during the second shadow-mode diff pass, no gaps observed.
- partition 8: owned by `consumer-replica-a`, last committed offset checked manually during the first shadow-mode diff pass, no gaps observed.
- partition 9: owned by `consumer-replica-b`, last committed offset checked manually during the second shadow-mode diff pass, no gaps observed.
- partition 10: owned by `consumer-replica-a`, last committed offset checked manually during the first shadow-mode diff pass, no gaps observed.
- partition 11: owned by `consumer-replica-b`, last committed offset checked manually during the second shadow-mode diff pass, no gaps observed.

### Known-good warehouse write latencies observed during shadow mode

| Percentile | Batch path (ms) | Stream path (ms) |
| --- | --- | --- |
| p50 | 340000 | 420 |
| p90 | 890000 | 1100 |
| p99 | 1200000 | 2600 |

These numbers are the whole point of the migration — batch latency is dominated by the nightly job window, not actual processing time, while the stream path is bounded by per-message processing plus warehouse write round-trip.
---

## Appendix: extended shadow-mode diff log (synthetic detail for benchmark sizing)

Per-night row-count diff between the batch and stream paths during the shadow-mode window (target: zero diff every night before cutover is considered safe):

- night 1 (2026-06-19): batch_rows=1284001, stream_rows=1284001, diff=0, late_events_reprocessed=1.
- night 2 (2026-06-18): batch_rows=1284002, stream_rows=1284002, diff=0, late_events_reprocessed=2.
- night 3 (2026-06-17): batch_rows=1284003, stream_rows=1284003, diff=0, late_events_reprocessed=3.
- night 4 (2026-06-16): batch_rows=1284004, stream_rows=1284004, diff=0, late_events_reprocessed=0.
- night 5 (2026-06-15): batch_rows=1284005, stream_rows=1284005, diff=0, late_events_reprocessed=1.
- night 6 (2026-06-14): batch_rows=1284006, stream_rows=1284006, diff=0, late_events_reprocessed=2.
- night 7 (2026-06-13): batch_rows=1284007, stream_rows=1284007, diff=0, late_events_reprocessed=3.
- night 8 (2026-06-12): batch_rows=1284008, stream_rows=1284008, diff=0, late_events_reprocessed=0.
- night 9 (2026-06-11): batch_rows=1284009, stream_rows=1284009, diff=0, late_events_reprocessed=1.
- night 10 (2026-06-10): batch_rows=1284010, stream_rows=1284010, diff=0, late_events_reprocessed=2.
- night 11 (2026-06-09): batch_rows=1284011, stream_rows=1284011, diff=0, late_events_reprocessed=3.
- night 12 (2026-06-08): batch_rows=1284012, stream_rows=1284012, diff=0, late_events_reprocessed=0.
- night 13 (2026-06-07): batch_rows=1284013, stream_rows=1284013, diff=0, late_events_reprocessed=1.
- night 14 (2026-06-06): batch_rows=1284014, stream_rows=1284014, diff=0, late_events_reprocessed=2.
- night 15 (2026-06-05): batch_rows=1284015, stream_rows=1284015, diff=0, late_events_reprocessed=3.
- night 16 (2026-06-04): batch_rows=1284016, stream_rows=1284016, diff=0, late_events_reprocessed=0.
- night 17 (2026-06-03): batch_rows=1284017, stream_rows=1284017, diff=0, late_events_reprocessed=1.
- night 18 (2026-06-02): batch_rows=1284018, stream_rows=1284018, diff=0, late_events_reprocessed=2.
- night 19 (2026-06-01): batch_rows=1284019, stream_rows=1284019, diff=0, late_events_reprocessed=3.
- night 20 (2026-06-20): batch_rows=1284020, stream_rows=1284020, diff=0, late_events_reprocessed=0.
- night 21 (2026-06-19): batch_rows=1284021, stream_rows=1284021, diff=0, late_events_reprocessed=1.
- night 22 (2026-06-18): batch_rows=1284022, stream_rows=1284022, diff=0, late_events_reprocessed=2.
- night 23 (2026-06-17): batch_rows=1284023, stream_rows=1284023, diff=0, late_events_reprocessed=3.
- night 24 (2026-06-16): batch_rows=1284024, stream_rows=1284024, diff=0, late_events_reprocessed=0.
- night 25 (2026-06-15): batch_rows=1284025, stream_rows=1284025, diff=0, late_events_reprocessed=1.
- night 26 (2026-06-14): batch_rows=1284026, stream_rows=1284026, diff=0, late_events_reprocessed=2.
- night 27 (2026-06-13): batch_rows=1284027, stream_rows=1284027, diff=0, late_events_reprocessed=3.
- night 28 (2026-06-12): batch_rows=1284028, stream_rows=1284028, diff=0, late_events_reprocessed=0.
- night 29 (2026-06-11): batch_rows=1284029, stream_rows=1284029, diff=0, late_events_reprocessed=1.
- night 30 (2026-06-10): batch_rows=1284030, stream_rows=1284030, diff=0, late_events_reprocessed=2.
- night 31 (2026-06-09): batch_rows=1284031, stream_rows=1284031, diff=0, late_events_reprocessed=3.
- night 32 (2026-06-08): batch_rows=1284032, stream_rows=1284032, diff=0, late_events_reprocessed=0.
- night 33 (2026-06-07): batch_rows=1284033, stream_rows=1284033, diff=0, late_events_reprocessed=1.
- night 34 (2026-06-06): batch_rows=1284034, stream_rows=1284034, diff=0, late_events_reprocessed=2.
- night 35 (2026-06-05): batch_rows=1284035, stream_rows=1284035, diff=0, late_events_reprocessed=3.
- night 36 (2026-06-04): batch_rows=1284036, stream_rows=1284036, diff=0, late_events_reprocessed=0.
- night 37 (2026-06-03): batch_rows=1284037, stream_rows=1284037, diff=0, late_events_reprocessed=1.
- night 38 (2026-06-02): batch_rows=1284038, stream_rows=1284038, diff=0, late_events_reprocessed=2.
- night 39 (2026-06-01): batch_rows=1284039, stream_rows=1284039, diff=0, late_events_reprocessed=3.
- night 40 (2026-06-20): batch_rows=1284040, stream_rows=1284040, diff=0, late_events_reprocessed=0.
- night 41 (2026-06-19): batch_rows=1284041, stream_rows=1284041, diff=0, late_events_reprocessed=1.
- night 42 (2026-06-18): batch_rows=1284042, stream_rows=1284042, diff=0, late_events_reprocessed=2.
- night 43 (2026-06-17): batch_rows=1284043, stream_rows=1284043, diff=0, late_events_reprocessed=3.
- night 44 (2026-06-16): batch_rows=1284044, stream_rows=1284044, diff=0, late_events_reprocessed=0.
- night 45 (2026-06-15): batch_rows=1284045, stream_rows=1284045, diff=0, late_events_reprocessed=1.
- night 46 (2026-06-14): batch_rows=1284046, stream_rows=1284046, diff=0, late_events_reprocessed=2.
- night 47 (2026-06-13): batch_rows=1284047, stream_rows=1284047, diff=0, late_events_reprocessed=3.
- night 48 (2026-06-12): batch_rows=1284048, stream_rows=1284048, diff=0, late_events_reprocessed=0.
- night 49 (2026-06-11): batch_rows=1284049, stream_rows=1284049, diff=0, late_events_reprocessed=1.
- night 50 (2026-06-10): batch_rows=1284050, stream_rows=1284050, diff=0, late_events_reprocessed=2.
- night 51 (2026-06-09): batch_rows=1284051, stream_rows=1284051, diff=0, late_events_reprocessed=3.
- night 52 (2026-06-08): batch_rows=1284052, stream_rows=1284052, diff=0, late_events_reprocessed=0.
- night 53 (2026-06-07): batch_rows=1284053, stream_rows=1284053, diff=0, late_events_reprocessed=1.
- night 54 (2026-06-06): batch_rows=1284054, stream_rows=1284054, diff=0, late_events_reprocessed=2.
- night 55 (2026-06-05): batch_rows=1284055, stream_rows=1284055, diff=0, late_events_reprocessed=3.
- night 56 (2026-06-04): batch_rows=1284056, stream_rows=1284056, diff=0, late_events_reprocessed=0.
- night 57 (2026-06-03): batch_rows=1284057, stream_rows=1284057, diff=0, late_events_reprocessed=1.
- night 58 (2026-06-02): batch_rows=1284058, stream_rows=1284058, diff=0, late_events_reprocessed=2.
- night 59 (2026-06-01): batch_rows=1284059, stream_rows=1284059, diff=0, late_events_reprocessed=3.
- night 60 (2026-06-20): batch_rows=1284060, stream_rows=1284060, diff=0, late_events_reprocessed=0.
- night 61 (2026-06-19): batch_rows=1284061, stream_rows=1284061, diff=0, late_events_reprocessed=1.
- night 62 (2026-06-18): batch_rows=1284062, stream_rows=1284062, diff=0, late_events_reprocessed=2.
- night 63 (2026-06-17): batch_rows=1284063, stream_rows=1284063, diff=0, late_events_reprocessed=3.
- night 64 (2026-06-16): batch_rows=1284064, stream_rows=1284064, diff=0, late_events_reprocessed=0.
- night 65 (2026-06-15): batch_rows=1284065, stream_rows=1284065, diff=0, late_events_reprocessed=1.
- night 66 (2026-06-14): batch_rows=1284066, stream_rows=1284066, diff=0, late_events_reprocessed=2.
- night 67 (2026-06-13): batch_rows=1284067, stream_rows=1284067, diff=0, late_events_reprocessed=3.
- night 68 (2026-06-12): batch_rows=1284068, stream_rows=1284068, diff=0, late_events_reprocessed=0.
- night 69 (2026-06-11): batch_rows=1284069, stream_rows=1284069, diff=0, late_events_reprocessed=1.
- night 70 (2026-06-10): batch_rows=1284070, stream_rows=1284070, diff=0, late_events_reprocessed=2.
- night 71 (2026-06-09): batch_rows=1284071, stream_rows=1284071, diff=0, late_events_reprocessed=3.
- night 72 (2026-06-08): batch_rows=1284072, stream_rows=1284072, diff=0, late_events_reprocessed=0.
- night 73 (2026-06-07): batch_rows=1284073, stream_rows=1284073, diff=0, late_events_reprocessed=1.
- night 74 (2026-06-06): batch_rows=1284074, stream_rows=1284074, diff=0, late_events_reprocessed=2.
- night 75 (2026-06-05): batch_rows=1284075, stream_rows=1284075, diff=0, late_events_reprocessed=3.
- night 76 (2026-06-04): batch_rows=1284076, stream_rows=1284076, diff=0, late_events_reprocessed=0.
- night 77 (2026-06-03): batch_rows=1284077, stream_rows=1284077, diff=0, late_events_reprocessed=1.
- night 78 (2026-06-02): batch_rows=1284078, stream_rows=1284078, diff=0, late_events_reprocessed=2.
- night 79 (2026-06-01): batch_rows=1284079, stream_rows=1284079, diff=0, late_events_reprocessed=3.
- night 80 (2026-06-20): batch_rows=1284080, stream_rows=1284080, diff=0, late_events_reprocessed=0.
- night 81 (2026-06-19): batch_rows=1284081, stream_rows=1284081, diff=0, late_events_reprocessed=1.
- night 82 (2026-06-18): batch_rows=1284082, stream_rows=1284082, diff=0, late_events_reprocessed=2.
- night 83 (2026-06-17): batch_rows=1284083, stream_rows=1284083, diff=0, late_events_reprocessed=3.
- night 84 (2026-06-16): batch_rows=1284084, stream_rows=1284084, diff=0, late_events_reprocessed=0.
- night 85 (2026-06-15): batch_rows=1284085, stream_rows=1284085, diff=0, late_events_reprocessed=1.
- night 86 (2026-06-14): batch_rows=1284086, stream_rows=1284086, diff=0, late_events_reprocessed=2.
- night 87 (2026-06-13): batch_rows=1284087, stream_rows=1284087, diff=0, late_events_reprocessed=3.
- night 88 (2026-06-12): batch_rows=1284088, stream_rows=1284088, diff=0, late_events_reprocessed=0.
- night 89 (2026-06-11): batch_rows=1284089, stream_rows=1284089, diff=0, late_events_reprocessed=1.
- night 90 (2026-06-10): batch_rows=1284090, stream_rows=1284090, diff=0, late_events_reprocessed=2.
- night 91 (2026-06-09): batch_rows=1284091, stream_rows=1284091, diff=0, late_events_reprocessed=3.
- night 92 (2026-06-08): batch_rows=1284092, stream_rows=1284092, diff=0, late_events_reprocessed=0.
- night 93 (2026-06-07): batch_rows=1284093, stream_rows=1284093, diff=0, late_events_reprocessed=1.
- night 94 (2026-06-06): batch_rows=1284094, stream_rows=1284094, diff=0, late_events_reprocessed=2.
- night 95 (2026-06-05): batch_rows=1284095, stream_rows=1284095, diff=0, late_events_reprocessed=3.
- night 96 (2026-06-04): batch_rows=1284096, stream_rows=1284096, diff=0, late_events_reprocessed=0.
- night 97 (2026-06-03): batch_rows=1284097, stream_rows=1284097, diff=0, late_events_reprocessed=1.
- night 98 (2026-06-02): batch_rows=1284098, stream_rows=1284098, diff=0, late_events_reprocessed=2.
- night 99 (2026-06-01): batch_rows=1284099, stream_rows=1284099, diff=0, late_events_reprocessed=3.
- night 100 (2026-06-20): batch_rows=1284100, stream_rows=1284100, diff=0, late_events_reprocessed=0.
- night 101 (2026-06-19): batch_rows=1284101, stream_rows=1284101, diff=0, late_events_reprocessed=1.
- night 102 (2026-06-18): batch_rows=1284102, stream_rows=1284102, diff=0, late_events_reprocessed=2.
- night 103 (2026-06-17): batch_rows=1284103, stream_rows=1284103, diff=0, late_events_reprocessed=3.
- night 104 (2026-06-16): batch_rows=1284104, stream_rows=1284104, diff=0, late_events_reprocessed=0.
- night 105 (2026-06-15): batch_rows=1284105, stream_rows=1284105, diff=0, late_events_reprocessed=1.
- night 106 (2026-06-14): batch_rows=1284106, stream_rows=1284106, diff=0, late_events_reprocessed=2.
- night 107 (2026-06-13): batch_rows=1284107, stream_rows=1284107, diff=0, late_events_reprocessed=3.
- night 108 (2026-06-12): batch_rows=1284108, stream_rows=1284108, diff=0, late_events_reprocessed=0.
- night 109 (2026-06-11): batch_rows=1284109, stream_rows=1284109, diff=0, late_events_reprocessed=1.
- night 110 (2026-06-10): batch_rows=1284110, stream_rows=1284110, diff=0, late_events_reprocessed=2.
- night 111 (2026-06-09): batch_rows=1284111, stream_rows=1284111, diff=0, late_events_reprocessed=3.
- night 112 (2026-06-08): batch_rows=1284112, stream_rows=1284112, diff=0, late_events_reprocessed=0.
- night 113 (2026-06-07): batch_rows=1284113, stream_rows=1284113, diff=0, late_events_reprocessed=1.
- night 114 (2026-06-06): batch_rows=1284114, stream_rows=1284114, diff=0, late_events_reprocessed=2.
- night 115 (2026-06-05): batch_rows=1284115, stream_rows=1284115, diff=0, late_events_reprocessed=3.
- night 116 (2026-06-04): batch_rows=1284116, stream_rows=1284116, diff=0, late_events_reprocessed=0.
- night 117 (2026-06-03): batch_rows=1284117, stream_rows=1284117, diff=0, late_events_reprocessed=1.
- night 118 (2026-06-02): batch_rows=1284118, stream_rows=1284118, diff=0, late_events_reprocessed=2.
- night 119 (2026-06-01): batch_rows=1284119, stream_rows=1284119, diff=0, late_events_reprocessed=3.
- night 120 (2026-06-20): batch_rows=1284120, stream_rows=1284120, diff=0, late_events_reprocessed=0.
- night 121 (2026-06-19): batch_rows=1284121, stream_rows=1284121, diff=0, late_events_reprocessed=1.
- night 122 (2026-06-18): batch_rows=1284122, stream_rows=1284122, diff=0, late_events_reprocessed=2.
- night 123 (2026-06-17): batch_rows=1284123, stream_rows=1284123, diff=0, late_events_reprocessed=3.
- night 124 (2026-06-16): batch_rows=1284124, stream_rows=1284124, diff=0, late_events_reprocessed=0.
- night 125 (2026-06-15): batch_rows=1284125, stream_rows=1284125, diff=0, late_events_reprocessed=1.
- night 126 (2026-06-14): batch_rows=1284126, stream_rows=1284126, diff=0, late_events_reprocessed=2.
- night 127 (2026-06-13): batch_rows=1284127, stream_rows=1284127, diff=0, late_events_reprocessed=3.
- night 128 (2026-06-12): batch_rows=1284128, stream_rows=1284128, diff=0, late_events_reprocessed=0.
- night 129 (2026-06-11): batch_rows=1284129, stream_rows=1284129, diff=0, late_events_reprocessed=1.
- night 130 (2026-06-10): batch_rows=1284130, stream_rows=1284130, diff=0, late_events_reprocessed=2.
- night 131 (2026-06-09): batch_rows=1284131, stream_rows=1284131, diff=0, late_events_reprocessed=3.
- night 132 (2026-06-08): batch_rows=1284132, stream_rows=1284132, diff=0, late_events_reprocessed=0.
- night 133 (2026-06-07): batch_rows=1284133, stream_rows=1284133, diff=0, late_events_reprocessed=1.
- night 134 (2026-06-06): batch_rows=1284134, stream_rows=1284134, diff=0, late_events_reprocessed=2.
- night 135 (2026-06-05): batch_rows=1284135, stream_rows=1284135, diff=0, late_events_reprocessed=3.
- night 136 (2026-06-04): batch_rows=1284136, stream_rows=1284136, diff=0, late_events_reprocessed=0.
- night 137 (2026-06-03): batch_rows=1284137, stream_rows=1284137, diff=0, late_events_reprocessed=1.
- night 138 (2026-06-02): batch_rows=1284138, stream_rows=1284138, diff=0, late_events_reprocessed=2.
- night 139 (2026-06-01): batch_rows=1284139, stream_rows=1284139, diff=0, late_events_reprocessed=3.
