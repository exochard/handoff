# Handoff

A Claude Code plugin for carrying project progress across sessions without burning
tokens re-deriving context every time you start fresh. Section-aware, mechanical-first,
and verifies its own state instead of trusting it blindly.

*(Note: the file this plugin reads and writes is `HANDOFF.md` — a deliberately
tool-agnostic, self-explanatory name, like `README.md`. An unfamiliar reader who
stumbles on it in a project immediately understands what it is. The plugin itself was
renamed to match, for naming coherence across the wider plugin family it now lives
alongside.)*

## The problem

Long-running work in Claude Code eventually hits a wall: context fills up, you start a
new session (or one gets auto-compacted), and the new session has to rebuild its
understanding of the project from scratch — re-reading files, re-discovering what was
already tried and failed, re-deciding things that were already decided. That's wasted
tokens on every restart. An early version of this plugin fixed the *first* restart but
was blunt about it: a file either fit entirely under context or it didn't, and past a
certain size the single most valuable section — "What NOT to Retry" — disappeared behind
a generic "go read it yourself" pointer, right along with everything else. Handoff fixes
that by tiering per-section instead of all-or-nothing, and adds a second entry point for
the *start* of a work block, not just the end.

## The idea

One file at the project root, `HANDOFF.md`, holds the current state of the work: a small
frontmatter digest (goal, next step, branch, commit, blocker count) on top of the
existing prose (Current State, What NOT to Retry, Decisions, Open Questions, Session
Log). It is **not** committed to git — it's local scratch state for you (or whichever
agent picks this up next), not documentation for the repo.

- `/handoff` writes or updates `HANDOFF.md` from the current session, migrating legacy
  (no-frontmatter) files in place, optionally steered by an argument (`/handoff focus on
  the auth bug`), and confirms with a short diff summary — not a full reprint.
- `/handoff-resume` reads it back and briefs you — but skips straight to a condensed
  recap (or, if only some sections were withheld this session, just those sections) if
  the digest was already injected automatically.
- A `SessionStart` hook auto-injects the frontmatter digest every session and tiers the
  prose body **section by section**: Goal, What NOT to Retry, and Next Step always come
  along; Current State, Decisions Made, and Open Questions / Blockers only come along if
  the whole body is small enough; Session Log is always trimmed to its last 2 entries.
  It also warns you when the recorded branch/commit no longer matches the actual working
  tree, and re-grounds you against a verified checkpoint right after a compaction.
- `PreCompact`, `PostCompact`, and `SessionEnd` hooks write a small, purely mechanical
  (zero LLM judgment) git-state checkpoint to `.handoff/checkpoint.json` — not a reminder
  anyone has to act on, an actual safety net that's there whether or not you remembered
  to run `/handoff`.
- A plain `git` `post-commit` hook (installed automatically, local to your clone,
  never committed) nudges you in the terminal if `HANDOFF.md` falls behind `HEAD` — the
  one check here that runs independent of any Claude Code session being open at all.

## Pillars

- **Push, not pull.** The digest, drift warnings, and post-compaction re-grounding all
  arrive automatically via `SessionStart` — you don't have to remember to ask for them.
- **Mechanical-first.** The checkpoint that survives compaction is written by a hook
  running plain `git` commands, not an LLM summarizing "what happened" — zero cost, zero
  hallucination risk, and it fires whether or not the session was well-behaved enough to
  run `/handoff` first.
- **Verification over trust.** The frontmatter records a branch and commit SHA; every
  session start (and every manual `/handoff-resume`) actually checks them against the
  real working tree instead of assuming a `HANDOFF.md` written an hour — or a week — ago
  still describes reality.
- **Section-aware, not all-or-nothing.** Injection tiers by section, not by file size
  alone — the highest-value sections (what to do next, what not to retry) are cheap
  enough to always include; the bulkier ones only ride along when the file is small
  enough, and whatever is withheld is named explicitly rather than silently dropped.
- **One coherent, human-facing file.** Still `HANDOFF.md`, still one file per project,
  still judgment-written prose for the parts a script can't derive. The mechanical layer
  (`.handoff/checkpoint.json`) is deliberately a separate, disposable, `rm -rf`-safe
  directory — it never mixes with the human-curated file.

### How this differs from broader session/memory tooling

