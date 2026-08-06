# CLAUDE.md

Project-level rules for working in this repo (the `handoff` marketplace).
Unlike `HANDOFF.md` — which is local, gitignored, session-scratch state that gets
overwritten every `/handoff` run — this file is committed and persistent. Put rules here
that need to survive a `HANDOFF.md` rewrite, not session narrative.

## Scope discipline

handoff's core continuity mechanism (tiered `HANDOFF.md` digest, `SessionStart` injection,
`/handoff` / `/handoff-resume`, mechanical checkpoints) has only recently gotten real
session-over-session use. A prior stretch of work added a second command surface
(`/kairos-start`) and a second plugin (`receipts`) before the first addition had been
exercised live even once. Both were walked back; `receipts` was deleted outright on
2026-08-06, having sat inert for four weeks.

**Rule:** do not add a new command, a new plugin, or new capability to this repo until
the existing mechanism has demonstrated real ordinary-session use. A fix, a test, a
benchmark, or a doc change that hardens something that already exists is always in
scope. A new capability is not, unless the user explicitly reopens that question in the
current conversation — a past session agreeing to "revisit later" is not the same as
reopening it now.

## What "proven" means here

Claims about whether handoff's mechanism works must be backed by something mechanical —
a test run, a benchmark number, a diff between recorded and actual git state — never by
an LLM judging its own output. This project does not call any LLM API from a hook,
checkpoint script, or benchmark/eval script, and that extends to how correctness claims
get made in general: if a claim about this codebase's behavior can't be backed by a
command's actual output, don't state it as fact.

Concrete example from this repo's own history: a research pass once claimed
`HANDOFF.md`'s recorded `commit_sha` was 41 characters (an invalid SHA length) as a
plausible-sounding bug. Running `grep ... | wc -c` showed it was actually a valid
40-character SHA — the claim was wrong. The fix wasn't to trust the claim less next
time, it was to always run the one-line check before writing the claim down at all.

## Hardening priorities over new features

Current focus, in rough order: closing gaps found through real use of the existing
mechanism (see `HANDOFF.md`'s "What NOT to Retry" and "Open Questions / Blockers" for
the live list), then mechanical test/benchmark coverage for those fixes, then validating
the mechanism on a repo other than this one to rule out overfitting to its own dogfooding.
Only after that does expanding scope (a second plugin, marketplace publishing, etc.)
become worth discussing again.
