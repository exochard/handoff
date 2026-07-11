---
description: Write or update HANDOFF.md at the project root so a future session can resume this work without re-deriving context.
argument-hint: "[optional: what to focus this handoff on]"
---

# Kairos Command

Capture the state of this work into `HANDOFF.md` at the project root. This file is the
single source of truth for "where things stand" — it lives next to the code and is
auto-loaded into context at the start of the next session (see the `SessionStart` hook
shipped with this plugin, which reads the frontmatter digest at the top of this file —
see "HANDOFF.md Format" below). A good handoff means the next session can start working
immediately instead of spending tokens re-reading the codebase and re-deriving what was
already figured out.

`HANDOFF.md` (and the plugin's own `.handoff/` directory, a mechanical git-state
checkpoint written by the `PreCompact`/`SessionEnd` hooks — see their descriptions in
this plugin) are local scratch state, not project artifacts: neither should be committed
to git. Step 1 below ensures both are gitignored.

## Steering with an argument

`$ARGUMENTS` — if non-empty, treat it as explicit steering for this handoff: prioritize
whatever it names when writing Goal, Next Step, and the emphasis inside Current State,
and mention deprioritized topics only briefly rather than at equal weight with everything
else that happened this session. Example: `/kairos focus on the auth bug, mention the
refactor only in passing`. If `$ARGUMENTS` is empty (the default when no argument is
passed), proceed exactly as described below — no special-casing needed.

## When to Use