If your environment already has broader session-management tooling installed, Handoff is
not trying to replace that breadth. It's scoped narrowly to two things — continuity
across restarts, and cost hygiene around what gets re-injected — and takes a specific,
opinionated stance on each: push over pull (you don't invoke something to get briefed,
`SessionStart` already did it), mechanical checkpoints you can trust over summaries you
have to verify by hand, section-aware tiering over all-or-nothing, and one project-scoped
file instead of a fragmented set of stores. Use both if useful — a project-scoped
`HANDOFF.md` and a broader session archive elsewhere don't conflict.


## Install

From within Claude Code:

```
/plugin marketplace add https://github.com/clochard04/handoff
/plugin install handoff@handoff
```

(If you're developing against a local clone instead, point `marketplace add` at that
directory's absolute path instead of the GitHub shorthand.)

## Usage

```
/handoff                # save current progress to HANDOFF.md (digest + prose, diff-summary confirm)
                       # optional argument steers what gets emphasized: /handoff focus on X
/handoff-resume         # explicitly re-read HANDOFF.md and brief (usually automatic, and
                       # condensed — or scoped to just what was withheld — if SessionStart
                       # already injected the digest)
```

Typical loop:

1. Start a session.
2. Work.
3. Before ending it, run `/handoff`. (You don't have to catch every compaction manually —
   `PreCompact`/`PostCompact`/`SessionEnd` checkpoint the git state automatically either
   way.)
4. Start a new session in the same project. The digest is auto-injected immediately;
   the always-valuable sections (Goal, What NOT to Retry, Next Step) come with it
   regardless of file size, and the rest follows if the file is small enough — otherwise
   you get an explicit list of what was withheld and a pointer to read it directly. A
   drift warning appears if the recorded branch/commit is stale.
5. Repeat.

Optional env vars:

- `HANDOFF_BODY_INJECT_THRESHOLD` (default `6000` chars, roughly 1500 tokens) — the
  cutoff below which Current State, Decisions Made, and Open Questions / Blockers are
  injected in full instead of withheld.
- `HANDOFF_SECTION_CAP_CHARS` (default `3000` chars) — the per-section cap on Goal,
  What NOT to Retry, and Next Step, the three sections injected regardless of total
  file size.
- `HANDOFF_MAX_INJECT_CHARS` (default `4000`) — a hard ceiling on the entire injected
  payload. The per-section caps bound each section; this bounds the sum. On a 46k-char
  HANDOFF.md the injection measured 11,631 chars before this existed and 3,846 after.
  When it bites, sections are shortened lowest-priority first — Next Step and What NOT
  to Retry lose characters last, because they are what a resuming session actually
  needs — and anything shortened says so.
- `HANDOFF_POST_COMMIT_STALE_COMMITS` (default `3`) — how many commits `HANDOFF.md`/
  `.handoff/checkpoint.json` can fall behind `HEAD` before the post-commit hook (see
  below) nudges you.
- `HANDOFF_POST_COMMIT_STALE_HOURS` (default `24`) — how long the recorded state can go
  unrefreshed, elapsed-time-wise, before the same nudge fires (either threshold alone is
  enough to trigger it).
- `HANDOFF_DISABLE_POST_COMMIT_HOOK` (unset by default) — set to any non-empty value to
  stop `SessionStart` from installing or maintaining the post-commit hook at all, and
  leave any hook already installed exactly as it is.
- `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS` (Claude Code's own knob, unset by default) —
  `SessionEnd` hooks share a ~1.5s budget across all plugins, and a plugin cannot raise
  that budget with its own per-hook timeout. Handoff's checkpoint script is a few short
  `git` calls (~0.02s measured cold), far inside the budget; if a pathological repo ever
  needs more, this env var raises the budget explicitly.

## Design notes

- **One file per project, not dated snapshots.** History lives in the "Session Log"
  section inside `HANDOFF.md`, not in a folder of timestamped files. There's one current
  truth, and it gets updated in place.
- **Gitignored by design.** `/handoff` adds both `HANDOFF.md` and `.handoff/` to
  `.gitignore` the first time it runs in a repo. They're meant to be honest,
  sometimes-messy working/mechanical state — not something that should show up in PR
  diffs or a shared commit history.
- **No LLM calls inside hooks.** Every hook script here is plain Node reading files and
  running `git` — no model calls, zero added latency or cost, and nothing that can
  hallucinate. Writing a good narrative handoff still requires judgment; that's left to
  the model in the live conversation via `/handoff`, never automated in the background.
- **"What NOT to Retry" is the single most valuable prose section.** A next session
  burns the most tokens re-attempting dead ends. Naming them explicitly, with the exact
  failure reason, is what actually saves cost — more than any other section in the
  template, which is why it's one of the three sections injected regardless of file size.
  `/handoff` also offers (never silently) to promote genuinely durable entries from this
  section into Claude Code's own per-project memory, for the ones worth surviving longer
  than the next `HANDOFF.md` rewrite.
- **Section-aware tiering, not all-or-nothing.** The frontmatter digest and three
  always-valuable sections (each individually capped) are cheap enough to inject every
  single session regardless of file size; the bulkier sections only come along under
  `HANDOFF_BODY_INJECT_THRESHOLD` chars, and the Session Log is always trimmed to its
  last 2 entries since it's append-only and strictly historical. `npm run benchmark`
  measures the real char/token savings this produces, fixture by fixture.
- **Drift detection, not blind trust.** A `HANDOFF.md` written last Tuesday might no
  longer describe the branch you're actually on. `SessionStart` and `/handoff-resume`
  both check the frontmatter's recorded branch/commit against reality and say so plainly
  when they disagree, rather than presenting stale state as current.
- **Staleness detection independent of any session being open.** Every check above only
  runs *inside* a live Claude Code session — nothing catches `HANDOFF.md` going stale if
  no session reopens to notice. `SessionStart` also installs (idempotently, and only
  into a project's own local `.git/hooks/post-commit` — never committed, never touching
  a repo that already has its own hook or a custom `core.hooksPath`) a plain git
  `post-commit` hook: zero LLM calls, it just compares the recorded commit/timestamp
  against `HEAD` on every real commit and prints a one-line terminal nudge past either
  threshold. The first time it actually installs in a given project, `SessionStart` says
  so once via the injected digest; every session after that, silent. See the env vars
  above to tune or disable it.

## Memory core (v3, in development)

A cross-session, cross-project, cross-tool memory layer is landing in `memory/`.
It is deliberately NOT wired into the live hooks yet — the core lands tested
and standalone first. One SQLite database at `~/.local/share/handoff/memory.db`
(override the directory with `HANDOFF_MEMORY_DIR`) — deliberately outside
`~/.claude` so Codex and other tools can share the same brain.

**Storage backend — empirical decision, not a version-string guess.** The
store probes Node's built-in `node:sqlite` at open time by requiring it and
creating a throwaway FTS5 virtual table (detected: available unflagged since
Node 23; the probe also catches builds compiled without FTS5, which exist).
SQLite + FTS5 is the preferred backend — zero dependencies, one file, real
full-text ranking. When the probe fails (Node < 22.5, or a no-FTS5 build),
the store falls back to a pure-JS log-structured JSONL backend
(`memory.jsonl` + persisted inverted index) implementing the identical
interface and ranking contract. `memory_status` always reports which backend
is active and why; `HANDOFF_MEMORY_BACKEND=sqlite|jsonl` forces a choice.
`tests/memory/store.test.js` runs the same contract suite against both.

Four layers, one interface (`memory/store.js`): **episodes** (episodic),
**facts** (semantic, project-scoped or global; supersession is a chain, never
an overwrite; forgetting keeps a tombstone so recall can say "you asked to
forget this"), **patterns** (procedural, upserted by fingerprint with
mechanical success/fail confidence), and **working memory** — unchanged, the
existing `.handoff/checkpoint.json` contract is untouched. Confidence decays
with a 30-day half-life computed at read time (never batch-rewritten);
`memory_confirm` refreshes `last_confirmed_at`. Recall labels every memory
with project, learned date, and stored + effective confidence.

### The five compounding layers

The four-layer core is a fact store. What makes v3 compound is five layers
on top — every one mechanical at its core, with the judgment-call boundaries
named explicitly instead of papered over:

- **Bi-temporal facts** (`as_of` recall). Facts carry `valid_from` /
  `valid_to` (null = still true); supersession closes the old row's
  `valid_to` at the new row's `valid_from`. `memory_recall` answers "what
  is true now" by default and "what was true at T" via `as_of` — with
  confidence decay computed against the same reference time, so the query
  shows memory as it stood at T.
- **Associative links** (A-MEM-style). At write time the new memory is
  linked to corpus rows sharing rare terms (idf-weighted — common words
  carry df ≈ N and can never float a link alone), file paths, or entities.
  Recall does one strength-decayed multi-hop expansion (depth ≤ 2, fan-out
  configurable via `HANDOFF_MEMORY_LINK_FANOUT`) and labels associated
  results `via association`. `memory_link` adds agent-curated edges.
  Mechanical seeding means links reflect lexical co-occurrence, not
  meaning — a same-file link is evidence of proximity, not relevance.
- **Playbooks** (the compounding engine). A 'worked' pattern at 3+ successes
  carrying a `verify_command` promotes to a candidate playbook; applying it
  (`playbook_record_application`) runs the verify command mechanically —
  bounded `spawnSync`, the environment's verdict overrides a claimed
  success — and passes promote candidate → verified. `fail_count >
  success_count / 2` demotes: recall still finds demoted playbooks but
  sinks them and labels them. Verify commands run with your local
  privileges; point them at your own checks, not untrusted code.
- **Failure-contrast recall.** `memory_recall contrast:true` pairs the best
  'worked' pattern with the best matching 'avoid' pattern for a task —
  rendered as an explicit contrast pair in the injection, because the
  procedure without its known trap is half a memory. One-sided results say
  "the trap side is unknown"; nothing fabricates a partner.
- **Consolidation** (`memory_consolidate`, dry-run by default). A
  deterministic sweep: exact duplicates merge automatically (newest
  survives, older tombstone/archive), episode-cap archiving trims the
  oldest past `HANDOFF_MEMORY_EPISODE_CAP` (default 500) — and near-
  duplicate candidates (shingled MinHash-ish similarity), contradiction
  candidates, and vague-time references ("recently", "last week") are
  REPORT ONLY, structured for a later LLM or human pass. The engine never
  decides which of two contradictory facts is true; that boundary is the
  point.

**Model-authored notes** (Astra pattern) ride on episodes: `memory_note`
appends timestamped observations to the current open episode, and the
`.handoff/notes.md` companion file (agent-maintained mid-session; the
instruction wiring lands with the hook integration) folds into the episode
mechanically at session end. Note text is searchable like any other memory.

`memory/mcp-server.js` exposes all of this over MCP stdio with a
hand-rolled, zero-dependency JSON-RPC loop (initialize / tools/list /
tools/call) — 11 tools, from `memory_recall` to `playbook_record_application`.
`memory/migrate.js` seeds the store from an existing `HANDOFF.md` and from
`~/.claude/projects/*/memory/*.md`, content-hash idempotent, `--dry-run` to
preview. Like the hooks: zero LLM calls, zero network access — the single
sanctioned subprocess is playbook verify commands, whitelisted and bounded —
pinned by `tests/memory/no-network.test.js`. Known limits, honestly: link
seeding is lexical (no embeddings — that's a deliberate zero-dep choice),
as-of recall answers from recorded validity bounds (not reconstruction), and
the pairwise duplicate scan stays within-project past 500 rows.

## Testing and benchmarking

Zero runtime dependencies — the whole plugin is plain Node built-ins (`fs`, `path`,
`child_process`, `assert`, `os`). `package.json` exists purely for the two scripts below.

```
npm test          # runs tests/run-all.js — unit tests for hooks/scripts/lib/*.js
                  # plus black-box spawnSync tests for every hook script
npm run benchmark # runs benchmark/run-benchmark.js against small/medium/large
                  # HANDOFF.md fixtures, comparing a flat inject-everything baseline
                  # against section-aware tiered injection with real, measured char counts
```

**On the token counts in the benchmark output:** char counts, spawn timing, and the
determinism check are all real, measured numbers. Token counts are not — they're a
`chars/4` approximation, clearly labeled as such in every table. Real Claude tokenization
varies by model version and content type (Anthropic's own migration notes call out, for
example, Sonnet 5 using ~30% more tokens than Sonnet 4.6 for identical text), so a fixed
ratio can't be exact. Getting real figures requires Anthropic's live `count_tokens` API
(network access plus billed credits), which this benchmark deliberately never calls, to
keep it standalone, offline, and zero-dependency like the rest of the plugin.



## Versioning

Handoff is `2.1.0`, tracked in `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`,
and `package.json` — all three must agree. See `CHANGELOG.md` for release history.

## License

MIT
