# Receipts

A Claude Code plugin that mechanically cross-checks claims the assistant makes in its
final turn text — "tests pass," "I fixed `foo.js`," "the build succeeds" — against what
the tool-call record actually shows happened that turn. Pure regex matching, zero LLM
calls, non-blocking. The second plugin in the Praxis family, after Kairos.

## The problem

A model can say "tests pass" without having run any tests this turn, or "fixed the bug
in `auth.js`" while the actual edit landed in a different file. Nothing mechanical
catches that — the claim and the reality can silently diverge, and the only way to catch
it is the user re-checking by hand every time. Receipts applies Kairos's own
"verification over trust" pitch to the model's output, not just session state.

## The idea

Every turn, three hooks work together to build and check a small, per-session ledger of
what tool calls actually happened:

- `UserPromptSubmit` resets the ledger at the start of each new turn.
- `PostToolUse` appends one compact record per tool call — classified mechanically into
  `test`, `build`, `file_write`, or `other` — with an `ok`/`error`/`unknown` outcome for
  the categories that matter.
- `Stop` scans the final response text for claims in three categories (test-pass,
  file-modified/bug-fix, build/compile-pass), cross-checks each against the ledger, and
  surfaces a warning — via `additionalContext` back to the model and a `systemMessage`
  to the user — for anything unverified or contradicted. It stays completely silent when
  every claim checks out, since `Stop` fires on *every* turn and a confirmation line each
  time would just be noise.

It never blocks the turn (`decision:"block"` is never used) — this is a mechanical,
regex-only signal with real false-positive risk, meant to prompt self-correction, not
gate anything.

## Claim categories (v1)

1. **Test-pass** — "tests pass," "test suite is green," etc. Evidence: a `test`-category
   ledger entry (a recognized test-runner command: `npm test`, `pytest`, `go test`,
   `cargo test`, `jest`, `vitest`, and similar).
2. **File-modified / bug-fix** — "fixed the bug in `foo.js`," "updated `bar.py`," etc.
   Evidence: an `Edit`/`Write`/`MultiEdit`/`NotebookEdit` call touching a file with a
   matching basename.
3. **Build/compile-pass** — "the build succeeds," "compiles cleanly," etc. Evidence: a
   `build`-category ledger entry (`npm run build`, `make`, `cargo build`, `tsc`, and
   similar).

Before matching, the response text is stripped of fenced code blocks and inline code
spans (so quoted example output can't trigger a false positive), and matches preceded or
containing a negation (`not`, `n't`, `no longer`) are discarded.

## Known limitations

- **No stdout banner parsing.** Receipts only asks "did a matching command run, and did
  it error" — it does not parse test-runner output for "5 passed, 0 failed" style
  banners. This keeps the regex surface small and the false-positive rate low, at the
  cost of missing partial failures a command's own exit status doesn't surface.
- **`outcome: "unknown"` is treated as non-contradicting.** The exact `tool_response`
  shape Claude Code sends for a given tool isn't fully nailed down for every case;
  `deriveOutcome` probes a few plausible fields and falls back to `"unknown"` rather than
  guessing wrong. A genuinely failed command whose payload doesn't expose a recognizable
  error signal will register as "evidence present," not "contradicted" — an accepted
  tradeoff for v1, not a bug to chase without a concrete failing case in hand.
- **Basename matching for file claims, not full-path.** Trades a little precision for a
  much lower false-positive rate on relative-vs-absolute path mismatches.

## Install

From within Claude Code, in this directory's parent or pointing at it:

```
/plugin marketplace add /home/clochard/Projects/Handoff-Plugin
/plugin install receipts@praxis
```

## Usage

Works automatically once installed — no command required for the core behavior. One
diagnostic command is available for transparency/debugging:

```
/receipts   # show the current turn's tool-call ledger and the last check result
```

## Testing

Zero runtime dependencies — plain Node built-ins (`fs`, `path`, `child_process`,
`assert`, `os`).

```
npm test   # runs tests/run-all.js — unit tests for hooks/scripts/lib/*.js plus
           # black-box spawnSync tests for every hook script, plus a fixture-based
           # end-to-end test chaining all three hooks across one simulated turn
```

## License

MIT
