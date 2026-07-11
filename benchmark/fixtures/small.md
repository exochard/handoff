---
schema_version: 1
last_updated: 2026-07-10T09:15:00Z
project: acme-billing-service
branch: fix/invoice-rounding
commit_sha: 1f4a9d2ce6b0783a5e21f9c4d6a8b3e7f0c1d2a3
status: in-progress
goal: Fix invoice totals rounding to the wrong cent on multi-currency carts.
next_step: Add a regression test for the JPY (zero-decimal) case, then rerun the suite.
blockers_count: 1
---

# HANDOFF

## Goal

Fix invoice totals rounding to the wrong cent when a cart mixes currencies. Root cause
suspected in `pricing/round.ts`.

---

## Current State

| Area / File | Status | Notes |
| --- | --- | --- |
| `pricing/round.ts` | In progress | Found the bug: uses `Math.round` on already-rounded subtotals |
| `pricing/round.test.ts` | In progress | USD/EUR cases pass, JPY case not written yet |

---

## What NOT to Retry

- **Fixing it by rounding at display time instead of at calculation time** — failed
  because: totals used in downstream tax calculations still had drift; must fix at the
  source.

---

## Decisions Made

- **Round once, at the final total, not per line item** — reason: matches how the
  payment processor rounds on their end, avoids off-by-one-cent mismatches downstream.

---

## Open Questions / Blockers

- Need confirmation from finance on whether JPY should round to 0 decimals or 2 —
  currently assuming 0 per ISO 4217 but haven't verified against their invoicing rules.

---

## Next Step

Add a regression test for the JPY (zero-decimal currency) case in `pricing/round.test.ts`,
then rerun the full pricing suite before touching anything else.

---

## Session Log

- [2026-07-10 09:15] — Traced the rounding bug to `pricing/round.ts`; USD/EUR test cases
  now pass. JPY case still needed before this can ship.
