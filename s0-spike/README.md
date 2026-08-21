# S0 ownership-primitive spike — run 2026-08-20

Throwaway harness for the two go/no-go scenarios in plan §4 (SQLite
exclusive-lock ownership, `<group_key>.owner.sqlite`). Not part of the
shipped package; kept for reference until PR1 supersedes it with real
tests.

Run: `node test-pause-safety.mjs` and `node test-concurrent-crash-recovery.mjs`
(requires Node ≥22.13 for flag-free `node:sqlite`; this machine has 25.2.0).

## Result: both scenarios PASS

- **Pause-safety** (SIGSTOP/SIGCONT): a paused-but-alive holder can never
  be displaced. Clean pass, every run.
- **Concurrent crash recovery** (kill -9, two racers): exactly one winner,
  every time — 180/180 across three 60-iteration runs. Zero double-acquires
  observed in ANY run, including the buggy first version of the test.

## One real finding: acquisition needs a bounded retry

A hard crash (`kill -9`) mid-transaction leaves a hot rollback journal file
on disk (verified: a real `-journal` file appears). SQLite's own recovery
of that journal on next open involves internal locking, and with
`busy_timeout=0` a *transient collision during that recovery* — not real
ownership contention — can fail an acquisition that would have succeeded
milliseconds later. Measured: ~7% of crash-recovery trials (2/30) had BOTH
racers fail on a single bare attempt. Wrapping acquisition in up to 5
retries at 20ms apart (`tryAcquireWithRetry` in `lock.mjs`) eliminated it:
0/180 across three subsequent 60-iteration runs.

This was always a **liveness** gap (spurious unavailability right after a
crash), never a **safety** gap — no run of any version, buggy or fixed, ever
produced two simultaneous winners. The plan is updated (§3.2, §4) to
specify the retry-wrapped acquisition, not a bare single attempt.

## One test-design bug caught along the way

The first version of the concurrent-crash-recovery test used a
short-lived "acquire, report, release" probe for both racers. That let
both legitimately succeed *sequentially* (B acquires and releases before C
even tries) and would have reported a false pass on a genuinely unsafe
design, or masked information either way. Fixed by having both racers hold
the lock open like a real daemon would (same code as the pause-safety
holder), so the test actually exercises simultaneous acquisition against a
live connection, not a rapid acquire/release.

## Not yet verified

Windows named-pipe / SQLite-on-Windows locking behavior — this spike ran
on macOS only. POSIX file locking underlies `BEGIN EXCLUSIVE` on
macOS/Linux, which is standard, well-understood behavior; Windows should
be re-run before shipping Windows support rather than assumed to match.

## Harness hardened (second-round review), re-run 2026-08-20

Four evidence-quality fixes, none changing the design under test:

1. Retries are now scoped to genuine `SQLITE_BUSY`/`SQLITE_LOCKED`
   (errcode 5/6). Any other error propagates immediately, tagged
   `.retryable = false`, instead of being silently retried into a false
   "just busy."
2. A race loser only counts if it reports `FAILED_TO_ACQUIRE` (exhausted
   retries against genuine contention). Any other exit is `UNEXPECTED` and
   fails the iteration loudly — no longer folded into "lost the race."
3. `killAndAwaitExit` replaces fixed sleeps after `SIGKILL`/`SIGSTOP`
   cleanup — the next step now waits on the real `exit` event rather than
   assuming teardown finished within an arbitrary delay.
4. The pause-safety probe (`attempt.mjs`) now goes through
   `tryAcquireWithRetry`, the same path production code uses, instead of a
   bare single-shot attempt.

Result: unchanged. 180/180 iterations, zero double-acquires, zero
UNEXPECTED outcomes, across three fresh 60-iteration runs on the hardened
harness.

## S0 item 1: herdr named-session round-trip + nonce/manifest handoff — PASS

