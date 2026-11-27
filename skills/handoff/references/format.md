# HANDOFF.md format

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

[What is true today, not how it got that way. The story lives in the Session Log's
linked `.handoff/sessions/` files.]

| Area / File | Status | Notes |
| --- | --- | --- |
| `path/to/file` | Done | [what it does] |
| `path/to/file` | In progress | [what's done, what's left] |
| `path/to/file` | Broken | [what's wrong] |
| `path/to/file` | Not started | [planned] |

---

## What NOT to Retry

[Every approach that was tried and failed, with the exact reason. HARD CAP: 8 entries,
one line each, pointing at a test/file/commit for detail.]

- **[approach]** — failed because: [reason, one clause]. [pointer if applicable]

If nothing failed: "No failed approaches yet."

---

## Decisions Made

[Choices already settled, so the next session doesn't relitigate them. HARD CAP: 8
entries, one line each. A durable architectural pillar belongs in README.md/CLAUDE.md.]

- **[decision]** — reason: [why, one clause]

If none: "No major decisions made yet."

---

## Open Questions / Blockers

[Anything unresolved that needs a decision or investigation. The bullet count must
equal `blockers_count` above.]

If none: "No active blockers."

---

## Next Step

[The single most important thing to do next, precise enough that resuming needs no
thinking about where to start. If undetermined, say so and name the section to review.]

---

## Session Log

[Oldest first, one line each, at most 10 (see the skill's pruning rule), linking that
session's notes file when it has one.]

- [YYYY-MM-DD] — [one-line outcome] (.handoff/sessions/<file>)
```

## How the hooks read it

- `SessionStart` injects the frontmatter digest every session. Goal, What NOT to
  Retry and Next Step come along capped per section; Current State, Decisions Made
  and Open Questions / Blockers only when the whole body is small enough. Keep `goal`
  and `next_step` one line each, since those two are read every time.
- `.handoff/checkpoint.json` is mechanical git state kept by the `PreCompact`,
  `PostCompact` and `SessionEnd` hooks. Never hand-edit it; it corrects what a lossy
  compaction summary may drop and does not replace a handoff.
- `SessionStart` also installs (once per clone, never committed) a `post-commit` git
  hook that nudges the terminal when `HANDOFF.md` or the checkpoint falls behind
  `HEAD`; README.md lists the env vars that tune or disable it.
- `.handoff/sessions/<file>` holds one notes file per Claude Code session, created by
  the `SessionStart`/`SessionEnd` hooks and searched by `/handoff-recall`.
