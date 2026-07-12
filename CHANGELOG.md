# Changelog

Format loosely follows [Keep a Changelog](https://keepachangelog.com/). Kairos and
receipts version independently — receipts is a secondary, linked-but-separate plugin
hosted in the same marketplace (see root `README.md`'s "Relationship to receipts").

## kairos 1.0.0 — 2026-07-12

### Added
- Tiered `HANDOFF.md` continuity file: frontmatter digest (goal, next step, branch,
  commit, blocker count) plus section-aware prose (Current State, What NOT to Retry,
  Decisions Made, Open Questions / Blockers, Session Log).
- `SessionStart` hook auto-injects the digest every session; Goal, What NOT to Retry,
  and Next Step always ride along regardless of file size, the bulkier sections only
  under `HANDOFF_BODY_INJECT_THRESHOLD`, and Session Log is capped to its last 2 entries
  with older entries archived verbatim to `HANDOFF-ARCHIVE.md` past a 10-entry threshold.
- `/kairos` (save/update) and `/kairos-resume` (explicit re-briefing) commands, both
  argument-steerable and diff-summary-confirmed rather than full-reprint.
- Mechanical, zero-LLM git-state checkpoints written by `PreCompact`/`SessionEnd` hooks
  to `.handoff/checkpoint.json`, cross-checked against a stale "Next Step" in
  `/kairos-resume`'s drift detection.
- Drift detection: recorded `branch`/`commit_sha` checked against the real working tree
  on every session start and manual resume.
- Threshold-triggered consolidation for "What NOT to Retry"/"Decisions Made" (~12
  entries) — supersede/no-longer-applicable entries get archived verbatim, never
  silently dropped.
- Test suite (`npm test`, 9/9 files) and offline benchmark (`npm run benchmark`)
  measuring real char/token savings from section-aware tiering across small/medium/large
  fixtures.

### Changed
- Session Log and resume-briefing tone rewritten to stay strictly in past tense —
  historical `HANDOFF.md` content is never framed as the current session's own momentum.
- `renderCappedSection` truncation direction fixed: per-section char caps now keep the
  most recent (tail) content instead of the oldest, since "What NOT to Retry"/"Decisions
  Made" accumulate over time and the newest entries are the most load-bearing.

### Removed
- `/kairos-start` and its `session_scope`/`session_started_at` fields — added and
  removed in the same stretch of work without a single session using it in between;
  premature surface ahead of validated need.

## receipts 0.1.0 — 2026-07-11

### Added
- `UserPromptSubmit` / `PostToolUse` / `Stop` hook chain building a per-turn tool-call
  ledger and cross-checking claims in the assistant's final text (test-pass,
  file-modified/bug-fix, build-pass) against that ledger. Pure regex, zero LLM calls,
  non-blocking (never uses `decision: "block"`).
- Test suite (24 assertions across 9 files) including a labeled claim-detection corpus
  and a manifest-contract test.
- Offline benchmark measuring hook latency and detector precision/recall/F1.

### Known issue / status
- **Hooks shelved as of 2026-07-11.** The `Stop` hook's regex claim-detector produced
  repeated false positives — mismatching quotes, third-party attributions, and explicit
  disclaimers as first-person assertions — costing more conversational turns than the
  checks were worth. `hooks/hooks.json` currently registers zero active hooks; installing
  the plugin is safe but inert. Re-enable only once `hooks/scripts/lib/claims.js` can
  reliably distinguish those cases. See `receipts/README.md` for detail.

## Unreleased / repo-level

### Changed
- Marketplace renamed `praxis` → `handoff` (briefly `kairos` in between, corrected same
  session once the collision was spotted): naming it after the primary plugin it also
  contains (`kairos`) created a three-way collision — repo, marketplace, and one of its
  two plugins all reading as "kairos" — that made receipts look like an orphan bolted
  onto the kairos plugin's own namespace rather than a sibling inside a shared
  marketplace. `handoff` reuses this repo's existing precedent (the file/repo concept is
  the tool-agnostic "handoff", `kairos`/`receipts` are the branded plugins living inside
  it) and is distinct from both plugin names. Install commands are now
  `/plugin install kairos@handoff` and `/plugin install receipts@handoff`. kairos remains
  the primary plugin; receipts remains secondary, linked, and not the start of a broader
  plugin family (no third plugin is planned).
