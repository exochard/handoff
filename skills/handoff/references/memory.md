# Promoting durable notes to long-term memory

Never automatic or silent: ask once, write only what the user approves.

If a new "What NOT to Retry" or "Decisions Made" entry will matter across many
future sessions (a hard-won constraint, a settled architectural choice, a footgun),
ask once, covering both destinations:

```
This session's [What NOT to Retry / Decisions Made] includes: "[entry]"

Durable enough to also save to long-term memory? Two destinations, either or both:
  [a] the handoff memory store — cross-session, auto-recalled by the SessionStart hook
      (decisions as facts; traps as avoid-patterns)
  [b] this project's Claude Code memory at ~/.claude/projects/<encoded-root>/memory/
      (the built-in per-project location)
[a/b/both/n]
```

**[a]**: use the memory MCP tools. `memory_remember` with `kind: "decision"` for
settled choices; for "What NOT to Retry" entries, record the lesson as an avoid
pattern so failure-contrast recall can pair it with what worked. Keep subject lines
short and searchable: SessionStart derives its recall query from the repo name,
branch, goal line and recent commit subjects. Nothing is imported implicitly; bulk
imports name their source and run `node memory/migrate.js --dry-run --handoff <path>`
or `--claude-projects <dir>` first.

**[b]**: append it to `~/.claude/projects/<root-path-with-/-replaced-by-->/memory/`,
the per-project memory Claude Code already maintains. A plain write from the model,
no hook involved.

If the user declines or nothing is durable enough, skip silently and don't ask
again this run.