`herdr-roundtrip.mjs`. Confirmed: a dedicated named session
(`--session agentflock-s0-spike`) is genuinely isolated from the default
(different socket, default session's server not even running); a
workspace/pane created there; a "turn" writing an artifact + completion
manifest via atomic temp-write-then-rename; the manifest's nonce checked
exactly, not inferred from file stability. 4/4 clean runs.

Findings, folded into the CLI-quirks list below:
- `pane run` prints nothing on success (unlike other socket-API
  subcommands, which emit a JSON envelope) — the real adapter needs a
  non-JSON code path for this one call.
- `pane wait-output` needs its pane-id positional BEFORE its options,
  inconsistent with `workspace`/`pane split`'s more flexible ordering.
- **Major finding, not just a CLI quirk:** using `pane wait-output` to
  detect turn completion produced a reliable FALSE POSITIVE — the text
  match fired on the ECHOED INPUT line (the sentinel `echo TURN_DONE` is
  literal text inside the command being typed, and the pty echoes input
  the instant it's received, before execution). This is exactly the
  failure mode plan §2 already warns about ("terminal reads are
  lossy... never load-bearing for correctness"). Fixed by polling for the
  manifest FILE instead, which is what the actual design already
  specifies — this empirically vindicates that design decision rather
  than finding a new flaw in it.
- Embedding literal newlines inside a single-quoted `pane run` argument
  sends raw newline bytes through the pty mid-command, which bash's
  interactive line editor treats as real Enter keypresses (`quote>`
  continuation prompts). Fixed by keeping commands on one logical line
  (`printf '%b'` with escaped `\n`, not raw newline bytes).

## S0 item 2: kill escalation contract (+ an informational pty note) — PASS

`herdr-interrupt.mjs`. **This section describes the CURRENT, corrected
version of the file.** An earlier version of this spike labeled its
scenarios "steer" and "cancel-turn," which a later review found didn't
match what those controls actually are in the plan (§3.2) — see "Fourth
review pass" below for that correction. The file now tests only what a
herdr spike legitimately can: the `kill` tier's full escalation contract,
plus one clearly-labeled informational finding that is explicitly NOT a
validation of `steer`.

What's verified, 5/5 clean runs, 22 checks:
- **Informational only** (not `steer` — production steer is pure journal
  state and never touches a pane): text sent to a busy foreground process
  queues and is consumed once the shell frees up, without disrupting the
  running turn.
- **`kill` validator — strict numeric domain + safety rail:** rejects
  pgid 0, pgid 1, AgentFlock's own process group, and (tightened on a
  later review) NaN, undefined, negative numbers, non-integer floats,
  numeric strings, and null — not just the two exact reserved values.
- **`kill` race mitigation, unit-tested deterministically:** a process that
  settles in the gap between the busy-check and the kill decision is
  correctly NOT killed — verified via an injectable fake reader returning
  "still busy" then "settled" on two successive calls, not real timing
  (real timing is what caused this spike's earlier flakiness).
- **`kill` scenario 1 (no escalation needed):** a well-behaved process
  settles on Ctrl-C alone; the contract correctly does not escalate to
  SIGKILL.
- **`kill` scenario 2 (full escalation):** a process that ignores SIGINT
  (`trap '' INT`) is confirmed NOT stopped by Ctrl-C alone, and
  `pane process-info`'s `foreground_process_group_id` is the correct
  fallback target (SIGKILL to the whole process group via a negative pid,
  not one arbitrary pid — a script's own transient children, like a
  `sleep` inside its loop, show up as separate entries in
  `foreground_processes`).
- `cancel-turn` remains explicitly unverified — agent-specific (a graceful
  PROMPT, not a signal), genuinely untestable without a real coding agent,
  deferred to PR2.

Findings from the original run that still apply to the current version:
- `pane read` returns PLAIN TEXT by default, not JSON — a third CLI
  inconsistency alongside `pane run`'s silence and `wait-output`'s flag
  ordering.
- A fixed delay before sending Ctrl-C repeated item 1's exact mistake:
  shebang/exec overhead through a real pty took longer than an initial
  500ms guess, so Ctrl-C landed before the script reached its `trap` line.
  Fixed by polling for a "started" marker file, not guessing a delay.
- `date +%s` (1-second resolution) as a liveness-tick check was flaky
  (~1 in 3 runs) against a test that completes in a few hundred
  milliseconds. Fixed with a monotonic counter instead of a timestamp.

## CLI inconsistencies found (for the real runtime/herdr.ts adapter)

Output format is NOT uniform across socket-API subcommands:
- `workspace *`, `pane split`, `pane process-info`, `pane close`,
  `pane wait-output`: JSON envelope on stdout.
- `pane run`: nothing on success (silent, exit 0).
- `pane read`: plain text by default (no `--format json` checked yet —
  worth verifying whether one exists before PR1 writes the adapter).

Flag ordering is NOT uniform either: `pane wait-output` requires its
pane-id positional before options; `workspace`/`pane split` tolerate
`--session` in either position. The real adapter should not assume one
calling convention holds everywhere -- verify each call's actual behavior,
don't infer from a sibling command's.

## S0 item 3: coordinator client -- both union arms + fail-closed — PARTIAL

`coordinator-client.mjs`. **No provider API key (OpenRouter/OpenAI/
DeepSeek/MiniMax) was available in this environment**, so this tests the
CLIENT's own correctness against a local mock server mimicking the
OpenAI-compatible chat-completions shape -- it does NOT prove a real model
returns schema-valid JSON for our real prompts against a real endpoint.
That half stays explicitly open.

What IS verified, 3/3 clean runs, 10/10 checks each:
- Both discriminated-union arms (`context: "round"` and
  `context: "clean_audit"`) parse and validate correctly.
- **The one check that matters most:** a mock response asserting
  `decision: "stage_clean"` is REJECTED as malformed, not accepted -- this
  is the exact rev1 authority-contradiction bug, now enforced in code, not
  just prose. It must never regress.
- Malformed-but-parseable-JSON (wrong schema) retries exactly once, then
  fails closed.
- Non-JSON garbage retries exactly once, then fails closed.
- A provider HTTP error fails closed immediately, no retry (retrying a
  real outage just delays the inevitable `WAITING_HUMAN`).
- A hung connection respects its timeout and fails closed -- doesn't hang
  indefinitely.
- An unreachable endpoint (connection refused) fails closed the same as
  any other provider failure.

**TODO before this item is fully closed:** re-run against a real
provider endpoint once an API key is available, confirming a real model
(1) actually returns schema-valid JSON for our real coordinator prompt,
and (2) that the "round" vs "clean_audit" context is something we can
reliably ask for and get back correctly (e.g. via `response_format` /
structured outputs, whichever the chosen provider supports).

## Fourth review pass — three corrections applied, one terminology bug fixed at the plan level

1. **Interrupt spike mislabeled what it was testing (real bug, not just a
   spike issue).** The original "steer" scenario validated a herdr
   pty-input-queuing property, not production `steer` (which is pure
   journal state and needs no herdr spike at all). The original
   "cancel-turn" scenario tested Ctrl-C against a trap handler, but the
   plan defines `cancel-turn` as a graceful *prompt*, not a signal — Ctrl-C
   is `kill`'s mechanism. **Fixed at the plan level first** (§3.2 rewritten
   with the corrected three-tier definitions and a full `kill` escalation
   contract — Ctrl-C → wait → re-fetch current foreground pgid → validate
   → SIGKILL the group), then the spike (`herdr-interrupt.mjs`) rewritten
   to match: an informational-only pty-queuing scenario clearly labeled as
   NOT validating `steer`; two `kill`-contract scenarios (well-behaved
   process settles on Ctrl-C alone, no escalation; SIGINT-ignoring process
   needs the full SIGKILL-group escalation); a standalone validator with
   unit tests for the safety rail (reject pgid 0, pgid 1, AgentFlock's own
   group, a stale/non-current pgid). `cancel-turn` stays explicitly
   unverified, deferred to PR2 against a real agent.
2. **Coordinator validation tightened.** `validateVerdict` now requires
   `rubric_scores` (an object, all-numeric values) for round verdicts,
   requires `reasons: string[]` for BOTH contexts (was round-only before),
   and rejects unexpected top-level fields. Five new negative tests prove
   each of these was previously accepted and now isn't. Still hand-rolled
   property checking, not full JSON-Schema/structured-outputs — that
   remains real PR2 scope against a real provider, stated explicitly so
   this PASS is never mistaken for that stronger guarantee.
3. **Artifact-hash assertion was comparing a value to itself.** The
   round-trip test computed one hash from an in-memory string, then
   compared it against a manifest built from that SAME string — both sides
   traced to one computation, so file corruption between "hash decided"
   and "bytes written" would never have been caught. Fixed to
   independently hash the actual bytes read back from `build.md`, plus a
   genuine negative test (deliberately corrupt the file afterward, confirm
   the hash check now disagrees) proving the check can actually fail.

All three re-run clean: round-trip 1/1 (plus repeats from the original
pass), interrupt 3/3, coordinator 15/15 checks (was 10, +5 new negative
cases). Item 3's real-endpoint half remains explicitly open — the mock
proves client behavior, not real model compliance, provider-specific
structured-output syntax, model-name availability, or token/rate-limit
handling.

## Fifth review pass — same bug shape found in a new place, plus a strict-domain gap

1. **P1, safety-critical: `killTier` compared a value to itself again.**
   The exact same shape of bug as the artifact-hash issue above, just
   relocated: `validatePgidForKill(atKillTime.foregroundPgid, {
   currentPaneFpgid: atKillTime.foregroundPgid })` compared one snapshot to
   itself, which can never fail — it gave no real freshness guarantee at
   all. If the target process settled (exited on its own) in the gap
   between the busy-check and the kill syscall, the old code would still
   fire SIGKILL at a pgid the OS may have already reaped and reassigned to
   an unrelated process. Fixed: `killTier` now takes two genuinely
   INDEPENDENT reads — one after the settle wait, and a second immediately
   before acting — and aborts if the second read shows `settled`. This is
   unit-tested deterministically with an injectable fake reader (two
   canned sequential results: busy, then settled) rather than depending on
   real process timing, which is what caused this spike's earlier
   flakiness in unrelated places. A residual sub-millisecond TOCTOU window
   between the second read and the actual `process.kill()` call is
   inherent to any check-then-signal design without kernel-level pidfd
   primitives (not portable across macOS/Linux) — documented as an
   accepted, known limit, not something this fix claims to eliminate
   entirely.
2. **P2: `validatePgidForKill`'s numeric domain was too loose.** It only
   rejected pgid EXACTLY 0 or EXACTLY 1 — NaN, undefined, negative
   numbers, non-integer floats, and numeric strings all passed straight
   through. A negative pgid is the sharpest danger: `-pgid` under the
   unary minus flips it positive, silently turning "kill this process
   GROUP" into "signal this single arbitrary PID" — a different, unintended
   operation. Fixed to require `Number.isInteger(pgid) && pgid > 1`; six
   new negative tests (NaN, undefined, negative, float, string, null)
   prove each was previously accepted.
3. **P3: this README's primary "S0 item 2" section still described the
   pre-correction spike** (labeled scenarios "steer" and "cancel-turn")
   even after the Fourth review pass above had already corrected the
   underlying file — a reader hitting this doc top-to-bottom would see
   contradictory claims. Rewritten so the primary section describes the
   file as it exists now; historical corrections stay in their own
   dated sections rather than living in the "current truth" section.

Re-run clean: interrupt spike 5/5 runs, 22/22 checks (was ~14, +8 new:
6 strict-domain negatives + 2 for the deterministic race test).
