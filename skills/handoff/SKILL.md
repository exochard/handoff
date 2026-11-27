---
name: handoff
description: Write or update HANDOFF.md at the project root so a future session can resume this work without re-deriving context.
when_to_use: Before ending a session, right before an expected compaction, after solving something non-obvious, or when handing work to a future session or another agent.
argument-hint: "[optional: what to focus this handoff on]"
---

# Handoff

Capture where this work stands in `HANDOFF.md` at the project root, so the next
session starts working instead of re-deriving context. The `SessionStart` hook
injects its frontmatter digest every session. `HANDOFF.md` and `.handoff/` are local
working state, never committed. The file template is in `references/format.md`;
the optional memory step is in `references/memory.md`.

`$ARGUMENTS`, when given, steers the handoff: give what it names the most room in
Goal, Next Step and Current State, and mention the rest briefly
(`/handoff focus on the auth bug, mention the refactor only in passing`).

Use it before ending a session with unfinished work, before an expected
compaction (the `PreCompact` hook writes only a mechanical checkpoint), after
solving something a future session shouldn't rediscover, and before handing work
to another agent or person.

## Process

1. **Root and gitignore.** Use `git rev-parse --show-toplevel`, else the current
   directory; `HANDOFF.md` lives there, never in a subdirectory or `~/.claude/`. In a
   git repository, make sure `.gitignore` has `HANDOFF.md` and `.handoff/` (append
   what's missing). If `HANDOFF.md` is already tracked, tell the user and ask before
   `git rm --cached`.
2. **Read the existing file fully** and update it: carry forward what is still
   true, correct what is now wrong, move an acted-on Next Step into the log, and
   say so when something no longer applies instead of dropping it silently. A
   legacy file without `---` frontmatter gets the digest added on top; its prose
   sections are kept verbatim.
3. **Gather the session:** `git status`, `git diff`, `git log` for this session's
   commits, branch and full SHA (omit both frontmatter lines outside git), what was
   tried, decided and why, errors and their resolution, test and build status.
4. **Edit, don't rewrite.** Use `Edit` on the changed frontmatter lines
   (`last_updated`, `branch`, `commit_sha`, `next_step`, `blockers_count`, `status`)
   and the bullets that changed; `Write` only for a new file, a legacy migration,
   or a session that changed every section. Fill every section honestly ("Nothing
   yet" rather than skipping it).
   - "What NOT to Retry" and "Decisions Made": one line per entry,
     `- **[approach/decision]** — [reason, one clause]. [pointer to a test, file or
     commit]`, at most 8 each. Count with `grep -c` before writing; over 8, first
     remove entries now held by a committed rule or test, merge duplicates, shorten
     test-enforced ones to a pointer, or drop ones whose code is gone. Deleted means
     deleted: name it in the summary, keep no archive.
   - `blockers_count`: recount the Open Questions / Blockers bullets after editing.
   - Session Log: append `- [YYYY-MM-DD] — [one-line outcome] (.handoff/sessions/<file>)`
     and write the same line as `outcome:` in that session file's frontmatter. Keep
     the newest 10 entries, delete older ones, and leave `[N earlier entries removed]`
     above them; the session files keep the detail, searchable with `/handoff-recall`.
5. **Show a short summary, not the file**, and wait for confirmation:

   ```
   HANDOFF.md updated at [resolved path] (gitignored, not tracked).

     goal: [unchanged | updated]
     current state: [N rows added, M changed, K removed]
     what not to retry: [+N new entries] [, M consolidated/removed if the cap was hit]
     decisions made: [+N new entries] [, M consolidated/removed if the cap was hit]
     open questions/blockers: [now N, was M]
     next step: [unchanged | updated]
     session log: [+1 entry] [, N earlier entries removed]

   Does this look accurate? Anything to correct or add?
   ```

6. **Offer, never automatically**, to promote a durable new entry to long-term
   memory, following `references/memory.md`.

One file per project, no dated copies, and no secrets, credentials or tokens in it.
