---
description: Show the current turn's tool-call ledger and the last claim-verification result.
---

# Receipts Diagnostic Command

Receipts works automatically in the background (via `UserPromptSubmit`/`PostToolUse`/
`Stop` hooks) — this command exists purely so you can inspect what it's actually seeing,
for transparency and debugging when a warning seems wrong or seems missing.

## Process

### Step 1: Resolve the project root and find the current ledger

Resolve the project root the same way Kairos does (`git rev-parse --show-toplevel`, or
cwd if not a git repo). The ledger lives at `<root>/.receipts/ledger-<session_id>.json`,
one file per session. Since this command runs inside the live session, its own ledger
file is always the most recently modified one:

```
ls -t <root>/.receipts/ledger-*.json 2>/dev/null | head -1
```

If that produces no output, report:

```
No receipts ledger found at [resolved root]/.receipts/ — either receipts hasn't run any
turns in this project yet, or the plugin isn't installed/reloaded in this session.
```

Then stop.

### Step 2: Read and report the ledger

Read the file found in Step 1 and report, in this format:

```
RECEIPTS LEDGER: [path]
════════════════════════════════════════════════

TURN STARTED: [turn_started_at]
LAST UPDATED: [updated_at]

TOOL CALLS THIS TURN:
[for each entry: seq. tool (category) — detail [outcome], or just "seq. tool (other)" when category is "other"]

LAST CHECK:
[if last_check is null: "No claim check has run yet this turn."]
[if last_check.claims is empty: "Last check found no unverified/contradicted claims."]
[otherwise, for each claim: "- STATUS — label"]

════════════════════════════════════════════════
```

If the file exists but fails to parse as JSON, report `Ledger file found but is not
valid JSON — it may be mid-write; try again in a moment.` and stop rather than guessing
at its contents.

## Notes

- Read-only — never modify the ledger file.
- This command only ever shows what's already happened; it doesn't re-run claim
  detection itself (that's `stop.js`'s job, on every real turn).