- Before ending a session, especially if the work is unfinished
- Right before you expect a context compaction (a mechanical checkpoint is written
  automatically by this plugin's `PreCompact` hook regardless, but a narrative
  `/kairos` captures judgment a checkpoint can't)
- After solving something non-obvious that a future session shouldn't have to rediscover
- Any time you're about to hand this work to a teammate, another agent, or your future self

## Process

### Step 1: Find the project root and ensure HANDOFF.md + .handoff/ are gitignored

Use the root of the current git repository (`git rev-parse --show-toplevel`). If there is
no git repository, use the current working directory. `HANDOFF.md` always lives there —
not in a subdirectory, not in `~/.claude/`.

If the project root has a `.git` directory, make sure both `HANDOFF.md` and `.handoff/`
(the mechanical checkpoint directory this plugin's hooks write to) are excluded from
version control before writing anything:

- Check `.gitignore` at the project root for lines matching `HANDOFF.md` and `.handoff/`
- Append whichever is missing (create `.gitignore` if it doesn't exist)
- If `HANDOFF.md` is already tracked by git (`git ls-files --error-unmatch HANDOFF.md`
  succeeds), tell the user it's currently committed and ask whether to `git rm --cached`
  it — do not silently untrack a file the user may have committed on purpose.

### Step 2: Read the existing HANDOFF.md, if any — migrate legacy files in place

If `HANDOFF.md` already exists, read it fully first. You are updating it, not starting
from a blank page:

- Carry forward anything still true (unresolved blockers, standing decisions)
- Correct anything that's now wrong (a blocker that got resolved, a next step already taken)
- Move the previous "Next Step" into the log once it's been acted on
- Never silently drop information — if something no longer applies, say so explicitly
  rather than deleting it without a trace
- If the existing frontmatter already has `session_scope` / `session_started_at` (set by
  a prior `/kairos-start` this session), carry both forward unchanged into the rewritten
  file — this command never sets or clears them itself, only `/kairos-start` does

**Migration:** if the existing file has no `---`-delimited frontmatter block at the top
(a pre-v2 / legacy file — the `SessionStart` hook injects it with an upgrade note in this
case, so you'll likely have already seen that this session), this run adds one. Every
existing prose section (Goal, Current State, What NOT to Retry, Decisions Made, Open
Questions / Blockers, Next Step, Session Log) is preserved verbatim under the new
frontmatter block — migration only *adds* the digest, it never rewrites or drops prose.

### Step 3: Gather what changed this session

- `git status` and `git diff` for anything uncommitted
- `git log` for anything committed this session, if it's not obvious from conversation
- The current branch and commit SHA (via `git rev-parse --abbrev-ref HEAD` and
  `git rev-parse HEAD`) — feeds the `branch` / `commit_sha` frontmatter fields below. If
  this isn't a git repository, note that explicitly rather than guessing; omit those two
  frontmatter lines entirely (not `null`) rather than writing "N/A" into them.
- What was discussed, attempted, decided, and why
- Errors hit and how they were resolved (or not)
- Current test/build status if relevant
- If `$ARGUMENTS` was given, keep it in mind while gathering — it decides what gets the
  most detail in Step 4, not just what gets mentioned

### Step 4: Write the file

Overwrite `HANDOFF.md` with the template below: a frontmatter digest block, then the
existing prose sections. Every prose section must be filled in honestly — write "Nothing
yet" or "N/A" rather than skipping a section. An incomplete handoff is worse than an
honest empty one, because it reads as confidently wrong instead of visibly missing.

**`blockers_count`**: after writing the "Open Questions / Blockers" section, count the
bullets you just wrote under it and put that number in `blockers_count`. This is a
mechanical count of what you just wrote, not a judgment call — do it last, after the
prose section is final, so the two never disagree.

### Step 5: Show the user a diff summary and confirm (not a full reprint)

Full-file reprints waste exactly the tokens this plugin exists to save. Instead of
echoing the whole file back, show a short semantic summary of what changed per section,
plus the digest line, then ask:

```
HANDOFF.md updated at [resolved path] (gitignored, not tracked).

  goal: [unchanged | updated]
  current state: [N rows added, M changed, K removed]
  what not to retry: [+N new entries]
  decisions made: [+N new entries]
  open questions/blockers: [now N, was M]
  next step: [unchanged | updated]
  session log: [+1 entry]

Does this look accurate? Anything to correct or add?
```

**If `session_scope` is present in the frontmatter** (set by an earlier `/kairos-start`
this session), add one more line to the summary above comparing the declared scope
against what actually got worked on this run — a judgment call, not a mechanical diff.
Look at what changed in Current State and Decisions Made this session and honestly assess
whether it stayed inside the declared scope, drifted, or expanded:

```
  session scope: declared "[session_scope text]" — [assessment: stayed on scope | also
    touched X, consider a follow-up session for that | scope shifted to Y partway through]
```

Skip this line silently if `session_scope` isn't set — most sessions won't have run
`/kairos-start` first, and that's fine, it's optional.

Wait for confirmation before considering the handoff done. Make edits if requested. If
the user wants to see the full file, show it — this just isn't the default anymore.

### Step 6: Offer to promote durable notes to Claude Code's native project memory

This step is never automatic or silent — always ask, and only write if the user agrees.

Look at what's new this run in "What NOT to Retry" and "Decisions Made". If anything
there is durable enough to be useful across *many* future sessions (not just the next
one) — a hard-won constraint, a settled architectural choice, a footgun worth remembering
long-term — ask the user:

```
This session's [What NOT to Retry / Decisions Made] includes: "[entry]"

Durable enough to also save to this project's persistent memory (survives even if
HANDOFF.md itself is rewritten or cleared)? [y/n]
```

If yes, append it to this project's Claude Code memory file at
`~/.claude/projects/<root-path-with-/-replaced-by-->/memory/` (the built-in, per-project
memory location Claude Code already maintains — no plugin-specific store, no hook
involved; this is a plain `Write`/append from you, the model, same as any other file
edit). If the user declines or there's nothing durable enough, skip this step silently —
don't ask again this run.

This is the incremental sibling of `/kairos-start`'s deeper, deliberate project-essence
capture (its Step 4) — this step is about *this session's* new durable facts; `/kairos-
start` is about *what the project fundamentally is*, captured once and revisited rather
than appended to every time.

---

## HANDOFF.md Format

```markdown
---
schema_version: 1
last_updated: [ISO date + time]
project: [project/repo name]
branch: [current git branch]        # omit this line entirely if not a git repo
commit_sha: [full 40-char SHA]      # omit this line entirely if no git/no commits yet
status: in-progress                  # in-progress | blocked | done (informational only)
goal: [one-line goal, mirrors the Goal section below]
next_step: [one-line next step, mirrors the Next Step section below]
blockers_count: [N]                  # mechanical count of bullets under Open Questions/Blockers
session_scope: [one-line declared scope]   # optional — only present if /kairos-start ran this session
session_started_at: [ISO date + time]      # optional — only present if /kairos-start ran this session
---

# HANDOFF

## Goal

[1-3 sentences: what this work is trying to accomplish and why. Written so someone
with zero memory of this project can understand the objective.]

---

## Current State

[What exists right now, in plain terms. Not a diff — a description of reality.]

| Area / File | Status | Notes |
| --- | --- | --- |
| `path/to/file` | Done | [what it does] |
| `path/to/file` | In progress | [what's done, what's left] |
| `path/to/file` | Broken | [what's wrong] |
| `path/to/file` | Not started | [planned] |

---

## What NOT to Retry

[The single most valuable section. Every approach that was tried and failed, with the
exact reason. Without this, the next session will burn tokens re-discovering the same
dead end.]

- **[approach]** — failed because: [exact reason / error]

If nothing failed: "No failed approaches yet."

---

## Decisions Made

[Choices and tradeoffs already settled, so the next session doesn't relitigate them.]

- **[decision]** — reason: [why, over what alternative]

If none: "No major decisions made yet."

---

## Open Questions / Blockers

[Anything unresolved that needs a decision or investigation before continuing. The
number of bullets here must equal `blockers_count` in the frontmatter above.]

If none: "No active blockers."

---

## Next Step

[The single most important thing to do next. Precise enough that resuming requires no
thinking about where to start. If genuinely undetermined, say so and point at the
section that should be reviewed first.]

---

## Session Log

[Reverse-chronological, one line per session. Append a new entry each time /kairos
runs — never delete prior entries.]

- [YYYY-MM-DD HH:MM] — [one-line summary of what happened this session]
```

---

## Notes

- One file, one project — do not create dated copies. History lives in the "Session Log"
  section, not in the filename.
- `HANDOFF.md` and `.handoff/` are always gitignored by this command (see Step 1). They
  are personal/mechanical working state, not documentation for the repo — they can go
  stale, reference abandoned branches, or contain half-formed thinking that isn't meant
  for a shared history.
- The frontmatter digest is what `SessionStart` injects on every new session. The prose
  body is injected section-by-section: Goal, What NOT to Retry, and Next Step always
  come along (capped per-section); Current State, Decisions Made, and Open Questions /
  Blockers only come along if the whole body is small enough — keep `goal` and
  `next_step` genuinely one line each regardless, since those two are read every single
  time, even when the rest of the body isn't.
- `session_scope` / `session_started_at` are written by `/kairos-start`, not by this
  command — `/kairos` only ever carries them forward unchanged (Step 2) and, if present,
  compares them against actual work in its Step 5 summary. Running `/kairos-start` again
  mid-session resets them.
- `.handoff/checkpoint.json` is a separate, purely mechanical file this plugin's
  `PreCompact`/`SessionEnd` hooks maintain automatically (zero LLM judgment, git state
  only). Do not hand-edit it and don't treat it as a substitute for this command — it
  exists to correct for what a lossy auto-summary might lose after compaction, not to
  replace a real handoff.
- Do not include secrets, credentials, or tokens in HANDOFF.md.
