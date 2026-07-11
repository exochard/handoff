---
description: Declare this session's scope in HANDOFF.md and check in on the project's durable essence in Claude Code's native memory.
argument-hint: "[optional: what this session is going to accomplish]"
---

# Kairos Start Command

Mark the beginning of a work block: declare what this session is actually here to do
(feeding a "one task per session" discipline — a session with a written-down scope is
easier to keep on track, and easier to honestly evaluate against at the end), and check
in on whether Claude Code's durable, cross-session memory of what this project even *is*
still holds.

This is the counterpart to `/kairos` at the *start* of a session rather than the end.
Where `/kairos`'s Step 6 promotes incremental, this-session facts worth keeping, this
command owns a deeper, less frequent capture: the project's actual essence — what it is
and why it exists — which shouldn't need rewriting every session, only rechecked.

## Process

### Step 1: Resolve the project root and read the existing HANDOFF.md, if any

Use the root of the current git repository (`git rev-parse --show-toplevel`), or the
current working directory if this isn't a git repo — same resolution `/kairos` and
`/kairos-resume` use. Look for `HANDOFF.md` there and read it if present. Don't require
it to exist yet: a project's very first `/kairos-start` run, before any `/kairos` has
ever been run, is expected and fine.

### Step 2: Determine this session's scope

Seed a suggested scope from the existing file's `next_step` frontmatter field, if
`HANDOFF.md` exists and has one — that's usually exactly what this session should be
doing.

- If `$ARGUMENTS` is non-empty, treat it as an explicit override of the seeded
  suggestion — use it as the scope directly rather than the `next_step`-derived guess.
- If `$ARGUMENTS` is empty and a `next_step`-seeded suggestion exists, propose it to the
  user and ask them to confirm, adjust, or replace it — don't silently commit to a guess:

  ```
  Suggested scope for this session (from HANDOFF.md's next_step): "[next_step text]"
  Use this, or describe a different scope for this session?
  ```

- If `$ARGUMENTS` is empty and there's no `next_step` to seed from (no HANDOFF.md yet, or
  it has no `next_step` recorded), ask directly rather than guessing:

  ```
  What is this session going to accomplish? (one line — this becomes session_scope)
  ```

Wait for the user's answer before proceeding if you had to ask. The final scope must be
one line, precise enough to compare actual work against later.

### Step 3: Write session_scope and session_started_at into the frontmatter

Record the current time as `session_started_at` (ISO date + time).

- **If `HANDOFF.md` already exists:** read-modify-write — update only the
  `session_scope` and `session_started_at` frontmatter lines (adding them if they weren't
  already present), leave every other frontmatter field and every prose section
  completely untouched. This is not a `/kairos` run; do not touch Goal, Current State,
  What NOT to Retry, Decisions Made, Open Questions / Blockers, Next Step, or Session Log.
- **If `HANDOFF.md` doesn't exist yet:** this is the project's first-ever `/kairos-start`
  (or first-ever handoff activity of any kind). Create a minimal file: the frontmatter
  block with whatever of `schema_version`, `last_updated`, `project`, `branch`,
  `commit_sha`, `status` you can determine right now, `session_scope` /
  `session_started_at` from this step, and `goal` / `next_step` / `blockers_count` left
  honest placeholders (e.g. `goal: (not yet recorded — run /kairos to fill this in)`,
  `blockers_count: 0`) — plus placeholder prose sections ("Nothing recorded yet — this
  file was created by /kairos-start; run /kairos to fill in the rest."). Follow
  `/kairos`'s gitignore-ensuring behavior (Step 1 there) since you're writing the file
  for the first time: check/append `HANDOFF.md` and `.handoff/` to `.gitignore` before
  writing.

Confirm briefly, not with a full reprint:

```
Session scope set: "[session_scope]" (started [session_started_at]).
```

### Step 4: Project-essence memory check-in

This is the deliberate, infrequent counterpart to `/kairos`'s incremental promotion
step — not something to skip through quickly.

Compute this project's Claude Code memory directory: take the resolved project root's
absolute path and replace every `/` with `-`, under
`~/.claude/projects/<sanitized-path>/memory/` (the same real, native, per-project memory
location `/kairos`'s Step 6 already writes into — no plugin-specific store, no hook
involved, just a plain `Write`/`Read` from you, the model). Look inside it for
`project-profile.md`.

**If `project-profile.md` does not exist:** this is a first-time, holistic capture.
Look at everything visible — the codebase's structure and key files, the existing
`HANDOFF.md` if any, and this conversation — and articulate, in your own words, what this
project actually *is* and *why it exists*: not a feature list, the underlying purpose.
Draft it and show the user before writing anything:

```
No project-essence memory found yet for this project. Here's what I'd capture:

"[one-line essence]"

[1-3 sentences of supporting detail: what it is, why it exists, who/what it's for]

Save this to persistent project memory? [y/n, or suggest changes]
```

Only write `project-profile.md` (with `type: project` frontmatter, plus the essence
content) after the user confirms — never silently. If the user has changes, incorporate
them and confirm once more before writing.

**If `project-profile.md` already exists:** read it and show its current one-line
essence back to the user, then ask whether it still holds — never silently overwrite a
prior capture:

```
Current project-essence memory: "[existing one-line essence]"
Still accurate, or has what this project fundamentally is changed?
```

- If the user confirms it still holds: say so and move on — no write needed.
- If the user says it's changed: ask what should replace it (or draft a revision
  yourself from current context and show it for confirmation, same pattern as the
  first-time-capture case above), then overwrite `project-profile.md` only after explicit
  confirmation.

If the user doesn't want to engage with this step right now, skip it silently and don't
insist — this step exists to keep the memory honest, not to gate the rest of the session
on it.

---

## Notes

- `session_scope` / `session_started_at` are read (never written) by `/kairos` — if
  present, `/kairos`'s Step 5 compares the declared scope against what the session's
  actual changes show, as a prose judgment call, not a mechanical check.
- Running `/kairos-start` again mid-session overwrites the previous `session_scope` /
  `session_started_at` — this is expected if the user is deliberately re-scoping (e.g.
  finishing one declared task and starting a new one without ending the session).
- `project-profile.md` is Claude Code's own native per-project memory, not a file this
  plugin invents or manages mechanically — this command only ever reads/writes it via
  the model's own `Read`/`Write` tools, exactly like `/kairos`'s Step 6 does for
  incremental notes. There is no hook-level API for it.
- This command never touches `HANDOFF.md`'s prose sections (Goal, Current State, etc.) —
  only its own two frontmatter fields, and only the memory file described above. Use
  `/kairos` for everything else.
