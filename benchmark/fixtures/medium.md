---
schema_version: 1
last_updated: 2026-07-09T11:20:00Z
project: atlas-notifications-service
branch: feat/push-retry-backoff
commit_sha: 3d7c1e9a2b4f6081ce5a9d3b7f102468ace13579
status: in-progress
goal: Add exponential backoff with jitter to the push notification retry queue so a downstream outage doesn't cause a thundering-herd retry storm.
next_step: Wire the new backoff calculator into the SQS consumer's retry path and add a metric for retry-queue depth.
blockers_count: 1
---

# HANDOFF

## Goal

The push notification service currently retries failed deliveries on a fixed 5-second
interval with no jitter, which means a downstream provider outage causes every failed
message to retry at once — creating a self-inflicted thundering herd the moment the
provider recovers. This work adds exponential backoff with jitter to the retry queue.

---

## Current State

| Area / File | Status | Notes |
| --- | --- | --- |
| `src/retry/backoff.ts` | Done | Exponential backoff calculator with full jitter, capped at 5 minutes. Unit tested for edge cases (attempt 0, attempt > cap). |
| `src/retry/queue-consumer.ts` | In progress | Still reads the old fixed-interval config; needs to call `backoff.nextDelay(attempt)` instead. |
| `src/metrics/retry-depth.ts` | Not started | Planned gauge metric for current retry-queue depth, to catch storms early next time. |
| `infra/sqs-redrive-policy.tf` | Done | Raised maxReceiveCount from 3 to 8 to accommodate the longer backoff window before dead-lettering. |
| `test/retry/backoff.test.ts` | Done | 14 cases, all passing. |

---

## What NOT to Retry

- **Applying jitter at the SQS visibility-timeout level instead of in application code**
  — failed because: SQS visibility timeouts are set at send time and can't be
  dynamically recalculated per-attempt without re-sending the message, which would
  duplicate delivery tracking. Application-level backoff before re-enqueueing is simpler
  and keeps a single source of truth for attempt count.

---

## Decisions Made

- **Full jitter (`random(0, min(cap, base * 2^attempt))`) over decorrelated jitter** —
  reason: full jitter is simpler to reason about and test deterministically with a
  seeded RNG in unit tests; the marginal smoothing benefit of decorrelated jitter wasn't
  worth the added complexity for this queue's traffic volume.
- **5-minute cap on backoff delay** — reason: beyond 5 minutes, a stuck message is more
  likely a permanent failure than a transient outage, and the redrive policy will
  dead-letter it after 8 attempts anyway.

---

## Open Questions / Blockers

- Need product sign-off on whether a message stuck in retry for over 5 minutes should
  notify the on-call channel, or just silently dead-letter per the existing redrive
  policy — waiting on a response before wiring up any new alerting.

---

## Next Step

Wire `backoff.nextDelay(attempt)` into `queue-consumer.ts`'s retry path (currently still
reading the old fixed-interval config), then add the retry-queue-depth gauge metric so a
future storm shows up on the dashboard before it becomes an incident.

---

## Session Log

- [2026-07-07 10:05] — Implemented and unit-tested `backoff.ts`, decided on full jitter
  over decorrelated jitter after comparing test complexity.
- [2026-07-08 14:30] — Raised SQS redrive policy's maxReceiveCount from 3 to 8 in
  Terraform to accommodate the longer retry window; deployed to staging.
- [2026-07-09 11:20] — Started wiring the backoff calculator into the queue consumer;
  paused to ask product about on-call alerting policy before finishing the metric work.
