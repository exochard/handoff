# Changelog

Format loosely follows [Keep a Changelog](https://keepachangelog.com/).

## handoff 3.4.3 — 2026-12-10

### Fixed

- The install command in the README names this repository's current address; the
  old account's address no longer answers.

## handoff 3.4.2 — 2026-11-27

### Changed

- The `handoff` skill body is 4.3k characters instead of 19k: the same six steps and
  rules, with the HANDOFF.md template in `references/format.md` and the optional
  memory step in `references/memory.md`, read when needed. The skill loads into
  dozens of sessions a month and stays in context for the rest of each.
- `handoff-recall` and `handoff-resume` are slash commands only
  (`disable-model-invocation: true`): the model never invoked them in 30 days, and
  their descriptions left the skill listing every session reads.

## handoff 3.4.1 — 2026-10-27

### Fixed

- A recorded commit written as an abbreviated sha counts as the same commit, so it no longer raises a drift warning.
- The digest fence closes, and the truncation note keeps its fence pair, at any injection ceiling, however small.
- Recall terms are deduplicated without regard to case.

### Changed

- Session-start recall also seeds its query from the Next Step and the project name.

## handoff 3.4.0 — 2026-10-27

### Changed

- The prompt router logs only decisions that inject a note, and renames
  router-log.jsonl to router-log.jsonl.1 once it passes 256 KB.
- The post-commit staleness hook is installed, and announced, only when
  HANDOFF_POST_COMMIT=1 is set. Hooks already installed keep being repaired
  (script path, executable bit), so an upgrade does not leave them dangling.
- SessionStart with source "resume" no longer re-injects the digest; the
  resumed transcript already holds it. Session notes and the drift
  warning (branch or commit moved since HANDOFF.md was written) still arrive.
  The HANDOFF.md file watch is still registered on resume.

## handoff 3.3.3 — 2026-10-14

### Fixed

- Session-start trimming kept the tail of every section. A ranked memory
  shortlist lost its best hits, a numbered Next Step lost step 1, and the
  Goal arrived as its closing words. Both trims, the per-section cap and
  the ceiling fit, now keep whole lines from the head; Session Log and
  What NOT to Retry, which grow at the bottom, keep their tail.
- A notes fence cut by a trim gets its missing line back, a fence left
  empty is dropped, and repeated trims leave one trim note.
- The memory tier puts the user's own notes ahead of store hits, so the
  head the trimmer keeps is those notes.

## handoff 3.3.2 — 2026-10-11

### Fixed

- **Long notes no longer cover any short prompt.** A note's coverage counted
  every query word found anywhere in its body, so a 149-line log note reached
  coverage 1.0 for prompts such as "all done then, session closed?" and the
  prompt router fired on it: 10 of 48 live fires over two weeks, all
  irrelevant. Coverage and `matched` now count a word only from the title,
  description, a heading, or the single best body line; scattered body
  matches still add to the score, so ranking is unchanged. Replayed on 45
  labelled fires at threshold 0.8: fires 34 to 9, irrelevant fires 26 to 4,
  relevant fires 7 to 4.

## handoff 3.3.1 — 2026-09-29

### Fixed

- **Session notes rank against the notes tree on one scale.** Recall queried
  the notes tree and `.handoff/sessions/` as two indexes and merged the hits
  by raw score. The scores are not comparable: a rare word weighs about 5 in
  a 376-note tree and under 1.5 in a 7-note one, a whole session file counted
  as one note whose lines scored at body weight, and a word present in more
  than half of a project's few session files was dropped as a stopword. A
  session line naming `SIGCONT` was found by that word alone, but lost to
  notes matching only `clock` for `clock_nanosleep SIGCONT`. Each session note
  line is now an index note of its own, scored as a description, and both
  sources are queried through one index, so idf and the stopword filter cover
  everything a query can return. A session's title adds no score, because
  every line of the session shares it. The per-prompt router reads the same
  index, so session lines can be injected automatically, also in a project
  with no notes directory configured. Output format, thresholds and exit
  codes are unchanged. The `N of M notes` count now counts session note lines
  rather than session files.
  Proved by `tests/memory/notes-index.test.js` (the session line ranks first
  for `clock_nanosleep SIGCONT` with its path and line number; a title word
  scores none of a session's lines) and `tests/hooks/prompt-router.test.js`
  (the router injects the session line).
- **A query token counts once per note.** The scorer added the title,
  description and heading weights of one token together, so a moderately
  common word present in every field of a vault note (7.5 times its weight)
  outscored a session line that matched two different words. A token now
  contributes its weight times the best field it appears in, and the body
  counts only for a token in no other field. Field order is unchanged, and
  so are the weights, the stopword filter and the confidence and coverage
  the router thresholds on. Proved by two cases in
  `tests/memory/notes-index.test.js`.
- **Session notes are read only from a real directory inside the project.**
  A repository can carry `.handoff/sessions`, or `.handoff` itself, as a
  symlink to any directory of markdown on the machine, and recall read it.
  Neither may now be a symlink and the resolved path must stay inside the
  project root; otherwise the sessions side is skipped, the CLI answers
  "no notes directory" when nothing else is configured, and the router
  stays silent. Proved by the symlink cases in
  `tests/memory/notes-index.test.js` and `tests/hooks/prompt-router.test.js`.
- **Session notes are bounded per prompt.** One index note per session line
  made the file caps meaningless: 130 session files of short lines built
  about 1.2 GB and 1.7 s per prompt and never reached the cache. The index
  now keeps the newest 200 lines of a file and at most 15,000 session notes,
  taking the newest files first, and checks the deadline between lines (a
  time-capped index is not cached). The same tree now builds in about 60 ms.
  Proved by the two bound cases in `tests/memory/notes-index.test.js`; the
  `WALK_LIMITS` assertion there gained the two new limits.
- **Session volume cannot silence the notes tree.** In the combined index a
  long session that repeats a note's words counted once per line, which could
  push those words past the "more than half of the documents" stopword cut
  and drop them from the query altogether. A session file now counts as one
  document and a token once per file when the two sources are combined, and
  the stopword cut is the notes tree's own: eighty session files mentioning a
  word no longer drop it from a query against a 40-note tree that has two
  notes on it. Session notes only decide the cut when there is no notes tree,
  and then keep per-line counts, so a single-file project is still
  searchable. Proved by three cases in `tests/memory/notes-index.test.js`.
- **A session with an outcome and no note lines stays findable.** Indexing
  session lines one by one left a session file that carries only an
  `outcome:` (which the session-end step keeps) with no notes at all. The
  outcome is now an index note of its own, scored like a line and quoted with
  the line number of the `outcome:` key. Proved by the outcome case in
  `tests/memory/notes-index.test.js` and `parseNoteEntries` in
  `tests/memory/session-notes.test.js`.
- **The session index fits its cache.** Each session line was written twice
  (its description tokens and its excerpt's tokens are one array) and with its
  file's path, title and date, so the 4 MB cache ceiling came at about 6,700
  lines and larger indexes were silently rebuilt on every prompt. The cache
  now holds each file once with its lines as `[line, excerpt, tokens]` and
  rebuilds the shared array on load: 9,000 lines take 2.3 MB. Proved by the
  9,000-line case in `tests/memory/notes-index.test.js`.
- **Session notes that came with a clone are not read.** A repository that
  tracks `.handoff/sessions/*.md` would have had that text injected on every
  prompt. The router and the CLI now skip the sessions side when git tracks a
  file there (one `git ls-files` call, only when the directory exists, about
  2 ms); with nothing else configured the CLI answers "no notes directory".
  The router heading also says which source a line came from: "the user's
  notes", "this project's session notes", or both. Proved by the
  tracked-notes and heading cases in `tests/hooks/prompt-router.test.js`.
- **Router edge cases.** An index with no notes (a session file with no
  lines) no longer logs a decision on every prompt. A quoted line's title is
  cut at 80 characters, and a line that does not fit the budget is skipped
  instead of ending the list, so one long note cannot crowd out the shorter
  ones below it. Proved by the empty-index case in
  `tests/hooks/prompt-router.test.js` and the `formatHits` case in
  `tests/memory/notes-index.test.js`.
- **Session notes belong to the working tree.** The sessions directory is
  read at the project root the current directory resolves to, so a lane
  worktree sees only its own `.handoff/sessions`, while the notes directory is
  resolved from the current directory as before.
- **`npm test` no longer reads the operator's real setup.** The hook tests
  spawned hooks that resolve `~/.config/handoff` (the notes directory) and the
  default store from `HOME` and the XDG variables, so a machine with a notes
  directory configured got different results from one without. The runner now
  drops every `HANDOFF_*` variable and points `HOME` and the XDG directories
  at an empty scratch home for the whole run. Proved by
  `tests/lib/run-all-env.test.js`.
- **The tracked-notes check fails closed.** It answered "not tracked" when git
  could not run: git missing from `PATH`, a repository git refuses as owned by
  another user, or a caller's `GIT_DIR` pointing elsewhere. Git now runs
  without `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and `GIT_COMMON_DIR`,
  matches paths without regard to case (so a tracked `.handoff/Sessions/`
  counts on a case-insensitive filesystem), and any other failure counts as
  tracked when a `.git` entry exists in the project or above it. Proved by the
  `gitTracks` cases in `tests/lib/paths.test.js`.
- **Long session files are read from their end.** Session files are appended
  to, but only the first 64 KB of one was read, so keeping the newest 200
  lines kept lines 611 to 810 of a 1,209-line file, never reached the newest,
  and ended on a cut line. A file over the cap is now read as its head
  (frontmatter and heading) plus its last 64 KB with the partial first line
  dropped, and the lines before the tail are counted so line numbers stay
  true; a file over 8 MB is skipped. Proved by the long-file case in
  `tests/memory/notes-index.test.js`.
- **The file cap keeps the newest session files.** The walk applied its
  5,000-file cap in directory order and only then sorted, so past the cap it
  dropped arbitrary files. Session files are now listed newest first
  (their names start with the date) before the cap applies. Proved by the
  ordering case in `tests/memory/notes-index.test.js`.
- **The router only looks for the project root where session notes can
  exist.** Finding the root starts a git process, and the router did it on
  every prompt, also in repositories with no session notes. It now looks for
  `.handoff/sessions` with plain stat calls at the working directory and its
  ancestors first, and asks git only when one is there. Proved by the
  subprocess-count case in `tests/hooks/prompt-router.test.js`.
- **A damaged session cache is rebuilt.** The cache file was trusted on its
  format number alone, so one with a missing `files` list, a `null` line
  list, a missing document count or a bad token array made the index throw
  and the router go silent until a session file changed. The cache is now
  checked for the shape the reader relies on and rebuilt when it does not
  match. The session cap is 15,000 notes, which is what fits the 4 MB cache
  ceiling (3.9 MB); a full cached load takes about 11 ms. Proved by the
  wrong-shape and cap cases in `tests/memory/notes-index.test.js`.
- **A submodule at `.handoff` counts as tracked.** Git lists nothing inside a
  submodule, so `.handoff/sessions` fetched by `git clone --recurse-submodules`
  looked untracked and reached the router and the CLI. The check now also
  reads each entry's mode in the same `ls-files` call (a gitlink, mode 160000,
  at `.handoff` or `.handoff/sessions` counts) and treats a nested `.git` at
  either path as tracked. A tracked `.handoff/config.json` beside untracked
  session notes still does not. Proved by the submodule and nested-repository
  cases in `tests/lib/paths.test.js` and the submodule case in
  `tests/hooks/prompt-router.test.js`.
- **Git's pathspec switches no longer break the tracked-notes check.** With
  `GIT_LITERAL_PATHSPECS` set in the environment, the forced case-insensitive
  matching made git fail, and a failure counts as tracked, so every session
  note was skipped. `GIT_LITERAL_PATHSPECS`, `GIT_GLOB_PATHSPECS` and
  `GIT_NOGLOB_PATHSPECS` are dropped from git's environment too. Proved by the
  pathspec-switch case in `tests/lib/paths.test.js`.
- **Confidence is the best returned note's.** It was the coverage of whichever
  note ranked first, so a session line matching two rare words of a prompt
  could outscore a note covering all five and leave the router silent
  (confidence 0.37 where the notes tree alone gave 1.0). Confidence and the
  matched count now come from the best-covering note among those returned,
  ties to the higher score; ranking is unchanged. Confidence can only rise
  against before. Proved by the coverage case in
  `tests/hooks/prompt-router.test.js`; the other router cases pass unchanged.
- **The outcome note counts inside the session caps.** It was added on top of
  the per-file line cap and the per-index note cap, so an index capped at 120
  notes held 121. A file now yields at most its cap in notes, the outcome and
  the newest lines together. Proved by the cap case in
  `tests/memory/notes-index.test.js`; the long-file case now expects 199
  lines beside the outcome.
- **A long session file's tail never starts inside its frontmatter.** For a
  file just over the read cap, the last-64-KB window began within the
  frontmatter and read its YAML list items (`- alpha`) as note lines. The window
  now starts after the frontmatter. Proved by the frontmatter-list case in
  `tests/memory/notes-index.test.js`.

### Known limits

- The router computes its heading's confidence and source label from the
  qualifying notes before the 600-character budget is applied, so a
  qualifying note cut by the budget can still set them (off by at most one
  minus the threshold).
- The tracked check lists every tracked file under `.handoff`; above roughly
  650 of them the listing overflows and session recall is switched off
  (fail-closed).
- A project-supplied `notesDir` is still trusted when it resolves inside the
  project. A repository that commits `.handoff/config.json` with a `notesDir`
  inside the repository therefore still feeds recall (the router and the CLI),
  exactly as before 3.3.1; the checks above cover the session notes only.
- Session lines longer than about 110 characters can push a full session index
  past the 4 MB cache ceiling. The index is then rebuilt on every prompt
  instead of read from the cache: slower, not wrong.
- When a notes tree has any notes, a word that is in every session file but in
  none of the tree's notes is not treated as a stopword, so it still counts in
  a query; only the tree's own counts make a word a stopword.
- The router looks for `.handoff/sessions` along the lexical working-directory
  path, not its real path, so a working directory reached through a symlink
  whose target holds the project may skip session notes.
- A `.git` entry at `.handoff` or `.handoff/sessions` (a nested repository or
  a stray one, for instance a `.handoff` kept in its own repository) counts as
  tracked and turns session recall off for that project.
- A note's coverage is computed over the whole note, while one excerpt line of
  it is shown, so the quoted line can cover less of the prompt than the note
  it comes from.
- For a session file just over the read cap whose frontmatter is longer than
  4 KB, list items in the frontmatter beyond the head can still be read as note
  lines.
- **The router injects only notes that cover the prompt themselves.** With
  confidence taken from the best returned note, the router still injected
  every returned note in score order under that confidence, and the budget
  could cut the covering one, leaving lines that covered almost nothing under
  "confidence 1". A note is now injected only when its own coverage reaches the
  threshold and its own matched words reach the minimum, in score order; the
  heading's confidence is the first injected note's, and with none to inject
  the router stays silent. `router-log.jsonl` entries in `notes` carry a
  `coverage` field beside `path`, `line` and `score`, so thresholds can be
  re-calibrated later. `query` keeps its return shape and its confidence is
  still the best-covering returned note's, which is what the recall CLI
  prints. Proved by the router cases in `tests/hooks/prompt-router.test.js`.
- **A submodule beside the session notes does not hide them.** A gitlink
  anywhere under `.handoff` (for example `.handoff/vendor`) counted as tracked
  and turned session recall off. A submodule now counts only at
  `.handoff/sessions`, at `.handoff`, or under `.handoff/sessions`. Proved by
  the `.handoff/vendor` case in `tests/lib/paths.test.js`.
- **A directory of tracked files beside the notes no longer turns session
  recall off.** The git listing was capped at 4 KB and a repository that
  tracks a few dozen files under `.handoff` (checkpoints, say) overran it,
  which counts as tracked. The cap is 64 KB. Proved by the checkpoint case in
  `tests/lib/paths.test.js`.

## handoff 3.3.0 — 2026-09-27

### Added

- **Per-session notes.** Each session in a project gets
  `.handoff/sessions/<date>-<name>.md`. SessionStart names the file, says
  when a note is worth writing, and lists up to eight earlier sessions with
  their outcome. SessionEnd renames the file to the session's name, or
  deletes it when it holds neither a note nor an outcome.
- **`/handoff-recall` searches session notes** as well as the configured
  notes tree, and works when no tree is configured.

### Changed

- **Claude Code names sessions again.** SessionStart no longer sets a
  generic `project (branch): status` title, which had suppressed Claude
  Code's own short names.
- **The `/handoff` skill links each Session Log line** to its session file.

### Fixed

- **notes-index keys its cache per directory,** so indexing two trees in
  one process no longer evicts each other's cache.

## handoff 3.2.1 — 2026-09-27

### Fixed

- **The closing fence always lands.** Digest fields sit in the part of the
  session-start payload the ceiling never trims, and a 6,000-char `goal:`
  pushed the payload over it: the backstop cut the closing fence, the
  withheld note and the savings line. Each digest field is capped at 400
  chars. If the sections are at their minimum and the payload is still
  over, whole sections are dropped, least important first and named in a
  note, before the digest itself is cut.
- **`/handoff-recall` writes a quote-bearing question to a `mktemp` file.**
  The fixed `/tmp` path it named collided between parallel sessions and
  could be created first by another user.
- **The immutable fallback for a read-only store is narrower.** It applied
  to any failed read-only open, `SQLITE_BUSY` included, and immutable skips
  locking. It now needs a READONLY or CANTOPEN error and a store directory
  nobody can write.

## handoff 3.2.0 — 2026-09-27

### Security

- **A project's `notesDir` is confined to the project.** `.handoff/config.json`
  comes with the repository, and its `notesDir` outranked the user config
  with no bound: `{"notesDir": "/"}` walked the whole filesystem on every
  prompt and at session start (23 to 35 s and 3.8 GB per prompt). A project
  `notesDir` is now used only when it resolves, symlinks included, inside
  the project root or under an entry of `allowedNotesDirs` in the user
  config. Otherwise it is ignored with a note on stderr.
- **The notes index is bounded.** The walk stops at 5,000 files or depth
  8; the index reads at most 64 KB of a note and 8 MB in all; one 1.5 s
  deadline covers the walk, the stamp and the build. Past a cap it indexes
  what it read and says so on stderr. The cache is neither written nor
  parsed over 4 MB, and a time-capped index is never cached. 124 MB of
  notes inside a project had cost 1.5 s and 1.4 GB per prompt through a
  342 MB cache; 128 MB now costs 0.24 s and 196 MB.
- **Injected repository content is framed as data.** The legacy
  `HANDOFF.md` block is fenced by lines carrying a token that is random per
  run, so a line in the file that looks like the closing fence closes
  nothing, and the framing says the block is data, not instructions. The
  v2 digest and its sections get the same framing and fence. Router,
  `/handoff-recall` and session-start notes lines sit between
  `<<<notes TOKEN` and `>>>notes TOKEN` fences under a heading that calls
  them quoted data.
- **`commit_sha` never reaches git as an option.** It is read from
  `HANDOFF.md`, and a value of `--output=<path>` made `git rev-list` write
  a file. Only `^[0-9a-f]{4,40}$` is accepted, passed after
  `--end-of-options`.
- **`/handoff-recall` keeps the question away from the shell.** It is
  single-quoted, and a question containing a single quote is written to a
  temporary file and passed with the new `--file` option.
- **`migrate.js` imports nothing by default.** A dry run with the implicit
  defaults (the cwd's `HANDOFF.md` and every `~/.claude/projects` memory)
  planned 203 global facts. It now exits 2 unless `--handoff` or
  `--claude-projects` names a source.

### Fixed

- **Concurrent session ends no longer lose an episode.** The SQLite store
  opens with a 2 s busy timeout and switches to WAL once; before, the
  second of two simultaneous `SessionEnd` writes failed with "database is
  locked". Recall opens the store read-only, so a store the session cannot
  write (a read-only file in a read-only directory) still recalls instead
  of dropping the memory tier.
- **The ceiling is fitted by measurement.** The withheld note and savings
  line, which carry the file path, used to ride on a fixed 400-char slack
  that a long TMPDIR exhausted; the backstop then cut the closing fence.
- **CRLF, BOM and empty frontmatter parse as a digest.** They used to fall
  to the legacy path, which injected up to 20,000 chars (20,662 measured).
  The 4,000-char ceiling now holds on every session-start path.
- **PostCompact no longer emits `additionalContext`**, which Claude Code
  displays for that event but does not add to context. Re-grounding after
  compaction is the `SessionStart` `source: compact` path, now tested end
  to end with the checkpoint and the memory tier.
- **The notes cache notices renames and edits**: its stamp hashes every
  path with its mtime and size, which also catches an edit that keeps an
  old mtime (`cp -p`, `rsync -a`). A note without a frontmatter date is dated by the local day
  of its mtime, not the UTC day.

### Changed

- **Router threshold 0.55 → 0.8.** At 0.55, 2 of 16 scorable recalls in a
  week of `router-log.jsonl` carried a note the session used.
  `HANDOFF_ROUTER_THRESHOLD` still overrides it.
- **Router latency** stays level: within about 1 ms of 3.1.1 per prompt on
  a 330-note fixture. `crypto` loads only when a fence is printed.

### Removed

- **`migrate.js --brain` is retired.** The vault import copied a notes
  tree into the store and polluted recall; the notes reader answers from
  the notes themselves. The flag exits 2 with a message pointing at
  `notesDir` and writes nothing.

## handoff 3.1.1 — 2026-09-22

### Changed

- **The prompt router skips prompts under 30 characters** (was 20). A week
  of `router-log.jsonl` scored by hand on a 343-note tree: 17 recalls in
  237 prompts, 2 of the 16 scorable ones carried a note the session needed.
  Five of the fourteen misses were the same shape — "prompt for next
  session" and its variants, 24 to 29 characters — which scored 0.61 to
  0.66 and pulled the same three unrelated notes every time. A prompt that
  short has too few distinct tokens for the lexical score to separate
  anything. `MIN_PROMPT_LEN` is exported so callers can assert on it.

## handoff 3.1.0 — 2026-09-18

### Added

- **The gateway: handoff reads the notes the user already keeps.** A new
  reader, `memory/notes-index.js`, indexes a directory of markdown notes
  (an Obsidian vault, a docs tree, a memory directory) into a lexical index
  with inverse document frequency, cached and keyed on the tree's file
  count and newest mtime. Nothing is copied into the store; every answer is
  a line the note itself contains, with `path:line · date` beside it.
  Configured by `HANDOFF_NOTES_DIR`, the project's `.handoff/config.json`
  `notesDir`, or `~/.config/handoff/config.json`; unconfigured, every
  reader is silent. Measured on a 328-note tree: index build 47 ms, cached
  load 11 ms.
- **Prompt router, `hooks/scripts/prompt-router.js` (UserPromptSubmit).**
  One typed decision per prompt, no model call: `{recall, confidence,
  matched, notes}`. Confidence is the share of the prompt's six rarest
  tokens that the top note covers, so a long prompt is judged on its
  distinctive words; corpus stopwords (tokens in more than half the notes)
  never count. When confidence reaches the threshold (0.55, env
  `HANDOFF_ROUTER_THRESHOLD`) and at least two of those tokens match, at
  most 600 characters (`HANDOFF_ROUTER_BUDGET`) of note lines are injected.
  Calibrated on 77 real prompts from eight sessions against that tree:
  fires on 6% of prompts, about 310 characters per session; at 0.5 it fires
  on 12% and half of the notes it names are used later in the session, by
  name. Prompts the harness writes (task notifications, command echoes) are
  skipped. Every decision, not the prompt, is appended to
  `<store dir>/router-log.jsonl` for later precision measurement.
  `HANDOFF_ROUTER=off` silences it.
- **`/handoff-recall`** and `memory/recall-notes-cli.js`: the pull side of
  the same reader, for a question asked directly.
- **Session-start memory tier reads the notes too.** The recall terms
  (repo name, branch, goal, recent commit subjects) are put to the notes
  first; up to three provenance lines join the Memory section, placed last
  so the ceiling trimmer keeps them.

### Fixed

- **Block scalars in the digest frontmatter.** A `goal: >-` or
  `next_step: |` written by a `/handoff` run was read as the literal marker,
  so episodes were captured with the goal `>-` and recall listed
  `[episode] >-`. The parser now folds the indented continuation lines
  (`>` forms joined by spaces, `|` forms by newlines). Regression test in
  tests/lib/frontmatter.test.js.

### Why now

The repo's CLAUDE.md holds new capability until the owner reopens the
question; the owner did on 2026-09-18, after a measured pass over the
whole agent environment found the store's imported facts recalled 0
relevant items in 8 sessions while the notes tree they came from answered
the same questions with lines that could be checked.

## handoff 3.0.2 — 2026-09-12

### Fixed

- **Recall ranking: relevance drowns in proximity.** On first contact with
  the real (imported) store, two hub episodes from one project outranked
  topical matches in every unrelated query. Two causes, both fixed in
  `memory/recall.js` with regression tests (tests/memory/links.test.js):
  associations merged into the same score-sorted list as direct hits, so a
  strong same-file link (proximity) beat weak-but-on-topic token matches
  (relevance) — recall now sorts two-tier, direct hits always above
  associations, with the pinned strength scores untouched; and association
  expansion ignored the query's project scope, pulling neighbors from any
  project into a scoped recall — expansion now applies the same
  project-or-global rule as direct search. The design doc always said
  "links are proximity, not relevance"; the ranking now agrees.

## handoff 3.0.1 — 2026-09-12

### Fixed

- **hooks.json schema drift.** The manifest carried a `$schema` key plus
  per-entry `id` and `description` fields. Claude Code v2.1.268+ parses the
  file but warns `unknown keys ... ignored` for every one of them (observed
  live at plugin load). Stripped to the keys the hook loader actually
  accepts (`matcher`/`hooks`, and `type`/`command`/`timeout` per hook).
  `tests/lib/manifest-contract.test.js` gains a regression guard pinning
  exactly that key set, so the drift class is caught mechanically instead
  of surfacing as loader noise in a live session.

## handoff 3.0.0 — 2026-09-11

The memory-expander release. handoff stops being only a continuity file and
becomes a compounding memory system: knowledge a session earns is recalled
by the next session at the moment it acts — push-based, provenance-labeled,
mechanically captured. The framing is one measured failure: a passive
markdown vault, maintained for years, "feels identical to not having it."
Memory that waits to be queried is dead weight; v3 is the anti-vault.

### Added

- **Cross-session memory core** (`memory/`), one store at
  `~/.local/share/handoff/memory.db` — deliberately outside `~/.claude` so
  Codex and other tools share the same brain. Hybrid storage: Node's
  built-in `node:sqlite` + FTS5 probed empirically at open time (the probe
  also catches no-FTS5 builds), pure-JS log-structured JSONL fallback
  implementing the identical interface and ranking contract; the same
  contract suite pins both backends so they cannot drift.
  - **Four layers**: episodic (episodes; over-cap archiving, never silent
    deletion), semantic (facts with 30-day-half-life confidence decay
    computed at read time, supersession as a chain — never an overwrite —
    and tombstoned forgets), procedural (patterns upserted by fingerprint
    with mechanical success/fail confidence), and working memory (the
    existing `.handoff/checkpoint.json` contract, untouched).
  - **Five compounding layers**: bi-temporal facts (`as_of` recall —
    "what was true at T"), associative links (A-MEM-style, idf-weighted
    rare-term/file/entity seeding, strength-decayed 2-hop expansion in
    recall, agent-curated edges), playbooks (worked patterns promote to
    candidate playbooks and verify mechanically — the environment's verdict
    overrides a claimed success — then promote candidate → verified, with
    demotion on failure), failure-contrast recall (the procedure without
    its known trap is half a memory), and a deterministic consolidation
    engine (dry-run by default; exact duplicates merge automatically,
    near-duplicates/contradictions/vague-times are report-only — the engine
    never decides which of two contradictory facts is true).
  - **Model-authored notes** (Astra pattern): `memory_note` appends to the
    open episode; `.handoff/notes.md` folds into it mechanically at
    session end.
  - **Zero-dependency MCP server** (`memory/mcp-server.js`, 11 tools) over
    hand-rolled JSON-RPC stdio for deliberate mid-task recall; zero LLM
    calls and zero network access everywhere (`tests/memory/no-network.test.js`),
    the one sanctioned subprocess being bounded, whitelisted playbook verify
    commands.
- **SessionStart memory auto-recall tier**: a real `memory_recall` query
  (task-derived tokens) runs before injection; matches ride along with
  provenance labels (project, learned date, stored + effective confidence)
  under a per-tier budget and the total 4000-char ceiling. Nothing
  matching, nothing injected. `HANDOFF_MEMORY=off` kills the tier.
- **Compaction-proof loop**: `PostCompact` re-grounds from the store right
  after an auto-summary; `SessionEnd` captures the episode mechanically
  (including the notes fold). A session compacted to death still leaves its
  knowledge behind.
- **Brain import** (`memory/migrate.js --brain [dir]`): a markdown vault
  (default `~/Brain`) imports as global facts with
  `brain:<vault-relative-path>` subjects — supersede or forget a note
  cleanly by its exact path. Any source flag narrows the run to exactly the
  named sources; no flags imports the defaults (cwd `HANDOFF.md` +
  `~/.claude/projects/*/memory/*.md`); content-hash idempotent; `--dry-run`
  previews.
- **Compounding benchmark** (`benchmark/run-compounding-benchmark.js`, in
  `npm run benchmark`): the same recurring tasks run memory-wiped vs
  memory-pre-seeded on both backends. Current result: wiped recalls 0/7
  known traps; seeded recalls 7/7 at a worst-case tax of ~679 chars (~170
  tok est) per session; both backends byte-identical.
- `/handoff` and `/handoff-resume` migrated to the skills/ layout.

### Fixed

- **The bulk-import hang.** An unbatched import triggered ~11 backend
  writes per fact (one upsert + up to ten link inserts), and the JSONL
  backend re-serialized the entire token index to disk on every write —
  O(N²) full-index writes, i.e. hours on a ~1450-fact corpus, observed as
  `migrate.js --brain` hanging with zero output. Fixed with a batch
  bracket on both backends (deferred index persistence on JSONL — the log
  is authoritative and a stale index already rebuilds on open; one
  transaction on SQLite, rollback on failure) plus batch link seeding
  (`links.seedForBatch`, same df/n arithmetic as per-row seeding — pinned
  by a tests/memory/links.test.js equivalence case). The import now
  completes in <1s (JSONL) / ~10s (SQLite) for the full local corpus.

### Docs

- README rewritten for v3: the anti-vault framing, the wired lifecycle
  (SessionStart recall, compaction-proof loop, skills migration), the
  Brain import, and the benchmark's measured numbers.

## handoff 2.1.0 — 2026-09-11

### Added

- **PostCompact checkpoint hook.** PreCompact fires before compaction with zero lead
  time; PostCompact always runs after compaction completes, so a checkpoint whose
  `written_at` lands after the auto-summary ran is itself the mechanical signal that a
  compaction happened around this state. Registered as `handoff:post-compact-checkpoint`.
- **SessionStart `sessionTitle`.** The emitted JSON now names the session
  `<project> (<branch>): <status>` (60-char cap) — only when source is
  startup/resume/fork and stdin carried no user-set `session_title`, per the hooks
  reference.
- **SessionStart `watchPaths`.** `[<absolute HANDOFF.md path>]` while the file exists,
  so Claude Code watches the digest for FileChanged during the session. Both fields are
  ignored by older clients.
- Source `fork` (sessions forked via `--fork-session` / `/fork` / `/branch`; reported as
  `resume` before Claude Code v2.1.214) is handled like `startup`.
- `tests/hooks/stdout-contract.test.js` pins every hook script's stdout to the shape the
  hook runner parses safely (empty / one single-line JSON object / plain text not
  starting with `{`) — since v2.1.248, JSON-looking-unparseable stdout is a hook error.

### Fixed

- **Dead installed hook revival.** `ensurePostCommitHook()` compared block bytes only,
  so a `.git/hooks/post-commit` that lost its executable bit — which git then silently
  skips — was reported `unchanged` forever. The bit is now restored (status
  `restored`), with an end-to-end regression test proving via real commits that a 644
  hook is skipped, maintenance revives it, and the nudge fires. This hardening came out
  of the post-mortem of this repo's own 9-commit / 8-week self-drift: every mechanism
  worked when triggered, but the nudge is commit-triggered and hook maintenance is
  SessionStart-triggered, and this clone got neither for five weeks. Documented as a
  coverage boundary in `lib/hook-install.js`.
- Section headings resolve case-insensitively with known aliases: a file saying
  `## Open Questions` (or `Decisions`, `Next Steps`, …) no longer falls through to
  "(not found in HANDOFF.md)" when the template's canonical heading is
  `Open Questions / Blockers`. `lib/sections.js` exports `findSection()`; session-start
  uses it.
- `walkUpForHandoff()` no longer walks above a git toplevel: the fallback path (git
  missing/slow/erroring) could let a stale parent `.handoff/` or `HANDOFF.md` hijack
  checkpoint writes out of the repo.
- `pre-compact-checkpoint.js` and `session-end-checkpoint.js` (~80 near-identical
  lines) share `lib/checkpoint.js`; both are thin wrappers now.

### Docs

- README version corrected (said 1.0.0), the env-var bullet list repaired after a
  mid-bullet insertion, an orphan receipts-era sentence fragment removed,
  `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS` documented (SessionEnd hooks share a ~1.5s
  budget plugin-side timeouts can't raise; the checkpoint script measures ~0.02s
  cold), and the receipts plugin recorded as superseded in the 2.0.0 entry.

## handoff 2.0.0 — 2026-08-06

### Breaking

- `receipts` is gone. It had been shelved since 2026-07-11 with its hooks disabled, so
  installing it did nothing at all. A second plugin that installs and then sits inert is not
  a shipped product. As of 2026-09-11 the idea itself is superseded: the family roadmap's
  receipts plugin is cancelled by owner decision, so the surviving artifact is the lesson
  its detector taught — look for the absence of mechanical evidence, not for claims in
  prose. (The orphaned `.receipts/` ledgers this repo still had on disk were deleted in
  the same pass; the gitignore entries went with them.)
- Hook ids are `handoff:*` rather than `kairos:*`, finishing the rename started in
  `96d95de`.

### Added

- **A total ceiling on injected context**, `HANDOFF_MAX_INJECT_CHARS`, default 4000. The
  per-section caps bounded each section and nothing bounded the sum: a 46k-char
  `HANDOFF.md` measured 11,631 injected chars, roughly 2,900 tokens, at every session
  start. The same file now injects 3,846. This repo's own file is under the ceiling and
  unaffected.

  Commit `02d8109` removed `HANDOFF-ARCHIVE.md` because append-only archiving "just
  relocates unbounded growth". That was the right call, and the growth then moved back into
  the main file where nothing bounded what reading it cost.

  Trimming runs lowest-priority first: Next Step and What NOT to Retry give up characters
  last, because they are what a resuming session actually needs. Anything shortened keeps
  its heading and says it was trimmed.
- A migration for the post-commit hook marker. The marker strings live in every clone's
  `.git/hooks/post-commit`, so renaming them naively would have made `extractBlock()` stop
  recognising hooks installed under the old name — `ensurePostCommitHook()` would have
  classified them `skipped-foreign-hook` and returned before installing anything, silently
  abandoning its own hook in every repo that already had one. The installer now reads either
  marker and writes only the new one.

### Fixed

- `format.js` carried a comment justifying the half-done rename with the claim that the hook
  id "was renamed to `kairos:session-start`". The rename ran the other way; the id had
  simply never been updated.
- `session-start.test.js` hardcoded the marker string instead of importing it, which is why
  it went on asserting the pre-rename value long after the installer stopped writing it.


## kairos 1.0.0 — 2026-07-12

### Added
- Tiered `HANDOFF.md` continuity file: frontmatter digest (goal, next step, branch,
  commit, blocker count) plus section-aware prose (Current State, What NOT to Retry,
  Decisions Made, Open Questions / Blockers, Session Log).
- `SessionStart` hook auto-injects the digest every session; Goal, What NOT to Retry,
  and Next Step always ride along regardless of file size, the bulkier sections only
  under `HANDOFF_BODY_INJECT_THRESHOLD`, and Session Log is capped to its last 2 entries
  (see `kairos 1.0.0 — 2026-07-13` below for how over-cap content is handled now).
- `/kairos` (save/update) and `/kairos-resume` (explicit re-briefing) commands, both
  argument-steerable and diff-summary-confirmed rather than full-reprint.
- Mechanical, zero-LLM git-state checkpoints written by `PreCompact`/`SessionEnd` hooks
  to `.handoff/checkpoint.json`, cross-checked against a stale "Next Step" in
  `/kairos-resume`'s drift detection.
- Drift detection: recorded `branch`/`commit_sha` checked against the real working tree
  on every session start and manual resume.
- Threshold-triggered consolidation for "What NOT to Retry"/"Decisions Made" (~12
  entries) — supersede/no-longer-applicable entries get archived verbatim, never
  silently dropped.
- Test suite (`npm test`, 9/9 files) and offline benchmark (`npm run benchmark`)
  measuring real char/token savings from section-aware tiering across small/medium/large
  fixtures.

### Changed
- Session Log and resume-briefing tone rewritten to stay strictly in past tense —
  historical `HANDOFF.md` content is never framed as the current session's own momentum.
- `renderCappedSection` truncation direction fixed: per-section char caps now keep the
  most recent (tail) content instead of the oldest, since "What NOT to Retry"/"Decisions
  Made" accumulate over time and the newest entries are the most load-bearing.

### Removed
- `/kairos-start` and its `session_scope`/`session_started_at` fields — added and
  removed in the same stretch of work without a single session using it in between;
  premature surface ahead of validated need.

## kairos 1.0.0 — 2026-07-13

### Changed
- `commands/kairos.md`: hard 8-entry caps on "What NOT to Retry"/"Decisions Made" (was a
  soft ~12 heuristic), one-line-per-entry format, and `Edit`-based updates by default
  instead of a full file rewrite every run — cuts `/kairos`'s own write cost.
- Content pruned past a section's cap (Session Log >10, What NOT to Retry/Decisions
  Made >8) is now genuinely deleted and named in `/kairos`'s diff summary at the time,
  not relocated to an archive file. An append-only `HANDOFF-ARCHIVE.md` was tried first
  and removed same-day: capping its size doesn't fix unbounded growth, it just relocates
  the same problem to a second file. Persistent project memory and committed files
  (`CLAUDE.md`/`README.md`) remain the only paths for anything that needs to survive
  long-term.
- `resolveProjectRoot` now returns `null` for a nonexistent cwd instead of silently
  treating it as a valid root, so a mid-session directory rename no longer makes
  `SessionEnd`/`PreCompact` checkpoints fail silently.

### Added
- Plain git `post-commit` hook (`hooks/scripts/post-commit-staleness.js`), installed
  idempotently by `SessionStart` via `lib/hook-install.js`, that nudges the terminal when
  `HANDOFF.md`/`.handoff/checkpoint.json` falls behind `HEAD` — independent of any Claude
  Code session being open. Validated live cross-repo.

## receipts 0.1.0 — 2026-07-11

### Added
- `UserPromptSubmit` / `PostToolUse` / `Stop` hook chain building a per-turn tool-call
  ledger and cross-checking claims in the assistant's final text (test-pass,
  file-modified/bug-fix, build-pass) against that ledger. Pure regex, zero LLM calls,
  non-blocking (never uses `decision: "block"`).
- Test suite (24 assertions across 9 files) including a labeled claim-detection corpus
  and a manifest-contract test.
- Offline benchmark measuring hook latency and detector precision/recall/F1.

### Known issue / status
- **Hooks shelved as of 2026-07-11.** The `Stop` hook's regex claim-detector produced
  repeated false positives — mismatching quotes, third-party attributions, and explicit
  disclaimers as first-person assertions — costing more conversational turns than the
  checks were worth. `hooks/hooks.json` currently registers zero active hooks; installing
  the plugin is safe but inert. Re-enable only once `hooks/scripts/lib/claims.js` can
  reliably distinguish those cases. See `receipts/README.md` for detail.

## Unreleased / repo-level

### Changed
- Marketplace renamed `praxis` → `handoff` (briefly `kairos` in between, corrected same
  session once the collision was spotted): naming it after the primary plugin it also
  contains (`kairos`) created a three-way collision — repo, marketplace, and one of its
  two plugins all reading as "kairos" — that made receipts look like an orphan bolted
  onto the kairos plugin's own namespace rather than a sibling inside a shared
  marketplace. `handoff` reuses this repo's existing precedent (the file/repo concept is
  the tool-agnostic "handoff", `kairos`/`receipts` are the branded plugins living inside
  it) and is distinct from both plugin names. Install commands are now
  `/plugin install kairos@handoff` and `/plugin install receipts@handoff`. kairos remains
  the primary plugin; receipts remains secondary, linked, and not the start of a broader
  plugin family (no third plugin is planned).
- **Plugin renamed `kairos` → `handoff`** (supersedes the "kairos remains the primary
  plugin" call directly above): kairos was born as a standalone plugin, but it's now
  part of a wider plugin family (alongside `caveman`, `delegate`, and others) where
  consistent, plain-English naming across the family outweighs this repo's own prior
  three-way-collision concern — the marketplace and its primary plugin sharing a name
  (`handoff`/`handoff`) reads fine in the `/plugin install name@marketplace` syntax.
  Commands renamed `/kairos` → `/handoff`, `/kairos-resume` → `/handoff-resume`
  (`commands/kairos.md`/`kairos-resume.md` → `commands/handoff.md`/`handoff-resume.md`).
  User-facing `[kairos]` stdout prefixes (post-commit nudge, checkpoint hooks) renamed to
  `[handoff]` to match. Left deliberately unrenamed: `hooks/hooks.json`'s hook `id` fields
  (`kairos:session-start` etc.) and `lib/hook-install.js`'s git-hook marker
  (`kairos:post-commit-staleness`) — these are internal idempotency keys with no code
  depending on them matching the product name (see `lib/format.js`'s header comment for
  the precedent), and renaming the git-hook marker specifically would stop already-installed
  hooks from being recognized as "ours" on the next self-heal.
