# Receipts

A Claude Code plugin that mechanically cross-checks claims the assistant makes in its
final turn text — "tests pass," "I fixed `foo.js`," "the build succeeds" — against what
the tool-call record actually shows happened that turn. Pure regex matching, zero LLM
calls, non-blocking. A secondary plugin linked to [Kairos](../README.md) — installed
from the same marketplace, but independent and optional; Kairos is the primary product
here.

**Status: hooks shelved as of 2026-07-11.** The `Stop` hook's regex claim-detector
produced repeated false positives (mismatching quotes, attributions, and disclaimers as
first-person assertions), enough that it cost more conversational turns than the checks
were worth. Code and tests remain in place and green; `hooks/hooks.json` registers zero
active hooks (`"_shelved"` field explains why) so installing this plugin currently does
nothing at runtime. Re-enable only once `hooks/scripts/lib/claims.js` can reliably tell
a real first-person assertion apart from a quote/attribution/disclaimer.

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
- **A failing test/build command usually shows up as "unverified," not
  "contradicted."** Confirmed live: a real Bash `tool_response` is just
  `{stdout, stderr, interrupted, isImage, noOutputExpected}` — no error field at all —
  and `PostToolUse` does not appear to fire for a Bash call that itself errors (non-zero
  exit). So a failing test/build command typically produces no ledger entry, and a
  test-pass claim with no matching entry surfaces as "unverified" rather than
  "contradicted." Functionally this still catches the claim; `deriveOutcome`'s "error"
  branch is kept mainly for forward/other-tool compatibility rather than as the primary
  detection path.
- **Basename matching for file claims, not full-path.** Trades a little precision for a
  much lower false-positive rate on relative-vs-absolute path mismatches.

## Install

Installable, but currently inert (see Status above — hooks are shelved). From within
Claude Code:

```
/plugin marketplace add clochard04/handoff
/plugin install receipts@handoff
```

(If you're developing against a local clone instead, point `marketplace add` at that
directory's absolute path instead of the GitHub shorthand.)

## Usage

Works automatically once installed — no command required for the core behavior. One
diagnostic command is available for transparency/debugging:

```
/receipts   # show the current turn's tool-call ledger and the last check result
```

## Testing and benchmarking

Zero runtime dependencies — plain Node built-ins (`fs`, `path`, `child_process`,
`assert`, `os`).

```
npm test         # runs tests/run-all.js — unit tests for hooks/scripts/lib/*.js plus
                 # black-box spawnSync tests for every hook script, a fixture-based
                 # end-to-end test chaining all three hooks across one simulated turn,
                 # a manifest-contract test (hooks.json script paths + plugin.json
                 # commands actually exist on disk), and a correctness pass over the
                 # shared labeled claim-detection corpus (benchmark/fixtures/claims-corpus.js)
npm run benchmark # runs benchmark/run-benchmark.js — two real, offline measurements:
                 # Part A real spawnSync latency for post-tool-use.js/stop.js across
                 # ledgers of increasing size (PostToolUse fires on every tool call,
                 # unlike Kairos's once-per-session SessionStart, so this is the
                 # operationally relevant cost); Part B precision/recall/F1 for
                 # checkClaims() against the same labeled corpus the tests assert on
```

**Why no token-savings number.** Kairos's benchmark reports char/token savings because
that's literally what it does — inject less. Receipts doesn't reduce injected content at
all; its value is catching unverified claims, and its cost is per-tool-call hook latency.
Forcing a token-savings framing onto a plugin that doesn't save tokens would be dishonest,
so the benchmark measures detection accuracy and latency instead — the numbers that
actually represent what this plugin does.

## License

MIT
