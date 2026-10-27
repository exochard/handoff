# Handoff

A Claude Code plugin for carrying project progress across sessions without burning
tokens re-deriving context every time you start fresh. Section-aware, mechanical-first,
and verifies its own state instead of trusting it blindly. v3 adds what the continuity
file alone couldn't: a cross-session memory expander that recalls what past sessions
learned — push-based, provenance-labeled, measured — so work compounds instead of
resetting.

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
- A plain `git` `post-commit` hook (installed when you set `HANDOFF_POST_COMMIT=1`, local to your clone,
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
- `HANDOFF_POST_COMMIT` (unset by default) — set to `1` to let `SessionStart` install the
  post-commit hook; without it nothing is installed or announced.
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
  no session reopens to notice. `SessionStart` also installs, when `HANDOFF_POST_COMMIT=1` is set (idempotently, and only
  into a project's own local `.git/hooks/post-commit` — never committed, never touching
  a repo that already has its own hook or a custom `core.hooksPath`) a plain git
  `post-commit` hook: zero LLM calls, it just compares the recorded commit/timestamp
  against `HEAD` on every real commit and prints a one-line terminal nudge past either
  threshold. The first time it actually installs in a given project, `SessionStart` says
  so once via the injected digest; every session after that, silent. See the env vars
  above to tune or disable it.

## The memory expander (v3)

v3 turns handoff from a continuity file into a **compounding memory system**:
knowledge a session earns is recalled by the next session at the moment it
acts — push-based, provenance-labeled, mechanically captured — instead of
waiting to be searched. The motivation is one measured failure: a
markdown vault, maintained for years, "feels identical to not
having it." Passive pull-based memory is dead weight — a note you must
remember to look up is a note that doesn't exist at the decision point. v3
is the anti-vault: memory that arrives without being asked for, and a
benchmark (below) that measures the difference instead of asserting it.

One store at `~/.local/share/handoff/memory.db` (override the directory with
`HANDOFF_MEMORY_DIR`) — deliberately outside `~/.claude` so Codex and other
tools share the same brain. The store is wired into the live session
lifecycle:

- **SessionStart auto-recall.** A real `memory_recall` query (task-derived
  tokens, not the whole file) runs before injection; matching memories ride
  along under a provenance label (project, learned date, stored + effective
  confidence), capped by a per-tier budget and the total 4000-char
  `HANDOFF_MAX_INJECT_CHARS` ceiling. Nothing matching, nothing injected.
  `HANDOFF_MEMORY=off` kills the tier entirely.
- **Compaction-proof loop.** `PostCompact` writes the mechanical checkpoint
  and the `SessionStart` that follows compaction (`source: compact`)
  re-grounds the session from it and the store; `SessionEnd` captures the episode
  mechanically and folds the agent-maintained `.handoff/notes.md` companion
  into it. A session that gets compacted to death still leaves its
  knowledge behind.
- **Deliberate mid-task recall** rides the MCP server; `/handoff` and
  `/handoff-resume` migrated to the skills/ layout alongside the hooks.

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

### The gateway (3.1): the notes you already keep, at the decision point

The anti-vault argument above was half right. A note you must remember to
look up is dead weight; a store that copies the notes and recalls the copy
is a second vault with the same problem plus drift. Measured on the owner's
setup, the imported copy recalled 0 relevant items in 8 sessions while the
notes tree it came from answered the same questions with lines that could
be opened and checked. So 3.1 stops copying and starts reading.

Point handoff at a directory of markdown notes, any tree with frontmatter
or headings:

```
export HANDOFF_NOTES_DIR=~/notes          # or
echo '{"notesDir": "~/notes"}' > ~/.config/handoff/config.json   # or per project: .handoff/config.json
```

A project's `.handoff/config.json` comes with the repository, so its
`notesDir` is used only when it resolves inside the project, or when the
user config lists it (or a parent of it) under `allowedNotesDirs`:

```
{"notesDir": "~/notes", "allowedNotesDirs": ["~/notes", "~/work/shared-notes"]}
```

The walk that finds the notes stops at 5,000 files, eight directories deep
or 1.5 seconds, whichever comes first, and indexes what it found; a note on
stderr says so.

Three things then happen, none of them a model call:

- **Prompt router** (`UserPromptSubmit`): every prompt gets one typed
  decision, `{recall, confidence, matched, notes}`, from a lexical index
  built once and cached (47 ms to build for 328 notes, 11 ms cached).
  A note's coverage is the share of the prompt's six rarest tokens it
  covers; corpus stopwords never count. Only notes whose own coverage is over
  the threshold (0.8) are injected, at most 600 characters of their own
  lines, each ending in
  `path:line · date`. Under it, nothing. Prompts shorter than 30 characters
  are skipped without a decision: they carry too few distinct tokens for the
  score to mean anything. At the first threshold, 0.55, a week of the
  router log showed 2 of 16 scorable recalls carrying a note the session
  used, so the default is now 0.8. Only decisions that inject a
  note are logged to `router-log.jsonl` (renamed to `router-log.jsonl.1`
  past 256 KB), so precision can be measured against what the session
  then read. `HANDOFF_ROUTER=off`, `HANDOFF_ROUTER_THRESHOLD`,
  `HANDOFF_ROUTER_BUDGET` tune or silence it.
- **Session-start tier**: the recall terms (repo, branch, goal, recent
  commit subjects) are put to the notes first; up to three provenance lines
  join the Memory section.
- **`/handoff-recall "<question>"`**: the same reader, pulled on demand.

The store keeps what only a session can know: episodes with their git
state, the digest, the checkpoints. The notes stay where the user keeps
them, and the answer is always a line they can open. That is the whole
point: no confabulated summary, no second copy to drift.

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
appends timestamped observations to the current open episode; the
`.handoff/notes.md` companion file (agent-maintained mid-session, instruction
injected at SessionStart) folds into the episode mechanically at session
end. Note text is searchable like any other memory.

**The import** (`memory/migrate.js`) seeds the store from a `HANDOFF.md`
(`--handoff <path>`) and Claude Code memory files (`--claude-projects
<dir>`, e.g. `~/.claude/projects`). It imports exactly the named sources and
nothing by default; it is content-hash idempotent, and `--dry-run` previews
it. The vault import that 3.0 shipped as `--brain` is retired: a copy of the
notes in the store polluted recall, and the notes reader (the gateway,
above) answers from the notes themselves. The flag now refuses with a
message and writes nothing. Bulk imports run on a batch bracket (deferred
index persistence on JSONL, one transaction on SQLite) with batch link
seeding — an unbatched import re-serialized the whole token index per write,
which measured as a hang.

**The measured claim.** `npm run benchmark` now also runs the compounding
benchmark: the same recurring tasks executed memory-wiped vs memory-pre-seeded
on both backends. Current result: a wiped session recalls **0/7** known
traps; a seeded session recalls **7/7** at a worst-case tax of **~679 chars
(~170 tok est)** per session, far under the 4000-char ceiling — and both
backends produce byte-identical numbers. Knowledge for a bounded per-session
cost is the whole v3 argument; the benchmark exists so that claim can never
quietly regress.

`memory/mcp-server.js` exposes all of this over MCP stdio with a
hand-rolled, zero-dependency JSON-RPC loop (initialize / tools/list /
tools/call) — 11 tools, from `memory_recall` to `playbook_record_application`.
Like the hooks: zero LLM calls, zero network access — the single
sanctioned subprocess is playbook verify commands, whitelisted and bounded —
pinned by `tests/memory/no-network.test.js`. Known limits, honestly: link
seeding is lexical (no embeddings — that's a deliberate zero-dep choice;
an optional local embeddings module is designed but unbuilt),
as-of recall answers from recorded validity bounds (not reconstruction), and
the pairwise duplicate scan stays within-project past 500 rows.

### Session identity and notes (3.3)

Each Claude Code session used to get a generic `SessionStart`-written title —
`project (branch): status` — on every startup, which suppressed Claude Code's
own auto-naming and left every session in a project carrying the same
indistinguishable name. 3.3 drops that: this hook no longer sets a session
title at all, so Claude Code names sessions itself (a user `--name`/`/rename`,
or its own short auto-title).

In its place, every session gets a small notes file under
`<project>/.handoff/sessions/<date>-<name>.md` (`memory/session-notes.js`),
created by `SessionStart` and finalized by `SessionEnd`: renamed from its
initial `<date>-<id8>.md` to a slugged, human-readable name once the session
has one, or deleted outright if the session never left a single note line.
`SessionStart` injects a short block naming this session's file and listing
up to 8 earlier ones (newest first, one-line outcome each), so an agent knows
where to append `- [HH:MM] note` lines without being told mid-session, and
can see at a glance what earlier sessions did. This is independent of the
memory store above — it works with `HANDOFF_MEMORY=off` and on a project
that has never used the store at all.

`/handoff-recall` and the prompt router both search `.handoff/sessions/`
alongside the configured `notesDir`, merged by score — a project's own
session history is searchable with no notes vault configured. `/handoff`'s
Session Log now links each entry to its session file instead of carrying the
narrative inline, so `HANDOFF.md` can shrink to current state; the history
lives in the session files.

## Testing and benchmarking

Zero runtime dependencies — the whole plugin is plain Node built-ins (`fs`, `path`,
`child_process`, `assert`, `os`). `package.json` exists purely for the two scripts below.

```
npm test          # runs tests/run-all.js — unit tests for hooks/scripts/lib/*.js
                  # plus black-box spawnSync tests for every hook script, then the
                  # version-freshness gate
npm run benchmark # runs benchmark/run-benchmark.js (injected-context tiering across
                  # small/medium/large HANDOFF.md fixtures) AND
                  # benchmark/run-compounding-benchmark.js (trap-avoidance recall and
                  # injection overhead, memory-wiped vs pre-seeded, both backends)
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

Handoff is `3.3.0`, tracked in `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`,
and `package.json` — all three must agree (a freshness gate in `scripts/check-version-freshness.js`
enforces it). See `CHANGELOG.md` for release history.

## License

MIT
