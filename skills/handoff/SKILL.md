---
name: handoff
description: Write or update HANDOFF.md at the project root so a future session can resume this work without re-deriving context.
when_to_use: Before ending a session, right before an expected compaction, after solving something non-obvious, or when handing work to a future session or another agent.
argument-hint: "[optional: what to focus this handoff on]"
---

# Handoff Command

Capture the state of this work into `HANDOFF.md` at the project root. This file is the
single source of truth for "where things stand" — it lives next to the code and is
auto-loaded into context at the start of the next session (see the `SessionStart` hook
shipped with this plugin, which reads the frontmatter digest at the top of this file —
see "HANDOFF.md Format" below). A good handoff means the next session can start working
immediately instead of spending tokens re-reading the codebase and re-deriving what was
already figured out.

`HANDOFF.md` (and the plugin's own `.handoff/` directory, a mechanical git-state
checkpoint written by the `PreCompact`/`PostCompact`/`SessionEnd` hooks — see their descriptions in
this plugin) are local scratch state, not project artifacts: neither should be committed
to git. Step 1 below ensures both are gitignored.

## Steering with an argument

`$ARGUMENTS` — if non-empty, treat it as explicit steering for this handoff: prioritize
whatever it names when writing Goal, Next Step, and the emphasis inside Current State,
and mention deprioritized topics only briefly rather than at equal weight with everything
else that happened this session. Example: `/handoff focus on the auth bug, mention the
refactor only in passing`. If `$ARGUMENTS` is empty (the default when no argument is
passed), proceed exactly as described below — no special-casing needed.

## When to Use

