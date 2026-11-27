---
disable-model-invocation: true
name: handoff-resume
description: Read HANDOFF.md at the project root and brief on where the work stands before doing anything else.
when_to_use: When a session starts mid-project and you want an explicit re-briefing, after the file changed mid-session, or if the SessionStart hook did not fire.
---

# Handoff Resume Command

Load `HANDOFF.md` from the project root and fully absorb it before touching any code.
This is the counterpart to `/handoff`. In most sessions you won't need to run this
manually — the plugin's `SessionStart` hook already injects the `HANDOFF.md` digest into
context automatically when a session begins in a project that has one. Use this command
when you want an explicit re-briefing (e.g. mid-session, after the file changed, or if
the hook didn't fire for some reason).

## Process

### Step 0: Check whether this session already saw the injected digest

Before reading anything, look back at the start of this conversation for a line the
`SessionStart` hook may have already injected. It always begins with one of these three
exact literal strings (cross-reference: these are the `MARKER_*` constants exported by
`hooks/scripts/lib/format.js` — if the strings below and that file's exports ever
disagree, `tests/hooks/resume-marker-contract.test.js` fails on purpose):

- `[handoff:session-start] full digest+body injected`
- `[handoff:session-start] partial body injected (some sections withheld)`
- `[handoff:session-start] legacy format injected (no digest found)`

**If `[handoff:session-start] full digest+body injected` is present:** every section was
already injected this session (nothing withheld) — re-reading and re-briefing at length
would just burn tokens reprinting what's already in context. Instead, give a condensed
one-paragraph recap (project, goal, next step, any blockers) and stop there. Do not
perform Steps 1-3 below. Keep the recap in the past tense for anything drawn from the
digest — it describes prior sessions, not this one. Don't imply this session has already
made progress or is continuing momentum from before; it hasn't done anything yet.

**If `[handoff:session-start] partial body injected (some sections withheld)` is
present:** the always-injected sections (Goal, What NOT to Retry, Next Step) and a
trimmed Session Log were already shown this session — only the sections the injected
text explicitly named as withheld (Current State, Decisions Made, and/or Open Questions /
Blockers — whichever the marker's own "Not shown this run" line listed) are missing.
Read `HANDOFF.md` and brief on **only those named sections**, in the format from Step 3
below but trimmed to just the ones that were withheld — no need to re-read or re-print
Goal/What NOT to Retry/Next Step, the user already has them in context. Still run the
drift check (Step 2.5) regardless, since that wasn't part of the withheld-sections list.

**If `[handoff:session-start] legacy format injected (no digest found)` is present, or no
marker line is present at all (hook didn't fire, or this is a fresh manual invocation
mid-session):** the full detail genuinely was not surfaced yet in these cases — fall
through to the full process below (Steps 1-4).

### Step 1: Find HANDOFF.md

Resolve the project root the same way `/handoff` does (`git rev-parse --show-toplevel`,
or cwd if not a git repo). Look for `HANDOFF.md` there.

If it doesn't exist:

```
No HANDOFF.md found at [resolved project root].
Run /handoff at the end of a session to create one.
```

Then stop.

### Step 2: Read the entire file

Read it in full. Do not summarize yet. If it has a frontmatter digest block at the top
(`schema_version`, `branch`, `commit_sha`, etc. — see `/handoff`'s format), note its
values; you'll use them in Step 3's drift check.

### Step 2.5: Drift check

If the frontmatter recorded a `branch` and/or `commit_sha` and this is a git repository,
compare them against the actual current branch (`git rev-parse --abbrev-ref HEAD`) and
commit (`git rev-parse HEAD`). If either differs, surface it plainly before the briefing:

```
WARNING: HANDOFF.md records branch `[recorded]` at commit `[recorded, short]`, but the
working tree is actually on branch `[actual]` at commit `[actual, short]`. Treat "Next
Step" and any file/line references with suspicion until verified.
```

Silently skip this check if there's no frontmatter, no recorded branch/commit_sha, or
this isn't a git repository — nothing to compare against.

**Checkpoint cross-check:** if `.handoff/checkpoint.json` exists at the project root,
read it too — this is mechanical git-state written automatically by the `PreCompact`/
`PostCompact`/`SessionEnd` hooks, safe to read on any `source` (not just `compact`; that gating only
controls whether `SessionStart` injects it automatically, it doesn't make the file itself
off-limits to read here). If its `git.dirty` is `false` and `git.changed_files` is empty,
the working tree was already clean as of its `written_at` timestamp. If the file's
recorded "Next Step" describes an action like "commit X" or "commit these changes,"
treat it as likely already completed rather than presenting it as still pending — name
this explicitly in Step 3's NEXT STEP line (e.g. "recorded as pending, but
`.handoff/checkpoint.json` shows a clean tree as of `[written_at]` — likely already
done, verify before redoing it"). Don't silently skip the step; state the recorded text
and this observation together and let the user confirm either way. This is exactly the
kind of stale "Next Step" a plain git check can catch mechanically instead of relying on
the user to notice it manually.

### Step 3: Brief the user

Everything in HANDOFF.md — Current State, Session Log, Decisions Made — describes *past*
sessions, not this one. Report it in the past tense, as history. Do not frame the
briefing with momentum or urgency language ("we've done a lot," "at this point you
should...") unless it describes something this session has itself verified (e.g. the
drift check in Step 2.5). A session that just started has accomplished nothing yet,
regardless of how much history the file records.

Respond with a structured briefing in this exact format:

```
HANDOFF LOADED: [resolved path]
════════════════════════════════════════════════

PROJECT: [project name from file]

GOAL:
[2-3 sentence summary in your own words]

CURRENT STATE:
[condensed version of the status table — done / in progress / not started counts and names]

WHAT NOT TO RETRY:
[every entry from "What NOT to Retry" — this is critical, never omit it even if empty]

OPEN QUESTIONS / BLOCKERS:
[list, or "None"]

NEXT STEP:
[exact next step from the file, or "Not determined — recommend reviewing 'Open Questions' before starting" — append the checkpoint cross-check observation from Step 2.5 here if it fired]

════════════════════════════════════════════════
Ready to continue. What would you like to do?
```

Prepend the drift warning from Step 2.5 above this block if it fired.

### Step 4: Wait

Do not start working automatically and do not touch any files. Wait for the user's
direction. If the user says "continue" and the file has a clear Next Step, proceed with
exactly that. Otherwise ask where to start.

---

## Edge Cases

**HANDOFF.md references files that no longer exist:** note it in the briefing —
`WARNING: path/to/file referenced in HANDOFF.md but not found on disk.`

**"Last updated" is more than 7 days ago:** note the gap — `WARNING: This handoff is N
days old. Verify it still reflects reality before relying on it.` — then proceed normally.

**HANDOFF.md is empty or malformed:** report `HANDOFF.md found but appears empty or
unreadable. You may need to recreate it with /handoff.`

## Notes

- Never modify HANDOFF.md when resuming — it's read-only until `/handoff` runs again.
- Historical content (Session Log, Current State, Decisions Made) describes past
  sessions, not this one — report it as history, never as evidence of this session's own
  progress, effort, or urgency.
- The briefing format is fixed; do not skip sections even when empty — "None" still needs
  to be said explicitly. This applies in full to Steps 1-4; the trimmed
  only-withheld-sections briefing under Step 0's `MARKER_PARTIAL` case is the one
  deliberate exception, and it's an exception to *scope*, not to honesty — every section
  it does cover still gets said explicitly.
- Step 0's marker-string check is what avoids the double cost of `SessionStart` injecting
  sections and then this command reprinting them again — see `hooks/scripts/lib/format.js`
  for where those strings come from.
- The checkpoint cross-check in Step 2.5 exists because `.handoff/checkpoint.json` is
  often more current than `HANDOFF.md` itself (it's rewritten mechanically on every
  `PreCompact`/`PostCompact`/`SessionEnd`, while `HANDOFF.md` only updates when `/handoff` runs) — use it
  to catch a "Next Step" that's already been completed instead of taking the file's word
  for it.