- Before ending a session, especially if the work is unfinished
- Right before you expect a context compaction (a mechanical checkpoint is written
  automatically by this plugin's `PreCompact` hook regardless, but a narrative
  `/handoff` captures judgment a checkpoint can't)
- After solving something non-obvious that a future session shouldn't have to rediscover
- Any time you're about to hand this work to a teammate, another agent, or your future self

## Process

### Step 1: Find the project root and ensure HANDOFF.md + .handoff/ are gitignored

Use the root of the current git repository (`git rev-parse --show-toplevel`). If there is
no git repository, use the current working directory. `HANDOFF.md` always lives there —
not in a subdirectory, not in `~/.claude/`.

If the project root has a `.git` directory, make sure `HANDOFF.md` and `.handoff/` (the
mechanical checkpoint directory this plugin's hooks write to) are both excluded from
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

**Migration:** if the existing file has no `---`-delimited frontmatter block at the top
(a pre-v2 / legacy file — the `SessionStart` hook injects it with an upgrade note in this
case, so you'll likely have already seen that this session), this run adds one. Every
existing prose section (Goal, Current State, What NOT to Retry, Decisions Made, Open
Questions / Blockers, Next Step, Session Log) is preserved verbatim under the new
frontmatter block — migration only *adds* the digest, it never rewrites or drops prose.

**Format for "What NOT to Retry" / "Decisions Made": one line per entry, two only if
truly necessary.** `- **[approach/decision]** — [reason, one clause]. [pointer to a
test/file/commit if one exists, instead of restating detail that lives there]`. Full
paragraphs with historical narrative ("caught only because...", multi-sentence
justification) are exactly the token cost this file exists to avoid — if the entry needs
that much explanation, the explanation belongs in a commit message or a code comment, and
this line should just point at it. Research backing this (ADR practice, 2026 agent-memory
literature, shift-handoff conventions) converges on the same rule: short, structured,
scannable, point-to-detail rather than inline-the-detail.

**Hard cap for "What NOT to Retry" / "Decisions Made": 8 entries each, enforced
mechanically, not a suggestion.** Before finalizing Step 4, count the bullets in each
section with `grep -c`/`awk` (same discipline as `blockers_count`). If adding a new entry
would put either section over 8, you MUST consolidate/shorten/archive existing ones
*first* until it fits — this is a gate, not a "look for it around 12" heuristic. Ways to
free up room, in order of preference:
- An entry now durably captured elsewhere (a committed `CLAUDE.md` rule, a README design
  note, a test that enforces it) — remove it from `HANDOFF.md` entirely; the durable
  home is the source of truth now, this file doesn't need a second copy.
- Two entries about the same underlying lesson — merge into one line covering both.
- An entry now enforced mechanically by a test — shorten to a one-line pointer at that
  test.
- An entry that no longer applies because the relevant code was removed.
There is no archive file to move removed entries into — an ever-appended "archive" just
relocates the unbounded-growth problem instead of solving it (and if *that* file also
needs capping, the chain never actually terminates). Deleted means deleted; name what
was removed and why in Step 5's diff summary so it's not silent, but don't keep a second
copy anywhere. Anything that turns out to matter long-term should go through Step 6
(persistent project memory) or a committed file (`CLAUDE.md`/`README.md`) — not a
growing scratch file no hook even reads. Recount after to confirm both sections are
actually ≤8 before writing — don't trust the count you had in mind while editing.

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

### Step 4: Update the file with targeted edits, not a full rewrite

**Use `Edit`, not `Write`, by default.** Regenerating the entire file every run — all of
"What NOT to Retry," all of "Decisions Made," every Session Log entry — to change a few
lines is exactly the token cost this plugin exists to eliminate on the *read* side; doing
it on the *write* side every single session defeats the point. Instead: replace the
frontmatter's changed lines (`last_updated`, `branch`, `commit_sha`, `next_step`,
`blockers_count`, `status`) individually, append the new Session Log entry, add/edit only
the specific bullets that changed. Every prose section must still be filled in honestly —
"Nothing yet" / "N/A" rather than skipped — but that means editing the placeholder text
in place, not regenerating the whole document around it.

**Full `Write` is the exception, not the default** — only when: the file doesn't exist
yet, it's a legacy (no-frontmatter) file being migrated, or literally every section
changed this session (rare). If you do fall back to a full `Write`, that's worth a beat
of self-check: are you doing it because it's genuinely warranted, or because targeted
edits felt like more effort in the moment?

**`blockers_count`**: after editing the "Open Questions / Blockers" section, count the
bullets with `grep -c`/`awk` and put that number in `blockers_count`. Mechanical count of
what's actually there, not a judgment call — recount after editing, don't trust a number
carried over from earlier in the turn.

**Session Log entries: one line, pointing at that session's notes file.** Since 3.3
every Claude Code session gets its own file under `.handoff/sessions/` (the
`SessionStart` hook creates it and injects a "Session notes" block naming it). Append
`- [YYYY-MM-DD] — [one-line outcome] (.handoff/sessions/<file>)` — one clause, no
momentum or urgency framing ("pushed back hard," "agreed to X after much
back-and-forth"); the session file itself holds the timestamped detail, so this line is a
pointer plus a headline, not a second copy. Also write (or refresh) that same one-line
outcome as the `outcome:` frontmatter field in the session file, so `/handoff-recall` and
a later session's injected "earlier sessions" list both see it without opening the file.
If this session has no notes file (an older client, or the convention wasn't in play
yet), fall back to a plain one-line entry as before.

**Session Log pruning**: after appending this session's entry, count the total entries.
If there are more than 10, delete all but the most recent 10 (oldest first) — not moved
anywhere, genuinely gone. Leave a pointer line immediately above the remaining entries:
`[N earlier entries removed]`. `SessionStart` injection was already capped at the last 2
entries regardless (`SESSION_LOG_MAX_ENTRIES` in `hooks/scripts/session-start.js`), so
entries past the live 10-entry cap were never being read automatically anyway — deleting
them loses nothing that was actually in use, and loses nothing at all when the entry
links a session file: the detail is still there under `.handoff/sessions/`, searchable
with `/handoff-recall`, even once its pointer line is pruned from this file. If a past
entry matters enough to survive longer than that, it belongs in `CLAUDE.md`, a commit
message, or persistent memory (Step 6), not in an ever-growing log file kept "just in
case."

### Step 5: Show the user a diff summary and confirm (not a full reprint)

Full-file reprints waste exactly the tokens this plugin exists to save. Instead of
echoing the whole file back, show a short semantic summary of what changed per section,
plus the digest line, then ask:

```
HANDOFF.md updated at [resolved path] (gitignored, not tracked).

  goal: [unchanged | updated]
  current state: [N rows added, M changed, K removed]
  what not to retry: [+N new entries] [, M consolidated/removed if the cap was hit]
  decisions made: [+N new entries] [, M consolidated/removed if the cap was hit]
  open questions/blockers: [now N, was M]
  next step: [unchanged | updated]
  session log: [+1 entry] [, N earlier entries removed if the 10-entry threshold fired]

Does this look accurate? Anything to correct or add?
```

Wait for confirmation before considering the handoff done. Make edits if requested. If
the user wants to see the full file, show it — this just isn't the default anymore.

### Step 6: Offer to promote durable notes to long-term memory — never automatic


This step is never automatic or silent — always ask, and only write if the user agrees.

Look at what's new this run in "What NOT to Retry" and "Decisions Made". If anything
there is durable enough to be useful across *many* future sessions (not just the next
one) — a hard-won constraint, a settled architectural choice, a footgun worth remembering
long-term — ask the user once, covering both destinations:

```
This session's [What NOT to Retry / Decisions Made] includes: "[entry]"

Durable enough to also save to long-term memory? Two destinations, either or both:
  [a] the handoff memory store — cross-session, auto-recalled by the SessionStart hook
      (decisions as facts; traps as avoid-patterns)
  [b] this project's Claude Code memory at ~/.claude/projects/<encoded-root>/memory/
      (the built-in per-project location)
[a/b/both/n]
```

If the user picks [a] (or both): use the memory MCP tools — `memory_remember` with
`kind: "decision"` for settled choices from "Decisions Made"; for "What NOT to Retry"
entries, record the lesson as an avoid pattern so failure-contrast recall can pair it
with what worked (`memory_remember` captures the fact; the pattern tallies surface
through the same store). Keep subject lines short and searchable — SessionStart derives
its recall query from the repo name, branch, goal line, and recent commit subjects.
Nothing is imported implicitly: only what the user explicitly approves enters the store
this way (bulk imports, when wanted, name their source and run through
`node memory/migrate.js --dry-run --handoff <path>` or `--claude-projects <dir>` first).

If the user picks [b] (or both): append it to this project's Claude Code memory file at
`~/.claude/projects/<root-path-with-/-replaced-by-->/memory/` (the built-in, per-project
memory location Claude Code already maintains — no plugin-specific store, no hook
involved; this is a plain `Write`/append from you, the model, same as any other file
edit). If the user declines or there's nothing durable enough, skip this step silently —
don't ask again this run.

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
---

# HANDOFF

## Goal

[1-3 sentences: what this work is trying to accomplish and why. Written so someone
with zero memory of this project can understand the objective.]

---

## Current State

[What exists right now, in plain terms — what's true today, not a history of how it got
that way. Not a diff — a description of reality. The story of how it got here lives in
the Session Log's linked `.handoff/sessions/` files, not here.]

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
dead end. HARD CAP: 8 entries. One line each — point at a test/file/commit for detail
rather than inlining it.]

- **[approach]** — failed because: [reason, one clause]. [pointer if applicable]

If nothing failed: "No failed approaches yet."

---

## Decisions Made

[Choices and tradeoffs already settled, so the next session doesn't relitigate them.
HARD CAP: 8 entries. One line each — if it's a durable architectural pillar, it likely
belongs in README.md/CLAUDE.md instead of here.]

- **[decision]** — reason: [why, one clause]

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

[Chronological, oldest first. Append a new entry at the end each time /handoff runs —
never delete or reorder prior entries (except the 10-entry pruning above). One line
each, linking that session's notes file when it has one.]

- [YYYY-MM-DD] — [one-line outcome] (.handoff/sessions/<file>)
```

---

## Notes

- One file, one project — do not create dated copies. The Session Log links to where
  history actually lives now: `.handoff/sessions/<file>` (memory/session-notes.js), one
  markdown file per Claude Code session, created and named automatically by the
  `SessionStart`/`SessionEnd` hooks. `/handoff-recall` searches those files too.
- `HANDOFF.md` and `.handoff/` are always gitignored by this command (see Step 1). They
  are personal/mechanical working state, not documentation for the repo — they can go
  stale, reference abandoned branches, or contain half-formed thinking that isn't meant
  for a shared history. There is deliberately no archive file: content removed from
  `HANDOFF.md` is genuinely deleted (named in the diff summary at the time), not
  relocated to a second file that just inherits the same unbounded-growth problem.
- The frontmatter digest is what `SessionStart` injects on every new session. The prose
  body is injected section-by-section: Goal, What NOT to Retry, and Next Step always
  come along (capped per-section); Current State, Decisions Made, and Open Questions /
  Blockers only come along if the whole body is small enough — keep `goal` and
  `next_step` genuinely one line each regardless, since those two are read every single
  time, even when the rest of the body isn't.
- `.handoff/checkpoint.json` is a separate, purely mechanical file this plugin's
  `PreCompact`/`PostCompact`/`SessionEnd` hooks maintain automatically (zero LLM judgment, git state
  only). Do not hand-edit it and don't treat it as a substitute for this command — it
  exists to correct for what a lossy auto-summary might lose after compaction, not to
  replace a real handoff.
- `SessionStart` also installs (idempotently, once per project, local to that clone
  only — never committed) a plain `git` `post-commit` hook that nudges the terminal if
  `HANDOFF.md`/`.handoff/checkpoint.json` falls behind `HEAD`, independent of any Claude
  Code session being open. This command doesn't install or manage that hook itself; see
  README.md for the env vars that tune or disable it.
- Do not include secrets, credentials, or tokens in HANDOFF.md.
