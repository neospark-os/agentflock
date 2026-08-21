# AgentFlock v1 — coordinated groups of CLI coding agents, with a web face

*Plan date: 2026-08-20 · working name `agentflock` (npm name verified AVAILABLE
2026-08-20; `muster`/`flockctl` are taken). Rename freely before first publish.*

*Revision 2026-08-20 (same day): incorporated a review that caught a real
self-contradiction (coordinator both "advisory only" AND allowed to emit
`stage_clean`) plus five other load-bearing gaps. Section 6 logs what changed
and why. Rev 1 is superseded.*

*Revision 3, 2026-08-20 (same day again): a second review verified rev2's
fix but caught that the state machine still had no explicit path to "next
stage" even though the coordinator could no longer grant it, and that the
crash-resume promise ("no duplicated or skipped turns") was stronger than a
non-atomic dispatch+journal-write can actually deliver. Both fixed; see §6.*

*Revision 4, 2026-08-20 (same day again): a third review found the
COORDINATOR_AUDIT fix from rev3 wasn't threaded into the coordinator's own
output contract in §3.4 — two sections disagreed about what the coordinator
is allowed to say — and that "silence/no-objection" as written could be read
as silence-equals-approval, the opposite of fail-closed. Also: the egress
policy exempted `codex exec` from redaction when it still sends repo content
off-machine; `flock` had no real Node implementation story; and
`candidate_clean` didn't check scope or tree-mutation. All fixed; see §6.*

*Revision 5, 2026-08-20 (same day again): a fourth review approved S0 but
held PR1 back — the SQLite heartbeat lease rev4 introduced to replace
`flock` has its own split-brain hole: a paused-not-dead owner can be
wrongly superseded, and herdr has no lease-epoch concept to fence a stale
owner's commands with. Replaced with a kernel-held ownership socket/pipe
per group, immune to the pause case by construction. Also specified the
SQLite driver (`node:sqlite`, raising the Node floor to ≥22.5) and swept
three places still using superseded lock/enum language. See §6.*

*Revision 6, 2026-08-20 (same day again): a fifth review found rev5's own
fix had a race — the socket's crash-recovery step ("connect fails → unlink
stale file → bind") has an unguarded window letting two simultaneous
recoverers each unlink the other's freshly-bound socket and both believe
they won. Replaced ownership with a per-group SQLite file held open under
`BEGIN EXCLUSIVE` (using the driver already chosen) — no unlink step, so no
window to race through; SQLite's own file locking serializes concurrent
acquisition attempts instead of application code checking-then-acting. The
socket survives only as the CLI↔daemon control channel. See §6.*

*Revision 7, 2026-08-20 (same day again): a sixth review approved the
exclusive-lock design and S0 itself, and closed the planning review with
three consistency fixes plus one real implementation constraint: the
architecture diagram and a config note still described ownership as the
superseded socket/lease; the Node floor was one number short —
`node:sqlite` needs 22.13 for a flag-free `require`, not 22.5, where it
merely landed behind `--experimental-sqlite`; and the lock file's name must
be derived from a hash of the config path plus group name, never the raw
user-controlled group name, to avoid both collisions across repos and
unsanitised user text reaching a filesystem path. See §6. This is the
implementation-ready version — the planning review is closed; S0 is
approved.*

## 0. The decision you asked to confirm: herdr underneath — YES

AgentFlock **runs on herdr**; it does not replace it. Herdr supplies the layer
that is expensive to build and free to use (Apache-2.0, single Rust binary):

| herdr provides (we consume) | herdr lacks (we build) |
|---|---|
| PTY ownership + persistence across detach/reboot | any web interface |
| per-agent state detection (working/blocked/idle/done) via installed hooks | an AI coordinator that judges rounds |
| workspace/tab/pane topology → our "groups" for free | the builder↔reviewer exchange protocol |
| local JSON socket API + `herdr api` snapshots/event subscriptions | benchmarks / rubric / interrupt logic |
| `herdr agent prompt/wait/read`, `pane run/wait-output` | npx-easy install story + **its own** persistence |

**Containment rule that keeps the decision reversible:** all herdr access goes
through ONE module, `src/runtime/herdr.ts`, exposing a neutral interface
(`Runtime`: listGroups, spawnAgent, prompt, waitState, readOutput, interrupt).
Nothing else in the codebase may shell out to `herdr` or touch the socket. If
herdr ever becomes a problem (license flip, project dies, protocol churn), we
write a second `Runtime` impl (raw tmux or node-pty) without touching the
coordinator or UI. Protocol version is pinned (v0.8.0 / protocol 19) and
checked at startup with a clear error, not a silent misbehave.

**Ownership boundary (added on review):** AgentFlock never touches the user's
default herdr session or its socket. It runs herdr under a session dedicated
to itself:

```
herdr --session agentflock-<project-hash>
```

Named sessions get their own socket (`herdr session list` / `attach <name>` /
`stop <name>` already exist for this). Workspace labels alone are not enough
ownership — an AgentFlock abort must never touch a pane the user split by
hand in their own session. `agentflock doctor` verifies the dedicated session
exists and is not the default before doing anything destructive.

Verified on this machine during setup (2026-08-19/20), baked in as constraints:

1. **State can lie.** Herdr reported `idle`/`interactive_ready` for a codex
   pane that was actually stuck on a trust prompt. → State is a *hint* for the
   UI; loop progress is proven by a **validated completion manifest**, never
   by state alone (see §3.2 — this replaced the original "file stopped
   growing" heuristic, which turned out to have the same class of problem).
2. **Terminal reads are incomplete/unreliable, not universally unrecoverable**
   (softened on second review — herdr can recover some alternate-screen
   history while an agent is idle, so "unrecoverable" overstated it). Still
   not something to build a protocol on: Claude/codex render on the
   alternate screen and how much scrolls back is inconsistent. → Agents
   exchange **files** as the authoritative record; terminal reads stay
   debugging/live-tail only, never load-bearing for correctness.
3. **Integrations must be installed per agent CLI** (`herdr integration
   install claude|codex|…`) or state detection is heuristic. → `agentflock
   doctor` checks and offers to fix.

## 1. What v1 is

**AgentFlock is a daemon, not a CLI-that-exits.** `npx agentflock up` starts
`agentflockd` — a background process holding a durable journal — then opens
the web UI. Closing the browser tab, or even the terminal that ran `up`, does
not stop coordination; only `agentflock stop` does. This is the single
biggest change from the original draft: herdr keeps agent *terminals* alive
across a disconnect, but nothing previously kept the *coordination loop*
(whose turn is it, what round are we on, what did the coordinator decide)
alive across a crash of the Node process itself. That gap is now closed in
PR1, not deferred — an orchestrator that silently dies while its agents keep
running is worse than no orchestrator, because it looks like progress is
happening when it isn't.

`npx agentflock up` in a repo gives you:

- a **group** of CLI agents (e.g. builder=claude, reviewer=codex) living in a
  herdr workspace inside AgentFlock's own dedicated herdr session, surviving
  disconnects AND daemon restarts;
- a **coordinator** — an advisory API call, not a subprocess — that reads
  each round's artifacts plus *objective evidence* (not just agent prose) and
  recommends: continue / interrupt / escalate. It cannot mark a stage clean
  by itself (see §3.2/§3.3 — this is the contradiction the review caught,
  now fixed);
- a **local web UI**, token-gated on localhost, showing every group's agents,
  live states, the exchange-file thread, coordinator verdicts, and controls:
  pause, three distinct interrupt strengths (steer / cancel-turn / kill),
  approve-escalation;
- a **stage runner** driven by an explicit stage manifest (not markdown
  heading-matching) until done or escalated.

v1 is single-machine, single-user, local-only. Not v1: remote/team use,
hosted anything, non-herdr runtimes, agents beyond claude/codex (the config
format allows more kinds; we only *test* two). **Multi-group concurrency is
in v1's release gate, not deferred hardening** — see §4, this changed on
review: promising "multiple coordinating groups" as the pitch while treating
concurrency as an afterthought was an inconsistency, not a phasing choice.

## 2. Architecture

```
┌─ agentflockd (background daemon; survives `up`'s caller exiting) ────────┐
│  ┌──────────────┐  ┌────────────────┐  ┌───────────────────┐            │
│  │ web UI        │  │ orchestrator    │  │ coordinator        │          │
│  │ (Fastify +    │←→│ (durable state  │←→│ (provider-agnostic │          │
│  │  SSE + token- │  │  machine per    │  │  API client;        │          │
│  │  gated, one   │  │  group; owns    │  │  advisory only —    │          │
│  │  static page) │  │  excl. sqlite   │  │  never authoritative)│         │
│  │               │  │  lock+ctrl pipe)│  │                       │        │
│  └──────────────┘  └───────┬────────┘  └───────────────────┘            │
│                    ┌───────▼────────┐   ┌─────────────────┐             │
│                    │ runtime/herdr  │   │ evidence         │             │
│                    │ (dedicated     │   │ collector        │             │
│                    │  session)      │   │ (git diff, exit  │             │
│                    └───────┬────────┘   │  codes, dirty-   │             │
│                            │            │  tree fingerprint)│             │
│         ┌──────────────────┘            └─────────────────┘             │
│         │                                                                │
│  ┌──────▼──────────────┐                                                │
│  │ run journal (SQLite) │  ← durable: run/stage/turn state, verdicts,   │
│  │ .../state/agentflock  │    artifact manifests. Ownership is a        │
│  │  (durable state)      │    SEPARATE per-group <group_key>.owner.sql, │
│  │                       │    held BEGIN EXCLUSIVE — not a journal row  │
│  │                       │    and not the socket (control-channel only)│
│  └──────────────────────┘                                                │
└────────────────────────────┬──────────────────────────────────────────┘
                    herdr socket API (session: agentflock-<hash>)
             workspaces = groups; panes = agents; own socket, own session
```

**The artifact bus is the spine, now with a real completion protocol.** Per
group, per stage, per turn: an agent writes to a temp path, atomically
renames it into place, then **the completion manifest itself is written the
same way** — temp path, atomic rename — carrying the `{run_id, stage_id,
turn_id, role}` nonce the orchestrator gave it in the prompt, a content hash,
and a schema version. (Rev2 only made the artifact atomic and left the
manifest as a plain write; a manifest torn mid-write is exactly the kind of
ambiguous state this protocol exists to rule out, so it gets the same
treatment.) The orchestrator only accepts a turn as complete when it observes
the manifest **with the exact nonce it issued** — not "the file stopped
growing," which the earlier review correctly flagged as unable to
distinguish a paused write, a stale artifact from a cancelled run, a partial
write, or a file answering the wrong prompt. Herdr's reported agent state
(idle/done) is corroborating signal shown in the UI, never proof.

**Dispatch is not atomic with the journal, and the plan says so honestly.**
Sending a prompt to herdr and committing that fact to SQLite cannot happen in
one transaction — there is always a window where the process could crash
between "prompt sent" and "success recorded." Rather than promise exact-once
*execution* (undeliverable) the journal promises exact-once *artifact
acceptance* and *no automatic duplicate dispatch after an ambiguous crash*:

1. Journal `dispatch_pending` (turn nonce, target agent) **before** sending.
2. On herdr confirming the prompt was accepted, journal `dispatched`.
3. Manifests are only ever accepted once per nonce — a resend that somehow
   produces a second manifest for an already-accepted nonce is discarded,
   not merged.
4. On restart, recovery walks pending turns: `dispatched` with a matching
   accepted manifest → resume normally. `dispatch_pending` with no matching
   manifest → **reconcile against live herdr state** (read the pane — did the
   agent actually receive and start on it?) rather than guessing.
5. If reconciliation still can't tell whether the prompt landed, the turn
   goes to `WAITING_HUMAN` with the ambiguity stated plainly. **The
   orchestrator never auto-resends a turn it isn't sure was received** —
   duplicate dispatch is worse than pausing for a human to look once.

## 3. Components

### 3.1 Runtime adapter (`src/runtime/herdr.ts`)
- Starts herdr under AgentFlock's own dedicated session
  (`herdr --session agentflock-<project-hash>`), creates a workspace per
  group, splits panes, `herdr agent start <name> --kind <kind> --pane <id>`.
- Wraps `agent prompt --wait --timeout`, `agent wait --until blocked`,
  `agent read` (debug/tail only), `pane run` for shell tasks.
- Every call parses the JSON reply; IDs only ever come from responses.
- **Spawns with argument arrays, never shell string interpolation** —
  artifact content and agent output are untrusted and must never be
  concatenated into a shell command.
- Emits typed events upward: agent-state-changed, prompt-submitted,
  prompt-stalled (herdr's `agent_prompt_stalled` surfaced, not swallowed).

### 3.2 Orchestrator (`src/orchestrator/`)
**Durable, not in-memory.** State lives in a SQLite journal at
**`~/.local/state/agentflock/<group>.db`** (`~/.local/state` on Linux,
`~/Library/Application Support/agentflock` on macOS via the platform's XDG
equivalent — one location, decided, not "XDG state OR `.git/agentflock/`" as
rev3 left it. Third review correctly flagged that leaving it open affects
worktree and ownership semantics: a group's repo may itself be a git
worktree, in which case `.git/agentflock/` doesn't even mean what it looks
like it means, and letting two different journal locations exist for the
same group would be its own class of consistency bug. Runtime state stays
out of the tracked working tree either way; see §3.6.)

**Ownership — rev4's SQLite heartbeat lease is superseded; it had a real
split-brain hole a fourth review caught.** A time-based TTL lease assumes
"can't renew the heartbeat" and "is dead" are the same event. They aren't: a
daemon that merely pauses — a long GC, a blocked disk write, a laptop
sleeping, or literally `SIGSTOP` — stops heartbeating without dying. Walk
the sequence: A holds the lease, A pauses past the TTL, B legitimately
acquires (A really has gone silent from B's point of view), A resumes and,
*because nothing ever told it its lease expired*, can still issue a herdr
command before it next checks the lease table. Herdr itself has no concept
of a lease epoch — it will simply execute whatever it's told, from either
daemon, into the same shared session. Two processes both believing they own
the group is exactly the failure mode a lease exists to prevent.

**Decided instead: a kernel-held singleton — but the Unix-socket version of
that idea (this section's own previous draft) turned out to have its own
race, caught on a fifth review, so it's not the ownership mechanism
either.** The socket approach's crash-recovery path was "connect fails →
unlink the stale file → bind" — and that sequence has an unguarded window
between the failed connect and the bind. Two simultaneous recoverers, B and
C, can both probe a stale socket left by a crashed A, both get
`ECONNREFUSED`, and both decide independently to unlink-and-bind: B unlinks
and binds first, then C's *already-decided* unlink deletes the pathname B
just bound to, and C binds a second socket at the same path. B is still
holding its original file descriptor; C now owns the newly-created one. Both
believe they're the sole owner — the exact split-brain the mechanism exists
to prevent, just relocated from a TTL race to a filesystem race.

**Decided instead: hold a SQLite exclusive lock open for the daemon's
lifetime, using the driver already selected below.** One dedicated file per
group, `<group_key>.owner.sqlite`, opened with `journal_mode=DELETE` and
`busy_timeout=0`, then `BEGIN EXCLUSIVE` — held open as a live connection
for as long as the daemon manages that group, never committed or rolled
back until shutdown. A second daemon's own `BEGIN EXCLUSIVE` against the
same file gets `SQLITE_BUSY` immediately, not a timeout to wait out.

**S0 finding (2026-08-20, spike run, `s0-spike/`): acquisition needs a
short bounded retry, not a single attempt.** `kill -9` mid-transaction
leaves a hot rollback journal on disk (confirmed empirically — a real
`-journal` file, not hypothetical). Recovering that journal on the next
open involves SQLite's own internal locking, and with `busy_timeout=0` a
*momentary collision during that recovery* — not genuine ownership
contention — can transiently fail an acquisition attempt that would have
succeeded a few milliseconds later. Measured directly: two racing
processes both immediately failing (`SQLITE_BUSY`) happened in ~7% of
crash-recovery trials (2/30) against a single bare attempt; wrapping
acquisition in up to 5 retries at 20ms apart brought that to 0/180 across
three 60-iteration runs, with **zero double-acquires observed in either
version** — this was always a liveness gap (spurious unavailability), never
a safety gap (the locking itself never let two owners coexist). The
pause-safety property is unaffected: the retry window (~100ms worst case)
is far shorter than any real pause, and a genuinely-held lock still fails
every retry and reports busy correctly, just slightly slower. §4's S0 exit
criteria and PR1's implementation both now specify `tryAcquireWithRetry`
(bounded retries, no TTL semantics), not a bare `tryAcquire`.

**`<group_key>` is derived, never the raw config group name written
verbatim into a filesystem path.** The group name in `.agentflock/
config.yaml` (§3.7, e.g. `examprep-dual-lens`) is user-controlled text — used
directly as a filename it's both a collision risk (two different repos each
naming a group `default` would silently share one lock file and one
identity) and a path-injection surface (nothing stops a name containing
`../` or a reserved filename from reaching the filesystem layer). `group_key`
is instead a content hash — `sha256(canonical_absolute_path_to_config_file +
":" + group_name)` — so the same group name in two different repos, or two
different configs, can never collide, and no user-controlled string ever
reaches a path unsanitised. The human-readable group name stays what's
shown in the web UI and CLI; the hash is purely an internal filesystem/lock
identity.

This lock design avoids both prior failure modes in one move: it's
kernel-enforced through SQLite's own file locking (so it survives a pause
exactly like the socket approach was meant to — nothing about being frozen
releases a file lock),
and unlike the socket it has **no unlink step, so no window exists for two
recoverers to race through**: SQLite's own file-locking is what serializes
concurrent `BEGIN EXCLUSIVE` attempts, not application code deciding whether
a stale file is safe to remove. Cross-platform, and needs nothing beyond
`node:sqlite`, already chosen below for the journal — no new dependency.

The Unix domain socket / named pipe from the superseded design **still
exists, but only as the CLI↔daemon control channel** (`agentflock
status/stop/attach/logs` talk to it) — that part of the third review's
suggestion stands on its own merit and doesn't depend on the socket being
the ownership proof. It is explicitly not used to decide who owns a group;
the SQLite exclusive lock is the only thing that decides that.

The main journal remains exactly what it was for — durable run/stage/turn
state, manifests, verdicts — in its own file, separate from the
per-group `.owner.sqlite` lock file (mixing lock-holding and data-writing
in one connection would mean every write contends with the exclusive lock
it's supposed to just be proving, for no benefit).

**SQLite driver, specified rather than left implicit** (the third review is
right that "Node ≥20" doesn't say which driver ships the journal, and a
native driver like `better-sqlite3` would reintroduce exactly the
prebuilt-binary distribution problem that motivated dropping the `flock`
native-addon route in the first place). Decided: **`node:sqlite`**, Node's
own built-in synchronous SQLite module — no native addon to prebuild, no
new dependency, ships in Node core. It requires bumping the stated minimum
from Node ≥20 to **Node ≥22.13**. `node:sqlite` landed in 22.5, but until
22.13 it only worked behind `--experimental-sqlite` — a normal `npx
agentflock up` invocation carries no special flags, so 22.5 was the wrong
number for what v1 actually needs; 22.13 is the real floor for a flag-free
require. (Caught on a sixth review, correcting the version this plan itself
introduced in rev5 — noted here as a real version-floor change, not hidden
in a dependency list.) It's still marked experimental upstream;
`agentflock doctor` checks the actual runtime Node version at startup and
fails with a clear message rather than a cryptic
`node:sqlite` import error if the floor isn't met.

Then, once ownership is settled: idempotently resume from the last durable
state rather than restarting the stage from scratch. This remains PR1
scope, not PR4 — persistence changes the data model, so building the engine
without it first and retrofitting later would mean rebuilding the state
machine, not extending it.

State machine per group, now with genuinely deterministic completion:

```
IDLE → BUILDER_TURN → AWAIT_BUILD_MANIFEST → REVIEWER_TURN
     → AWAIT_REVIEW_MANIFEST → EVIDENCE_COLLECT

EVIDENCE_COLLECT computes candidate_clean mechanically (see the predicate
below), THEN branches — this is the fix for rev2's remaining gap: a
`continue` recommendation used to route to BUILDER_TURN unconditionally,
so even when the predicate passed there was no explicit edge to "this
stage is done."

  candidate_clean = false → COORDINATOR_ADVISE
    ├─ continue  → BUILDER_TURN (next round; supervised mode holds here
    │              for human approve in the UI)
    ├─ interrupt → apply steer note (see below) → BUILDER_TURN
    └─ escalate  → WAITING_HUMAN (web UI banner + notification)

  candidate_clean = true → COORDINATOR_AUDIT
    ├─ no_objection → orchestrator marks the stage COMPLETE, advances
    │                 to the next stage_manifest entry or DONE
    └─ escalate      → WAITING_HUMAN (coordinator disputes the mechanical
                        result; a human decides, the coordinator still
                        cannot just override the predicate itself)

`no_objection` is a veto-decline, not a grant: it means the coordinator
looked at the same evidence and found no reason to dispute the mechanical
result — it never independently confers completion. Its output type is the
discriminated union in §3.4; only that exact schema-valid shape counts as
`no_objection` — see §3.4's fail-closed rule for everything else (timeout,
provider error, malformed JSON, no response) routing to `WAITING_HUMAN`
instead, same as an explicit `escalate`. The predicate, strengthened on
third review to close a real gap — an out-of-scope edit could previously
pass green tests and reach COORDINATOR_AUDIT with nothing but the
coordinator's judgement standing between it and being marked clean:

  candidate_clean =
    reviewer's own structured verdict == CLEAN
    AND every configured verification command exited 0
    AND no findings with status "open" and severity >= configured threshold
    AND run_id, stage_id, turn_id, AND role all match the active turn
        (not just run_id+stage_id, per rev3 — turn_id and role too)
    AND both manifests' content hashes match what was actually written
    AND every path in the turn's diff falls inside the stage manifest's
        declared `paths` allowlist (§3.7) — an edit outside the stage's own
        scope fails the predicate mechanically, it does not wait for the
        coordinator to notice
    AND the reviewer's own turn introduced no working-tree mutations (a
        reviewer that edits files instead of only reporting on them is
        itself an integrity failure, checked structurally, not left to the
        coordinator's judgement)

This is the fix for rev1's authority contradiction (point 5): the original
draft let the coordinator's verdict enum include `stage_clean` while also
calling it advisory-only — those two claims can't both be true. Now the
predicate is pure orchestrator arithmetic and scope/integrity checks that
don't depend on an LLM noticing anything, and COORDINATOR_AUDIT is a bounded
sanity check on top of that — never the thing that fails open.

Any agent `blocked` → WAITING_HUMAN with last-40-lines context. Never
auto-answer a blocked agent. Round cap (`loop.max_rounds`, default 5) →
WAITING_HUMAN, not a silent stop.
```

**Three distinct human controls, not one overloaded "interrupt" — corrected
on a third review pass after the S0 interrupt spike revealed the original
wording didn't match what each tier actually needs to be:**

- `steer` — **pure journal state, not a herdr operation at all.** The note
  is written to the durable journal and prepended to **both** agents' next
  prompts (builder and reviewer — decided 2026-08-20) the next time the
  orchestrator composes one. Non-disruptive: the current turn finishes
  normally; nothing is sent into a busy pane. This needs no herdr spike —
  it's Node-side string composition against the journal, and PR1 can build
  it directly. (The S0 interrupt spike's "steer" scenario tested a
  different, narrower thing — whether text sent into a busy pty queues
  instead of being lost — which is a real herdr property worth knowing but
  is NOT what production steer does; see the S0 findings note in §6.)
- `cancel-turn` — **graceful, and agent-specific: ask the running agent to
  wrap up via a new prompt, not a signal.** For a real CLI coding agent
  this means submitting text like "please stop here and summarize what you
  have" through the same `agent prompt` path as a normal turn, then waiting
  briefly for it to settle before escalating to human if it doesn't. This
  is NOT Ctrl-C — Ctrl-C is `kill`'s mechanism, not this tier's. Because
  it depends on a real agent's ability to receive and act on an
  interrupting prompt, it is **unverified until PR2**, against real
  claude/codex sessions — not testable meaningfully with a plain shell pane
  standing in for an agent, which is why S0 didn't (and structurally
  couldn't) validate it.
- `kill` — hard interrupt, with a real escalation contract, not "Ctrl-C
  and hope." **The plan's original wording — Ctrl-C alone — was
  demonstrably insufficient: the S0 spike confirmed a process that traps or
  ignores SIGINT is not stopped by Ctrl-C at all.** The corrected contract:
  ```
  kill:
    send Ctrl-C (herdr agent send-keys ... ctrl+c)
    wait briefly for settlement
    re-fetch the pane's CURRENT foreground process-group identity
      (never reuse the pgid captured before Ctrl-C -- the foreground
      process may have already changed, exited, or been replaced by the
      time settlement is checked)
    if something is still running in that pane:
      validate the target before touching it -- refuse to signal pgid 0,
      pgid 1, AgentFlock's own process group, or a pgid that process-info
      no longer attributes to this pane (stale/reused identity)
      SIGKILL the validated process group (not one arbitrary pid --
      a turn's own transient children, e.g. a tool subprocess, show up as
      separate entries and must die together)
  ```
  The turn's partial output is quarantined either way (kept, labelled
  invalid, excluded from future prompts) rather than treated as a real
  artifact.

Prompts to builder/reviewer are templated, always include the
`{run_id, stage_id, turn_id, role}` nonce and the manifest-write instruction,
and carry the anti-drift fences proven in the ExamPrep loop: reviewer scoped
to the stage section, no architecture relitigation, no silent re-raise of a
finding the builder already rejected with a stated reason.

### 3.2a Control cadence (added from human feedback, 2026-08-20 — IMPLEMENTED
in PR1, durable foundation only; the visual controls are PR4)

Real usage surfaced a distinct failure mode from anything §3.2/§3.4 already
covered: a human reviewing every micro-commit (constant reviewer
intervention) can improve individual edits while destroying throughput —
hours of back-and-forth, high token burn, low milestone progress. The fix
isn't a coordinator-authority change (§3.4's advisory-only boundary is
unaffected); it's a **separate, orthogonal setting** for how OFTEN a human
is asked to look, independent of how much authority the AI coordinator has:

```yaml
control:
  cadence: milestone   # milestone | round | turn — default: milestone
```

- `milestone` (**default**) — builder and reviewer coordinate freely through
  every internal round of a stage; the human sees one consolidated
  evidence/diff/review package only when the stage-manifest milestone
  finishes, and AgentFlock waits before starting the next milestone.
- `round` — pause after each complete builder→reviewer→evidence→coordinator
  cycle, before the next round starts.
- `turn` — micromanagement mode: pause before every individual builder or
  reviewer dispatch for inspect/edit/approve/steer/skip/escalate.

**Independent of cadence, always:** the human can pause, steer both agents,
cancel-turn, or kill at any time; and safety conditions — ambiguous crash
recovery, invalid artifacts, blocked agents, out-of-scope changes, failed
verification, round caps — stop immediately via the existing WAITING_HUMAN
path (§3.2), which cadence never softens or bypasses.

**Deliberately kept separate from `coordinator.mode`** (`shadow | supervised
| auto`, §3.5) — cadence answers "how often does a human look," `mode`
answers "how much does the AI coordinator's recommendation matter." A group
can be `cadence: turn` + `mode: auto` (human reviews every step, but the
coordinator's advisory verdict is trusted when nothing pauses execution) or
`cadence: milestone` + `mode: shadow` (long unattended stretches, but the
coordinator's recommendation is still just logged, not acted on) — the two
axes compose freely, never one field overloaded with both meanings.

**Durable gates, journal state (implemented — `src/journal`
cadence/pending_approval tables):**
- Cadence is per-`run_id`, restart-safe (`Journal.setCadence`/`getCadence`,
  defaults to `milestone` when never configured).
- Only ONE approval gate can be pending per run at a time — `turn` (before a
  specific builder/reviewer dispatch), `round` (before the next round), or
  `milestone` (before the next stage — this one is UNCONDITIONAL, checked
  regardless of cadence, since it's the one checkpoint every cadence level
  shares). Approving (`Orchestrator.approve`) only flips the gate's durable
  status; a caller must still call `resume()`/`resumeMilestones()` to
  actually proceed — this split is what makes a restart preserve a granted-
  but-not-yet-acted-on approval.
- A cadence change never interrupts a turn already in flight (journaled) —
  it only affects the NEXT ungated dispatch, so tightening cadence mid-turn
  can't silently terminate work, and relaxing cadence past an existing
  pending gate lets it resume exactly once, without a separate approval
  (a pending `turn` gate auto-clears if cadence has since relaxed to
  `round`/`milestone`; a pending `round` gate auto-clears only at
  `milestone`).
- Temporary escalation — "micromanage until this milestone ends" —
  `setCadence(runId, 'turn', revertAtStageId)`; once that stage completes,
  cadence auto-reverts to `milestone` before the next stage's (always-on)
  milestone gate is even checked.
- Structural, not a runtime permission check: only `Orchestrator.setCadence`
  (human-triggered — a CLI/UI action, never builder/reviewer/coordinator
  code) can change cadence, so "agents cannot increase their own autonomy"
  holds by construction.

**Not yet implemented (PR4 scope, per the human feedback):** the visual
approve/edit/steer/pause/cancel/kill controls, live cadence/milestone/round
display, "why execution paused," the aggregated milestone review packet UI
(commits/diffs/tests/findings/decisions/cost/risks in one view rather than
a replay of every micro-update — PR1 only durably records what's needed to
build that packet later, not the packet-rendering itself).

### 3.3 Evidence collector (`src/evidence/` — NEW, split out of the
coordinator on review)
Judging whether a stage is done from agent-written prose alone means
optimizing for convincing Markdown, not working code — `build.md` claiming
"tests pass" is not evidence tests passed. Before every coordinator call, the
orchestrator itself gathers, independent of what either agent reports:

- `git diff` before/after the turn, and the changed-file list.
- Repo dirty-state fingerprint (see the dirty-tree guard in §3.6).
- Configured verification commands, run by the orchestrator directly, with
  real exit codes — not re-run by an agent and self-reported.
- A structured findings sidecar from the reviewer, not just narrative
  markdown:
  ```json
  {"decision": "needs_changes",
   "findings": [{"id": "F-01", "severity": "high", "file": "src/x.ts",
                 "line": 42, "status": "open"}]}
  ```
  Finding `id`s are **orchestrator-assigned**, not reviewer-assigned — the
  reviewer proposes a finding, the orchestrator stores it keyed by
  `(file, line-range, rule)` and returns the stable id in the next prompt's
  context. This is what actually makes "still open" checkable: the review
  correctly pointed out that reviewer-generated IDs alone don't detect a
  reworded duplicate (the reviewer has no memory of its own past ids across
  turns without help). A finding the reviewer raises again that fuzzy-matches
  an existing open id by `(file, overlapping line-range)` is treated as the
  same finding restated, not a new one; anything that doesn't match closely
  enough is a genuinely new finding, and true semantic reconciliation (two
  different-looking findings that are actually the same root cause) stays a
  human/coordinator judgement call, not something the id scheme claims to
  solve on its own.

This evidence bundle — diffs, exit codes, structured findings — is what gets
handed to the coordinator, alongside the agents' own prose. The coordinator
judges evidence; it does not take the agents' word for it.

**Egress policy applies to every remote transport, no exceptions** (third
review correctly rejected exempting `codex exec` — it's subscription-billed
rather than API-metered, but it still ships repository content to an
external provider; "who pays for the call" has nothing to do with "does
data leave the machine"). Only a genuinely local model (something like an
Ollama-hosted coordinator, not in v1's scope but the policy is written to
allow it later) is exempt, because there the content never leaves the host.
For every remote transport — direct API or `codex exec` alike — before
anything is sent:

- a configured max diff size per call (large diffs summarised, not
  truncated silently — the coordinator is told what was omitted);
- a secret-pattern redaction pass over the diff AND over the evidence
  collector's own captured output — **verification command stdout/stderr is
  redacted too**, not just the diff (third review's catch: tests themselves
  can print secrets — a leaked credential in a failing test's error output
  is exactly as real a leak as one in a diff);
- an excluded-paths list (`.env`, credentials, anything matching common
  secret globs) enforced even if `verification_commands` would otherwise
  touch them;
- `agentflock doctor`/first-run makes explicit, per configured provider,
  that repository content — diffs and captured command output — will leave
  the machine.

### 3.4 Coordinator (`src/coordinator/`)
- **Advisory only, by construction — and now the output TYPE actually
  matches §3.2's state machine** (third review caught that rev3 fixed the
  state machine's two contexts but left this section still describing one
  flat `continue|interrupt|escalate` enum, contradicting the
  `no_objection|escalate` outputs COORDINATOR_AUDIT was given). The
  coordinator's contract is a discriminated union keyed on which state
  invoked it:
  ```ts
  type CoordinatorVerdict =
    | { context: "round"; decision: "continue" | "interrupt" | "escalate";
        reasons: string[]; rubric_scores: Record<string, number> }
    | { context: "clean_audit"; decision: "no_objection" | "escalate";
        reasons: string[] };
  ```
  `stage_clean` is not a legal value in either arm. Completion is a fact the
  orchestrator computes (§3.2); in `clean_audit` context the coordinator can
  dispute it (`escalate`) but the only affirmative output is a decline to
  object, never an assertion of completion.
- **Fail-closed, explicitly — silence is never approval.** Rev3's wording
  ("silence/no-objection is the only thing that lets completion through")
  read as though the *absence* of a response could pass, which is backwards.
  Only an explicit, schema-valid `{context: "clean_audit", decision:
  "no_objection", ...}` object passes `COORDINATOR_AUDIT`. A request
  timeout, a provider error, malformed/non-schema JSON, or no response at
  all are ALL treated identically: they fail closed into `WAITING_HUMAN`,
  same as an `escalate`. The one retry on invalid JSON (below) happens
  before that fallback, not instead of it. This distinction is why S0's
  coordinator spike (§4) now explicitly exercises both union arms, not just
  the "round" shape.
- **Provider-agnostic via a shared interface + thin adapters, not one
  universal client.** The review is right that "OpenAI-compatible" doesn't
  mean interchangeable — OpenRouter, OpenAI, DeepSeek, and MiniMax differ in
  model naming, auth headers, structured-output support, reasoning params,
  and rate-limit error shapes. v1 ships a `CoordinatorProvider` interface
  with real adapters + contract tests for **OpenAI and one other provider**
  (OpenRouter, since it also fronts DeepSeek/MiniMax models); the rest are
  documented as "should work, unverified" until someone runs the contract
  tests against them. `codex exec` remains an optional alternate transport
  behind the same interface — useful for spending subscription quota instead
  of API dollars, never load-bearing.
- API-based coordinator usage has its own cost surface, separate from a CLI
  agent's subscription quota. The UI must not conflate the two — codex
  `/status` describes the *builder/reviewer* CLIs' quota, not what the
  coordinator is spending via its API key. Track and show both, separately.
- Output contract: schema-validated; one retry on invalid JSON, then
  escalate — a coordinator that can't speak the protocol must not steer
  silently.
- Default rubric (user-overridable, `.agentflock/rubric.md`): convergence
  (do open findings shrink round-over-round, per the structured sidecar —
  not vibes), scope discipline (both agents inside the stage manifest's
  declared scope?), verification honesty (do the orchestrator-run exit codes
  agree with what the agent claimed?), repetition (same finding id
  reappearing after being marked resolved → circling). Two consecutive
  "circling" verdicts force escalate.
- Every verdict is logged with token usage — "luna is cheap" stays measured,
  not assumed, and model/effort is per-group config, not hardcoded.

### 3.5 Benchmark & shadow mode (NEW section — the review is right that a
rubric description alone isn't a benchmark)
"Coordinated against our own benchmark" needs an actual benchmark before auto
mode is trusted with anything real:

- A **replay suite** of human-labelled fixture rounds, built from real
  exchanges (starting with the ExamPrep `.herdr-exchange` prototype runs plus
  hand-authored cases): productive continuation, circular review, scope
  drift, false-clean (agent claims done, evidence says no), real-clean, agent
  blocked, test failure despite optimistic prose, repeated finding reworded.
- Metrics tracked per coordinator version: **false-clean rate (the metric
  that matters most)**, unnecessary extra rounds, human interventions
  required, wall-clock to completion, API+CLI cost, regressions introduced,
  coordinator/human agreement rate.
- **Promotion path, not a flag flip:** every group starts in **shadow mode**
  — the coordinator computes and logs a recommendation but the orchestrator
  ignores it (falls back to "always continue until round cap or reviewer
  CLEAN"). This replaces the original plan's implicit assumption that auto
  mode is just a config toggle available from day one.
- **Numerical gates, not "acceptable" (tightened on second review — a vague
  adjective isn't a gate):**
  - shadow → supervised: **zero false-clean decisions** on the critical
    labelled subset of the replay suite (false-clean is the one failure mode
    that ships broken work as done — it gets a hard zero, not a threshold),
    plus coordinator/human agreement ≥ a documented percentage on the full
    suite (number to be set from the first real replay run — recorded here
    once measured, not guessed in advance).
  - supervised → auto: the same zero-false-clean bar sustained across actual
    supervised runs (not just the offline replay suite), for a minimum
    number of real approved rounds to be set once supervised mode has run
    at all.
  - Any false-clean observed in supervised mode at any point **demotes the
    group back to shadow**, automatically, until re-promoted by a human.
  - **Config validation enforces this, it isn't just documentation:** a
    group config setting `coordinator.mode: auto` fails to load unless
    `agentflock.json`/the benchmark run has recorded a populated agreement
    threshold and minimum-sample-count for that coordinator version (both
    still placeholders per §6 until the first real replay run produces
    numbers). Third review's point stands on its own: **zero false-cleans
    over an undersized sample proves nothing** — a threshold with no minimum
    sample count attached is not a gate, so the validator checks both
    fields are present and the sample count meets the minimum, not just that
    the false-clean count is zero.

### 3.6 Web UI + security (`src/web/`)
- Fastify serving one static page + JSON endpoints + an SSE stream. No React,
  no build step. Binds 127.0.0.1 only — but loopback-only was correctly
  flagged as insufficient on its own for something that can kill processes
  and touch a repo:
  - a random session token, but **not carried as a URL query parameter** —
    that leaks into browser history, server/proxy access logs, and the
    Referer header of any outbound request the page makes. `agentflockd`
    prints a bootstrap URL with the token in the **fragment**
    (`#token=...`, never sent to a server by the browser); the page's own
    startup script reads the fragment once, exchanges it for a one-use
    token which the server sets as an `HttpOnly; SameSite=Strict` cookie,
    then clears the fragment from the visible URL.
  - Host/Origin header validation; CSRF protection on all mutating routes.
  - Strict sanitisation of any agent-produced Markdown/HTML rendered in the
    exchange-thread view — every artifact is untrusted content, not just the
    obviously agent-authored parts.
  - API keys and environment values are never sent to the browser, logged in
    full, or echoed back in any response.
- Shows: groups → agents (state chip explicitly labelled "reported state, not
  proof"), current stage/round, the exchange thread, coordinator
  recommendations with reasons and shadow/supervised/auto mode shown per
  group, live terminal tail (marked lossy), separate quota surfaces for
  CLI-subscription vs coordinator-API spend.
- Controls map to the three-tier interrupt model in §3.2 (steer /
  cancel-turn / kill), plus pause/resume, approve/deny escalation, skip
  stage, abort.
- **Safety rail unchanged: the UI can never answer an agent's own
  interactive prompt** (trust dialogs, logins). It shows the blocked pane's
  tail and tells you to attach via `herdr session attach agentflock-<hash>`.

**Filesystem safety, also from the review:** runtime artifacts (the journal,
manifests, exchange files) live **outside the tracked working tree**, at the
single location decided in §3.2 (`~/.local/state/agentflock/`, not
`.agentflock/` in a place `git add -A` could sweep up). Only static config
and the rubric file live under `.agentflock/` in the repo. Configured paths
are canonicalised and
constrained to the group's declared repo root — no traversal via a crafted
config or a crafted artifact filename.

**Dirty-tree guard:** a group refuses to start against a dirty working tree
unless `allow_dirty: true` is explicitly set. Without this, AgentFlock cannot
tell its own agents' changes apart from changes the human already had
in-flight — exactly the class of mistake the top-level Claude Code safety
rules warn about (never discard uncommitted work you didn't create).

### 3.7 Config (`.agentflock/config.yaml` in the target repo)
```yaml
groups:
  examprep-dual-lens:
    repo: /Users/spark110/workspaces/ExamPrep-wt/objective-weakness-loop
    allow_dirty: false
    stage_manifest: .agentflock/stages/dual-lens.yaml   # explicit, not
                                                          # markdown-heading
                                                          # matching (review)
    agents:
      builder:  {kind: claude}
      reviewer: {kind: codex}
    coordinator:
      provider: openrouter          # openrouter | openai | deepseek | minimax
      base_url: https://openrouter.ai/api/v1
      model: gpt-5.6-luna
      api_key_env: OPENROUTER_API_KEY
      mode: shadow                  # shadow | supervised | auto — see §3.5
      rubric: default
    control:
      cadence: milestone            # milestone | round | turn — see §3.2a.
                                     # Independent of coordinator.mode above:
                                     # cadence = how OFTEN a human looks,
                                     # mode = how much the coordinator's
                                     # verdict matters. Default: milestone.
    loop:
      max_rounds: 5                 # hard cap on builder<->reviewer turns/stage
      verification_commands:        # structural, not shell strings — a bare
        - command: pnpm             # string would contradict the argv-array
          args: [test]              # spawning rule in §3.1 (caught on review:
        - command: pnpm             # rev2 wrote these as shell-string arrays,
          args: [typecheck]         # which is exactly what §3.1 forbids)
```

A stage manifest (`.agentflock/stages/dual-lens.yaml`) replaces heading
matching against the plan file — the review correctly called brittle:
```yaml
stages:
  - id: A
    scope: "Stage A: criterion_mark_events append-only ledger"
    acceptance_commands:
      - command: pnpm
        args: [test, --, criterion-mark]   # structural, same reasoning as
                                            # loop.verification_commands above
    paths: ["backend/assessment/**"]
```
Stable `id`s are what the journal, manifests, and nonces key on — not a
markdown heading string that could be edited mid-run.

**The config's group key (`examprep-dual-lens` above) is what a human
types and reads.** It is never used directly as a filesystem path — §3.2's
`group_key` for the ownership lock file is a hash derived from this name
plus the config file's own canonical path, precisely so two different repos
naming a group `default` can't collide or let one config's group name reach
the filesystem unsanitised.

Multiple groups = multiple keys; each maps to its own herdr workspace inside
the shared dedicated session, and its own repo/worktree (multi-repo groups
are explicitly supported). Groups run concurrently, each with its own
`.owner.sqlite` exclusive lock and journal row (§3.2 — updated from "owner
lease" now that the ownership mechanism itself changed twice; caught as a
stale reference on the fifth review); concurrency correctness is a v1
release gate (§4), not optional hardening — see the scope note in §1.

### 3.8 Distribution
- `npx agentflock up` → doctor (herdr present? dedicated session reachable
  and distinct from default? integrations installed? agent CLIs on PATH and
  logged in? working tree clean or `allow_dirty` set?) with offered fixes →
  starts `agentflockd` if not already running → opens browser via the
  one-use fragment-bootstrap URL described in §3.6 (not a bare token in a
  query string).
- `agentflock stop|logs|attach|status` — full daemon lifecycle, not just
  "run it and hope the terminal stays open."
- **Node ≥22.13** (raised from ≥20 in §3.2 for `node:sqlite` — 22.5 is where
  the module landed, but 22.13 is where it stopped requiring
  `--experimental-sqlite`, which is what a flag-free `npx` needs), ESM, TypeScript
  compiled at publish (no install-time build). herdr itself is a *checked
  prerequisite*, not something we install silently — doctor prints the
  brew/curl command and asks; a Node version below the floor gets the same
  clear-message treatment rather than a raw import error.

### 3.9 Durable multi-group flocks (implemented after PR4)

Root config may define named `flocks`, each as a non-empty, duplicate-free
list of known groups. A flock run is an explicit parent with stable child
run ids (`<parent>::<group>`), stored in its own SQLite journal and owned by
the same pause-safe exclusive-lock primitive used by group daemons.

Child dispatch uses the normal crash protocol at the group boundary:
`accepted -> dispatch_pending -> dispatched`. After an owner crash, a new
owner checks the child's own durable journal. A matching child run proves
delivery and permits reconciliation; absence is ambiguous and routes the
parent to `unknown_outcome`, never an automatic resend. Only a manual
reconciliation action may clear that state after new durable evidence
appears.

All children dispatch concurrently while retaining their own milestone-
first cadence, approvals, safety stops, agents, repo, and herdr session.
The parent is `completed` only when every child is explicitly completed;
pending approval, waiting-human, failure/abort, and unknown outcome are
aggregated fail-closed and shown in the web UI. Nested flocks and dependency
DAGs are deliberately outside this first implementation.

## 4. Delivery stages — partitioned into PRs now (repo Rule 4)

New repo, so CodeRabbit isn't wired yet; still partition properly. **Each
stage = ONE PR to main.** Resequenced on review — persistence, the artifact
protocol, and the security boundary all moved earlier because they're
foundational to the data model, not addable after the fact.

- **S0 — spike, ownership scenarios RUN 2026-08-20 (`s0-spike/` in this
  repo, not committed — throwaway harness, kept locally for reference):**
  (a) herdr under a dedicated named session, full round-trip
  (workspace→agents→prompt→manifest) driven from Node — the load-bearing
  assumption; (b) the herdr MECHANICS underneath `kill`'s escalation
  contract (Ctrl-C delivery, foreground-process-group identification,
  validated SIGKILL fallback) against a plain pane standing in for an
  agent — **not** `steer` (pure journal state, no herdr involvement, no
  spike needed) or `cancel-turn` (agent-specific graceful-prompt behavior,
  genuinely untestable without a real agent, deferred to PR2 — an earlier
  version of this spike mislabeled a Ctrl-C test as validating cancel-turn,
  corrected on a third review pass, see §6) — and a restart/reconnection
  experiment: kill `agentflockd` at a couple of points in a fake dispatch
  lifecycle (before/after sending), confirm herdr panes survive, and
  confirm the reconciliation read (live pane state vs journal) actually
  resolves the ambiguous case instead of just checking the easy
  already-consistent one;
  (c) coordinator client calls against a real provider endpoint returning
  schema-valid advisory JSON for BOTH union arms (`context: "round"` and
  `context: "clean_audit"`), plus one deliberately-broken call (malformed
  response or induced timeout) confirming it fails closed to `WAITING_HUMAN`
  rather than defaulting to anything permissive; (d) the ownership primitive
  — this is the test that decides whether the design in §3.2 actually works,
  and it has now failed once already (the Unix-socket version had a
  concurrent-recovery race a fifth review caught before any code existed;
  see §6), so this spike gets two scenarios, not one:
  ```
  Pause safety:
    A opens <group_key>.owner.sqlite, BEGIN EXCLUSIVE
    SIGSTOP A (beyond any TTL a lease-based design would have used)
    B attempts BEGIN EXCLUSIVE on the same file → must get SQLITE_BUSY
      immediately (busy_timeout=0), not a wait that could time out
    SIGCONT A → A must still hold its lock; nothing silently took over

  Concurrent crash recovery — the specific race the socket design failed:
    A holds the exclusive lock, then kill -9 A (real crash, OS releases
      the lock as part of tearing down A's file descriptors)
    B and C both attempt BEGIN EXCLUSIVE at effectively the same instant,
      each via tryAcquireWithRetry (bounded retries, see the finding below
      — a bare single-shot attempt has a real ~7% spurious-double-failure
      rate against a hot rollback journal, measured, not hypothetical)
    assert: exactly one of {B, C} succeeds and proceeds to dispatch;
      the other gets SQLITE_BUSY and backs off — never both, regardless
      of timing, because SQLite's own locking serializes the attempt
      itself rather than relying on any check-then-act sequence in our
      code (which is precisely what failed in the socket version)
  ```
  **Both scenarios PASSED on this machine (macOS, Node 25.2.0): pause-safety
  clean; concurrent crash recovery 180/180 across three 60-iteration runs
  with `tryAcquireWithRetry`, zero double-acquires in any run of either
  version tested (bare or retried) — the only defect found was the
  liveness gap below, not a safety violation.** Windows named-pipe behavior
  is NOT yet verified — this machine is macOS only; treat the primitive as
  confirmed for macOS/Linux (Unix `BEGIN EXCLUSIVE` file locking is
  POSIX-standard behavior, not macOS-specific) and re-run before shipping
  Windows support. If either scenario doesn't hold on a given platform, the
  ownership primitive is still undecided there and PR1 does not start on it
  — this spike is the actual go/no-go gate for §3.2, not a formality;
  (e) optional:
  `codex exec` as the alternate transport (still subject to the same egress
  policy as any other remote transport).
- **PR1 — durable engine:** SQLite journal (`node:sqlite`), a per-group
  `<group_key>.owner.sqlite` held-open exclusive lock as the ownership
  primitive plus a socket/named-pipe used only as the CLI↔daemon control
  channel (§3.2 — supersedes both the heartbeat-lease a fourth review found
  unsafe under pause, and the Unix-socket-as-ownership design a fifth review
  found had its own concurrent-recovery race), nonce
  + atomic-rename artifact and manifest protocol, the deterministic state
  machine including the EVIDENCE_COLLECT→COORDINATOR_ADVISE/AUDIT split and
  the dispatch_pending/dispatched crash-recovery semantics (§2/§3.2), fake-
  runtime tests (no real herdr/agents needed to test state transitions).
  Exit: kill the process at every point in the dispatch lifecycle (before
  dispatch_pending, after it, after dispatched, after manifest-accepted)
  against a stub runtime; each resumes into a recovery path with **no
  automatic duplicate dispatch and no lost turn** — ambiguous cases land in
  WAITING_HUMAN, which the test asserts explicitly rather than asserting
  perfect exactly-once execution (undeliverable, per §2).
- **PR2 — real runtime, one group, safe by default — IMPLEMENTED
  2026-08-20 (146/146 tests passing, `tsc --noEmit` clean):** herdr runtime
  adapter (`HerdrRuntime`) wired to the dedicated session, dirty-tree guard
  (wired into `Agentflockd.start()`, checked before lock acquisition),
  canonicalised platform state paths (`src/paths/`, one decided location
  per OS, control socket deliberately kept under the OS temp dir to stay
  under macOS's `sockaddr_un` ~104-byte cap), argv-array spawning
  (structurally audited by `test/security.argvOnlySpawning.test.ts`, not
  just followed by convention), egress-policy redaction (`src/security/
  egress.ts`), and crash-resume proven against a REAL herdr session (not
  just the stub) including the reconciliation step, via
  `test/orchestrator.herdr.crash-restart.test.ts`. A minimal `agentflockd`
  (`src/daemon/`) plus the CLI↔daemon control socket (`src/control/`) were
  also built here, ahead of §3's own PR1/PR2 split, at the requester's
  explicit direction -- both are exercised together with the ownership
  lock's lifetime (acquire-for-daemon-lifetime, release-on-stop,
  remote-stop-drives-real-shutdown), not simulated separately. Exit
  criteria met: one real group survives an `agentflockd`-equivalent kill
  -9 at each dispatch-lifecycle point without corrupting state, without
  the orchestrator ever automatically re-dispatching an already-sent turn
  (exact wording matters here per §2: external execution can't be guaranteed
  exactly-once, so this asserts "no automatic duplicate dispatch," not
  "the turn definitely ran exactly once"), and without silently dropping
  one. Deliberately still out of scope, same honest boundary as S0 left
  for the coordinator's provider endpoint: dispatching to and verifying a
  REAL claude/codex agent's actual prompt/response cycle end-to-end
  (`cancel-turn` and the real-agent `prompt()` path are implemented and
  structurally correct, but never exercised against a live, responding
  agent from an automated test -- cost and safety, not a gap in the
  wiring). Web UI, full CLI (`logs`/`attach`), evidence collector, and
  multi-group concurrency remain PR3/PR4/PR5 as scoped below.
- **PR3 — evidence + benchmark — IMPLEMENTED 2026-08-20 (193/193 tests
  passing, `tsc --noEmit` clean):** `RealEvidenceCollector`
  (`src/evidence/RealEvidenceCollector.ts`) is real evidence collection
  against a real repo: per-file `git diff` (including untracked new
  files, via `git status --porcelain` + `git diff --no-index` for the
  untracked case -- plain `git diff --name-only HEAD` alone silently
  misses new files entirely), real verification-command exit codes and
  captured output, and the reviewer's structured findings sidecar (the
  reviewer's own published artifact, parsed as JSON) matched against a
  durable, orchestrator-owned finding registry (`Journal.matchOrCreateFinding`,
  schema v10) that fuzzy-matches by `(file, rule, line within ±5)` so a
  reworded repeat keeps its stable `F-NN` id across rounds. Excluded-path
  content (`.env`, `*.pem`, etc.) is stripped BEFORE it ever enters the
  evidence bundle, not just redacted later at the egress boundary.
  `reviewerMutatedTree` is measured via a new `EvidenceCollector.snapshotBeforeReviewer`
  hook `Orchestrator.driveStage` calls between the builder and reviewer
  turns, and fails CLOSED (assumes mutation) if no snapshot was ever
  taken, rather than assuming innocence on an ambiguity.
  `src/benchmark/replaySuite.ts` hand-authors one labelled fixture per
  plan-named category (productive continuation, circular review, scope
  drift, false-clean [missed AND caught, to prove the metric isn't just
  "mechanically clean and wrong"], real-clean, agent-blocked, test-failure-
  despite-optimistic-prose, repeated-finding-reworded) -- no real ExamPrep
  `.herdr-exchange` transcripts were available to seed from, stated
  honestly rather than fabricated. `src/benchmark/scoreReplaySuite.ts`
  computes false-clean rate and coordinator/human agreement rate against
  the EXACT SAME `computeCandidateClean` predicate production code uses
  (exported standalone from Orchestrator.ts for this); the plan's other
  named metrics (extra rounds, wall-clock, cost, regressions) are
  properties of a real multi-round RUN over time, not of one fixture
  scored in isolation, and are left for PR4/PR5's run-history telemetry
  rather than fabricated here. Shadow mode is a real `Orchestrator`
  runtime mode (`CoordinatorMode`, `src/orchestrator/Orchestrator.ts`):
  the coordinator is still called and its verdict still durably recorded,
  but does not drive the state machine -- the orchestrator instead
  always continues to round cap or reviewer-CLEAN, exactly per the plan's
  own fallback rule; Orchestrator's own default stays `'auto'` for
  backward compatibility with every pre-existing test, and `GroupRunner`
  is where the actual product policy ("every group starts in shadow
  mode") is enforced one layer out. `src/benchmark/autoModeGate.ts`'s
  `assertAutoModeAllowed` structurally refuses `coordinator.mode: auto`
  unless a `BenchmarkRecord` has a POPULATED (>0) minimum-sample-count AND
  agreement threshold, zero false-cleans, sufficient sample count, and
  sufficient agreement rate -- wired into `GroupRunner.start()`, checked
  before any resource (lock, session, journal) is even acquired. No
  ExamPrep dogfood attempted, per standing instruction. Exit criteria met:
  shadow mode on the replay suite reports its metrics; no group can be set
  to `auto` without a passing benchmark record, enforced structurally by
  `GroupRunner`, not just documented.
- **PR3-continuation — review-driven hardening — IMPLEMENTED 2026-08-20
  (210/210 tests passing, `tsc --noEmit` clean):** a second review round
  found the PR3 green suite was masking real production gaps, all closed:
  supervised mode now gates every coordinator verdict on an explicit human
  `approve()`/`rejectVerdict()` (schema v12 `mode_state`, `GateKind:
  'verdict'`) instead of behaving like `auto`, and a rejected false-clean
  durably demotes the run to `shadow`; the agent registry enforces "at
  most one row per role" transactionally (schema v11 partial unique
  index + `Journal.replaceAgentForRole`), fixing a real stale-row-wins bug
  in `ensureAgents`; `HerdrRuntime.reconnectAgent` throws a typed
  `PaneNotFoundError` so `ensureAgents` no longer treats every reconnect
  failure as "pane gone, spawn a duplicate"; `RealEvidenceCollector`
  validates a reviewer artifact's FULL finding schema fail-closed (a bad
  severity string used to silently defeat the severity gate), detects a
  reviewer mutating a file the builder already touched (content-hash
  snapshots, not path-membership), bounds verification commands with a
  real timeout/output cap, and no longer keys its internal snapshot map
  with a literal NUL byte (the reason that source file itself was stored
  as binary by git); the completion-contract shell command is fully
  quoted (a space in the exchange dir used to break it); a control-socket
  `stop` now tears down the owning `GroupRunner`, not just the daemon
  (`Agentflockd`'s new `onStopped` hook); and the benchmark record can no
  longer be fabricated -- `GroupRunner` only reads from a durable store
  (`src/benchmark/benchmarkStore.ts`) that only
  `src/benchmark/runRealReplay.ts`'s `runRealReplayAndPersist` ever
  writes, by actually calling the real `Coordinator` against the labelled
  replay suite (never the suite's own canned verdicts) and persisting the
  result with full provenance. No ExamPrep dogfood attempted.
- **PR4 — secured web UI + npx polish — IMPLEMENTED 2026-08-20 (241/241
  tests passing, `tsc --noEmit` clean):** a real Fastify server
  (`src/web/server.ts`), loopback-only, implementing the full §3.6
  security model: fragment-bootstrap token auth (never a query param),
  exchanged for an `HttpOnly; SameSite=Strict` session cookie plus a
  separately-issued CSRF token; every mutating route checks the CSRF
  header AND Host/Origin (the Host check proven against a real forged
  header via a raw `node:http` client, since `fetch()` itself forbids
  spoofing `Host` -- the same restriction a real DNS-rebinding attacker's
  browser is under, which is why the check is meaningful in the first
  place); agent-produced content (a turn's prompt, its published
  artifact) reaches the DOM exclusively via `textContent`, never
  `innerHTML`, so there is no markdown/HTML parsing step to sanitise at
  all. Writes reach a live group through exactly one path: `Agentflockd`
  gained a generic named-`commands` map, and `GroupRunner.start()`
  registers `'approve'`/`'reject_verdict'` against it, delegating to the
  SAME live `Orchestrator` the daemon already owns -- proven end to end
  (a real pending supervised-mode gate, read back through the web API,
  approved via a POST through the web server, unblocking the same live
  run) in `test/web.server.integration.test.ts`, not just unit-tested in
  isolation (the exact class of gap that triggered both prior
  full-milestone rejections on this program). `src/config/` is a real,
  fail-closed `.agentflock/config.yaml` + stage-manifest loader (js-yaml's
  safe schema). `src/cli/main.ts` implements
  `doctor/up/run/stop/status/attach/logs`; `bin/agentflock.js` +
  `package.json`'s `bin` field are the real `npx agentflock` entry point.
  Exit criterion proven as an actual subprocess, not by calling internal
  functions: `test/cli.main.test.ts`'s `up` test spawns the real CLI,
  reads its real stdout for a real bootstrap URL, and completes a real
  token exchange against it. Honest scope notes, not silently dropped:
  `run`'s evidence collector uses the group-level
  `loop.verification_commands` only (not yet split per-stage against each
  stage's own `acceptance_commands`); `up` does not itself auto-drive any
  group's builder↔reviewer loop (no engine behavior for that exists yet
  -- `run` is the command that does); `logs` surfaces the durable audit
  trail, not raw process stdout/stderr capture (nothing in this codebase
  writes that to a file yet); Windows named-pipe support remains
  unverified, carried forward from PR2.
- **PR5 — multi-group isolation + auto mode + ExamPrep dogfood:** concurrent
  groups proven not to cross-contaminate journals/sessions/owner locks;
  supervised→auto promotion exercised against the replay suite's numerical
  gates (§3.5). **Sequencing, tightened on second review:** `auto` mode is
  exercised first against a disposable throwaway repo, never ExamPrep —
  ExamPrep is pre-launch and explicitly "nothing is allowed to break" per
  standing project rules. The first real ExamPrep dual-lens Stage A run is
  **supervised mode**, full stop, regardless of how clean the disposable-repo
  auto runs looked; ExamPrep only sees `auto` after a separate, later
  decision once supervised has a track record on that specific repo.

Complexity: PR1 medium-large (the persistence + protocol work moved here),
PR2 medium, PR3 medium, PR4 medium, PR5 small-medium. First real dogfood
target unchanged: ExamPrep dual-lens Stage A, now gated behind PR5 rather
than PR1, because auto/supervised mode isn't trustworthy before the
benchmark exists.

## 5. Risks, honestly

1. **Herdr protocol churn** (v0.8.0, moves fast). Mitigated by the adapter
   boundary + pinned protocol check; accepted cost: occasional adapter
   maintenance.
2. **Coordinator provider fragmentation.** "OpenAI-compatible" undersells the
   real differences (structured outputs, rate-limit shapes, auth). Mitigated
   by shipping only 2 verified adapters in v1 and being honest that the rest
   are unverified until contract-tested.
3. **Coordinator quality**, now properly contained: it is structurally unable
   to declare a stage clean, edit code, or answer an agent's dialog — its
   legal outputs are `continue/interrupt/escalate` in a normal round or
   `no_objection/escalate` in a clean-audit (§3.4's discriminated union;
   this list previously dropped the clean-audit arm, missed in an earlier
   sweep and caught on the third review pass) — and every recommendation is
   visible with reasons plus a shadow-mode track record before it's trusted
   with `auto`.
4. **Persistence bugs are the new sharp edge.** A durable journal plus
   kernel-mediated group ownership (§3.2) is meaningfully more state to get
   right than the original stateless design. Mitigated by making crash-resume
   AND the pause-vs-death distinction PR1/PR2 exit criteria with real
   kill -9 AND SIGSTOP/SIGCONT tests, not "we'll add it later" line items.
5. **Two-front focus.** ExamPrep is pre-launch ("nothing is allowed to
   break"). This repo only earns time when it is saving ExamPrep time; the
   dogfood-first sequencing is deliberate, now positioned after the
   benchmark work rather than before it.
6. **Name/market.** amux etc. do dashboards-over-sessions. Differentiator is
   the evidence-grounded, benchmarked coordinator with a hard authority
   boundary — thinner tools skip exactly the parts this review hardened.

## 6. Decisions log

**2026-08-20, first pass (Hassan):**
- Free + open source. **License: MIT** (LICENSE committed).
- Coordinator: direct API, provider-agnostic — OpenRouter / OpenAI /
  DeepSeek / MiniMax.
- Steer notes go to **both** agents.
- Auto mode is a first-class loop setting with a `max_rounds` cap.

**2026-08-20, review pass — six changes adopted as load-bearing, not
cosmetic:**
1. AgentFlock itself must be persistent (daemon + journal), pulled from PR4
   into PR1.
2. Must run under a herdr session dedicated to AgentFlock, never the user's
   default session.
3. "File stopped growing" replaced with a nonce'd, atomically-renamed
   artifact + completion-manifest protocol.
4. The coordinator judges orchestrator-collected evidence (diffs, exit
   codes, structured findings), not agent-reported prose alone.
5. Fixed the coordinator authority contradiction: advisory-only by
   construction (no `stage_clean` in its output type); stage completion is a
   deterministic fact the orchestrator computes. Interrupt split into
   steer / cancel-turn / kill.
6. Added an actual benchmark (labelled replay suite, false-clean-rate as the
   headline metric) and a shadow→supervised→auto promotion path instead of
   auto being available from day one.

Plus: security hardening (token auth, CSRF/Origin checks, sanitised
rendering, argv-array spawning, path canonicalisation, dirty-tree guard,
runtime state kept outside the tracked working tree), an explicit stage
manifest replacing markdown-heading matching, and multi-group concurrency
promoted from "PR4 hardening" to a v1 release gate (PR5) since it's part of
the core promise, not an afterthought.

**2026-08-20, second review pass — two blockers fixed before S0, plus six
smaller corrections:**
1. **Blocker:** the state machine had no explicit transition to "stage
   complete" even after the coordinator lost the ability to grant it — every
   `continue` just looped back to `BUILDER_TURN`. Fixed with an explicit
   `candidate_clean` branch: EVIDENCE_COLLECT routes to COORDINATOR_ADVISE
   (normal round) or COORDINATOR_AUDIT (mechanical predicate already passed;
   coordinator can only `no_objection` — a veto-decline, never a grant — or
   escalate a dispute).
2. **Blocker:** "no duplicated or skipped turns" promised atomicity a
   non-transactional dispatch+journal-write can't deliver. Replaced with
   honest semantics: `dispatch_pending`→`dispatched` journal states,
   exactly-once **artifact acceptance** by nonce, live-pane reconciliation on
   an ambiguous crash, and — critically — **never auto-resend** when
   delivery can't be confirmed; go to `WAITING_HUMAN` instead.
3. Completion manifests are now atomically written (temp+rename) themselves,
   not just the artifacts they describe.
4. "PID lock" → an actual OS advisory lock (`flock`), since a PID file alone
   is vulnerable to stale files and PID reuse.
5. `verification_commands` / `acceptance_commands` changed from shell-string
   arrays to structural `{command, args}` — the string form silently
   contradicted the argv-array-spawning rule already in §3.1.
6. Reviewer finding IDs are now orchestrator-assigned, keyed on
   `(file, line-range, rule)`, with fuzzy re-matching for reworded repeats —
   reviewer-generated IDs alone can't detect a duplicate reworded across
   turns.
7. The session token moves out of the URL query string (history/log/Referer
   leakage) into a fragment-bootstrap → HttpOnly cookie exchange.
8. Added an explicit egress policy for evidence sent to API-hosted
   coordinators: max diff size, secret redaction, excluded paths, and an
   explicit first-run disclosure that repo content leaves the machine.
9. "Terminal reads are unrecoverable" softened to "incomplete/unreliable" —
   herdr can recover some alternate-screen history while an agent is idle;
   the absolute claim overstated it, though the file-exchange protocol was
   already correctly built to not depend on terminal reads either way.
10. Benchmark promotion gates are now numbers, not "acceptable": zero
    false-clean decisions on the critical replay-suite subset to promote out
    of shadow, the same bar sustained in real supervised runs to reach auto,
    and an automatic demotion back to shadow on any false-clean observed
    later.
11. PR5's `auto` mode is now proven on a disposable throwaway repo first;
    ExamPrep's first real run is supervised, unconditionally, regardless of
    how the disposable-repo auto runs looked.

**2026-08-20, third review pass — one blocker before S0, plus four
corrections:**
1. **Blocker:** rev3 fixed the *state machine's* coordinator contract
   (`no_objection|escalate` in `COORDINATOR_AUDIT`) but never updated §3.4,
   which still described the coordinator's output as a single flat
   `continue|interrupt|escalate` enum — the two sections disagreed about
   what the coordinator is allowed to say. Fixed with an explicit
   discriminated union (`{context: "round", decision: ...}` vs
   `{context: "clean_audit", decision: ...}`) so the contract can't drift
   apart again by construction. Folded in at the same time: rev3's
   "silence/no-objection is the only thing that lets completion through"
   was ambiguous enough to misread as silence-equals-approval — now
   explicit that only a schema-valid `no_objection` object passes, and
   timeout/provider-error/malformed-JSON/no-response all fail closed to
   `WAITING_HUMAN` identically.
2. Egress policy no longer exempts `codex exec` — subscription-billed
   doesn't mean data doesn't leave the machine. Applies to every remote
   transport; only a genuinely local model would be exempt (not in v1
   scope). Also now redacts captured verification stdout/stderr, not just
   diffs — a failing test can print a secret as easily as a diff can.
3. `flock` had no real Node implementation path (no portable core API, and
   a native addon fights the `npx` distribution story). Replaced with a
   SQLite-backed owner lease (UUID + heartbeat + TTL + compare-and-swap
   takeover) using the journal that already exists — no new dependency, no
   platform-specific binary. Diagram/risk-section "PID lock" wording swept
   to match.
4. `candidate_clean` now also checks `turn_id`+`role` (not just
   `run_id`+`stage_id`), manifest content-hash agreement, that every changed
   path falls inside the stage's declared allowlist, and that the reviewer's
   own turn introduced no working-tree mutations — closing the gap where an
   out-of-scope edit could pass green tests and reach the audit step with
   nothing but the coordinator's judgement standing in the way.
5. Journal location fixed to one place (`~/.local/state/agentflock/` /
   platform equivalent) instead of "XDG state OR `.git/agentflock/`" — the
   latter breaks down for a group whose repo is itself a git worktree.
   Auto-mode config validation now structurally requires a populated
   agreement threshold AND minimum sample count before `mode: auto` will
   load at all — zero false-cleans over an undersized sample isn't a gate.

**2026-08-20, fourth review pass — S0 is a go; PR1 was NOT, pending one
stronger spike, now added:**
1. **The SQLite heartbeat lease (rev4's fix) had its own split-brain hole.**
   A TTL lease conflates "can't renew the heartbeat" with "is dead" — a
   daemon that merely *pauses* (GC, disk stall, sleep, `SIGSTOP`) stops
   heartbeating without dying, so a second daemon can legitimately acquire
   the lease while the first is still alive and will resume unaware it lost
   ownership, sending herdr commands into a session it no longer owns —
   which herdr has no way to reject, since it has no concept of a lease
   epoch. Fixed by replacing the lease with a **kernel-held singleton**: a
   bound Unix domain socket (macOS/Linux) / named pipe (Windows) per group.
   Ownership is tied to the OS releasing the bind on process death, not to a
   clock, so a paused-but-alive owner can never be displaced — the failure
   mode is structurally impossible rather than merely made unlikely. Also
   doubles as the CLI↔daemon control channel, replacing a second thing v1
   would otherwise have had to build separately. This is now S0's actual
   go/no-go gate for §3.2 (added SIGSTOP/SIGCONT test, §4) — PR1 does not
   start on the ownership primitive until that spike passes.
2. Specified the SQLite driver explicitly: **`node:sqlite`** (Node's own
   built-in), not a native addon — the minimum Node version moves from ≥20
   to **≥22.5** as a result, called out plainly rather than buried in a
   dependency choice, since a native driver would have quietly reintroduced
   the same prebuilt-binary distribution problem that motivated dropping
   `flock` in rev4.
3. Swept three places that still said "PID lock"/"advisory lock" after the
   rev4 lease decision (which itself is now superseded by the socket) and
   one place in the risk section where the coordinator's legal-outputs list
   had silently dropped the clean-audit arm since rev4 introduced the
   discriminated union — both cross-section drift bugs of the same shape
   flagged after rev3 and rev4, not new ideas.

**2026-08-20, fifth review pass — the socket-based fix from rev5 had its own
race; ownership mechanism changed a third time:**
1. **The blocker:** rev5's crash-recovery step for the ownership socket —
   probe with a connect, unlink the stale file on failure, then bind — has
   an unguarded window between "decided to unlink" and "bound." Two
   simultaneous recoverers B and C can both observe the same stale socket
   left by a crashed A, both get `ECONNREFUSED`, and both proceed: B unlinks
   and binds first, then C's *already-decided* unlink removes the pathname
   out from under B's live socket, and C binds a second one at the same
   path. B still holds its original file descriptor; C now owns the
   newly-created one — both believe they're the sole owner, which is
   exactly the split-brain the mechanism was built to prevent, just moved
   from a TTL race (rev4) to a filesystem race (rev5).
2. Fixed by dropping the socket as the ownership proof entirely: a
   dedicated `<group>.owner.sqlite` per group, opened with
   `journal_mode=DELETE` and `busy_timeout=0`, held open under `BEGIN
   EXCLUSIVE` for the daemon's lifetime. A second daemon's own `BEGIN
   EXCLUSIVE` against the same file gets `SQLITE_BUSY` immediately — no
   check-then-act sequence in application code at all, so there's no window
   for two recoverers to race through; SQLite's file locking does the
   serializing. Survives pauses exactly as intended (a frozen process still
   holds its file lock) and needs nothing beyond `node:sqlite`, already
   chosen for the main journal. The Unix socket/named pipe is kept, but
   demoted to CLI↔daemon control-channel duty only — never ownership proof.
3. S0's ownership spike (§4) gained a second scenario beyond pause-safety:
   a genuine two-simultaneous-recoverers race after a real crash, asserting
   exactly one of two racing processes acquires the lock and the other gets
   `SQLITE_BUSY` — the specific case the socket design would have failed.
4. Swept the multi-group config prose (§3.7) and the diagram/PR1/PR5
   references that still said "owner lease" or "ownership socket" after the
   mechanism changed out from under them twice in two revisions.

**2026-08-20, sixth review pass — the exclusive-lock design itself approved;
three consistency fixes plus one real constraint, then the planning review
closed:**
1. The architecture diagram's journal caption still described ownership as
   "a bound socket/pipe per group" after rev6 moved it to the exclusive-lock
   file — fixed to describe the actual `<group_key>.owner.sqlite` mechanism
   and state plainly that the socket is control-channel-only.
2. **Node floor corrected: ≥22.13, not ≥22.5.** `node:sqlite` landed in
   22.5 but required `--experimental-sqlite` until 22.13; a plain `npx
   agentflock up` carries no special flags, so 22.5 was never the real
   number for what v1 needs unflagged. This plan introduced the wrong
   number in rev5 and is correcting its own mistake here, not the review's.
3. **New constraint, not just a wording fix:** `<group_key>` in the lock
   filename must be a hash of the canonical config file path plus the
   config's group name — never the raw group name written straight into a
   path. A raw name is both a collision risk (two repos each naming a group
   `default` would silently share one lock and one identity) and an
   unsanitised-input-to-filesystem-path surface. §3.2 and §3.7 both updated;
   the human-readable name stays what the UI and CLI show.

With these, the review explicitly closed: **S0 is approved as scoped, and
PR1 remains correctly gated on the real two-scenario ownership spike (§4)
before it starts.**

**2026-08-20, S0 EXECUTION — items run, and a third review pass on the
results caught a real terminology mismatch between the spike and the plan
itself (§3.2's interrupt-tier definitions, corrected above):**

- Item (ownership): PASS, 180/180 iterations after harness hardening
  (retry scoped to genuine SQLITE_BUSY/LOCKED, losers only counted on the
  correct error code, real exit awaited instead of fixed sleeps). One real
  design finding: a hard crash leaves a hot rollback journal, and
  acquisition needs a short bounded retry (not a TTL) to absorb SQLite's
  own recovery-locking window — a liveness fix, never a safety one.
- Item (herdr round-trip + nonce/manifest): PASS, 4/4 runs. Found and fixed
  a real false-positive in the spike itself — using `pane wait-output` to
  detect turn completion matches the pty's ECHO of typed input, not real
  output, which is exactly the failure mode §2 already warns terminal
  reads are prone to. Fixed by polling the manifest file, vindicating that
  design choice empirically rather than finding a new flaw in it.
- Item (interrupt primitives): PASS, 5/5 runs — **but a review of the
  results found the spike itself mislabeled what it was testing against
  the plan's own three-tier vocabulary**, corrected in §3.2 above:
  1. The "steer" scenario validated a herdr PTY-input-queuing property
     (text sent to a busy pane doesn't get lost). Real production `steer`
     is pure journal state prepended to a future prompt — it never touches
     a busy pane at all, and needs no herdr spike. The scenario's finding
     (queued input survives) is real and worth knowing, but it isn't a
     validation of the `steer` control as designed.
  2. The "cancel-turn" scenario tested Ctrl-C against a script that trapped
     SIGINT and exited cleanly. But the plan defines `cancel-turn` as
     asking the agent to wrap up via a **prompt**, not a signal — Ctrl-C is
     `kill`'s mechanism. `cancel-turn` is agent-specific and genuinely
     can't be validated without a real coding agent; it stays deferred to
     PR2, not S0.
  3. What the spike actually validated well is `kill`'s mechanics — and it
     surfaced that the plan's own definition of `kill` ("Ctrl-C via
     send-keys") was incomplete: a process that traps/ignores SIGINT is
     genuinely not stopped by Ctrl-C alone. §3.2 now specifies the full
     escalation contract (Ctrl-C → wait → re-fetch the CURRENT foreground
     process group, never the pre-Ctrl-C one → validate the target isn't
     pgid 0/1/AgentFlock's-own/stale → SIGKILL the group), and the spike
     (`s0-spike/herdr-interrupt.mjs`) is being brought in line with that
     exact contract, including the validation step and a positive case
     where Ctrl-C alone already settled things and escalation must be a
     no-op.
- Item (coordinator client): PARTIAL, unchanged from before — client logic
  verified against a local mock server (no provider API key available in
  this environment); a real-endpoint run is still required before this
  item, or the production coordinator adapter, can be considered closed.
  Validation in the spike is deliberately being hardened (strict
  required-field and type checks) but remains hand-rolled property
  checking, not the full JSON-Schema/structured-output validation PR2's
  real adapter must use — noted explicitly so the mock's PASS is never
  mistaken for that stronger guarantee.

**Recommendation adopted: PR1 (durable engine/journal/state machine) starts
now against fake runtime and coordinator boundaries — none of the above
blocks that work. What IS blocked until closed: (a) accepting the
production coordinator adapter, which requires strict schema validation
and a real-provider run; (b) enabling provider-backed coordination in
`auto` or `supervised` mode at all, same reason.**

Still open (non-blocking): final name + npm scope — `agentflock` free as of
today; squat early if it sticks. The specific agreement-percentage and
minimum-round-count numbers in the benchmark gates (§3.5) are also open —
placeholders until the first real replay-suite run produces data to set
them from, deliberately not guessed in advance.

**2026-08-20, control cadence added (human feedback, from a real session
where constant reviewer intervention was found to be destroying
throughput): `control.cadence` (milestone|round|turn, default milestone)
added as §3.2a — a setting for how OFTEN a human intervenes, deliberately
kept separate from `coordinator.mode` (how much AUTHORITY the coordinator
has, §3.4/§3.5). The two axes compose freely; neither field was overloaded
with the other's meaning. Durable foundation (journal cadence +
pending_approval tables, gate-checking in the orchestrator, a multi-stage
`runMilestones`/`resumeMilestones` driver with an always-on milestone
boundary gate) implemented directly in PR1 rather than deferred, because
cadence and approval gates are durable state-machine semantics — exactly
PR1's territory — not a UI concern. The visual controls (approve/edit/
steer/pause/cancel/kill, live cadence/round display, the aggregated
milestone review packet) remain PR4 scope; PR1 only guarantees the state
they'll need is already correct and restart-safe. Every acceptance
criterion from the feedback (missing config defaults to milestone,
milestone A doesn't dispatch B before approval, a mid-turn cadence
tightening only gates the NEXT dispatch, a mid-gate cadence relaxation
resumes exactly once without duplicate prompts, a restart preserves
cadence and any pending approval, two groups run independent cadences
concurrently, safety failures still stop under any cadence, and a
temporary "micromanage until this milestone ends" auto-reverts) has a
direct test in `test/orchestrator.cadence.test.ts`.

**2026-08-20, approval-integrity review (four P1 crash/control bugs found
and fixed, one P2 audit-trail gap, one P2 test-quality gap):** the cadence
work above shipped with a fundamental design flaw underneath it —
approval was represented as a MUTABLE row (`pending_approval.status`)
that got deleted as part of deciding to proceed, before the action it
authorized was itself durable. A crash in that window lost the only
evidence the approval had ever happened, so a restart would re-ask the
human for the SAME approval already granted — directly contradicting "a
restart preserves cadence and any pending approval." A second, related
flaw: `approve()` blindly approved "whatever is currently pending," with
no check that it was still the same gate the human had actually reviewed
— a stale call could authorize a different gate entirely. A third:
temporary cadence reversion was a one-shot side effect the milestone
driver ran immediately after a stage completed; a crash in that exact
window meant the revert never ran, and because the driver's loop never
revisits an already-complete stage on restart, the temporary escalation
would persist forever instead of reverting. A fourth: turn gates only
stored `{turnId, role}`, with no way for a human/UI to see or edit the
actual prompt about to be dispatched — undeliverable against the
feedback's own "inspect/edit the prompt, approve" requirement for `turn`
cadence.

Fixed with a genuine architecture change, not a patch: approvals are now
an APPEND-ONLY table (`Journal.approvals`, schema v4), keyed by the gate's
own immutable signature. "Was signature X approved" is re-derived from
this table's presence every time a gate is checked, so correctness never
depends on deleting a mutable row at the right synchronized moment — there
is nothing to lose in a crash, because nothing is ever deleted. This also
directly delivers permanent approval audit history (`getApprovalHistory`)
as a side effect of the fix, not a separate feature. `approve()` now
requires the caller to pass back the exact signature it observed and
throws if it no longer matches what's currently pending. Cadence reversion
(`reconcileCadenceReversion`) is now a pure, idempotent function of
durable state (`revertAtStageId` + `isStageComplete`), called at the top
of every `driveMilestones` entry rather than depended on as a one-time
side effect, so it self-heals regardless of when a crash lands. Turn gates
now carry the real composed prompt in their detail and support an edited
override (`editAndApprove`), applied at the actual dispatch. All four
boundaries got real SIGKILL tests (`test/fixtures/approval-crash-child.ts`
+ `test/orchestrator.approval-sigkill-crash.test.ts`): approval→dispatch,
approval→next round, approval→next milestone, stage completion→temporary
cadence reversion. A separately-flagged test-quality gap (the "two groups
run concurrently" test was actually sequential — it awaited one run to
completion before starting the other, proving isolation of config but not
survival of real interleaving) was also fixed, using `Promise.all` with a
deliberate mid-flight yield to force genuine interleaving on a shared
Journal/Orchestrator. 84/84 tests pass.

**2026-08-20, approval-integrity milestone review (two more P1s, two P2s,
one consistency fix):** the append-only `approvals` table fixed the
delete-before-durable bug, but the migration that introduced it (v4)
never carried forward an already-approved, not-yet-consumed row from the
OLD `pending_approval.status='approved'` design -- a real deployment
upgrading straight from that state would lose the in-flight approval at
the SCHEMA MIGRATION itself, not merely at a later crash. Fixed by
backfilling those rows into `approvals` in the same v4 migration,
transactionally. Separately, an approval that didn't edit the prompt only
proved "the human approved SOME prompt for this signature," not that the
prompt actually dispatched later was the same one they saw -- fixed with
`reviewed_prompt_hash` (schema v5): a non-edited approval is only honored
at dispatch if the freshly recomposed default prompt still hashes
identically; a genuine change re-gates with the new content rather than
silently reusing a stale approval for different text. Tied to this: an
edited prompt can now be validated to still contain the nonce/protocol
envelope (`promptEnvelopeIntact`) before being accepted, so editing can't
accidentally strip what the dispatch protocol depends on. `recordApproval`
gained real retry semantics -- identical retry succeeds silently,
conflicting retry throws, instead of `ON CONFLICT DO NOTHING` silently
discarding a caller's different intent. A consistency gap was closed too:
temporary cadence reversion was only reconciled inside
`runMilestones`/`resumeMilestones`; a caller using `runStage`/`resume`
directly could complete the exact stage a temporary escalation should
have reverted at and never see it revert. Since reconciliation is pure
and idempotent, it's now enforced at every public driver boundary (inside
`driveStage` the instant a stage completes, and at the top of `resume()`)
rather than only the milestone driver. Finally, a genuine `audit_events`
log (schema v5) was added -- broader than the approvals table alone --
recording cadence changes, automatic transitions (reversion, gate
relaxation), and every approval grant, each with an actor (`human` vs.
`system`) and a reason. 90/90 tests pass.

**2026-08-20, "versioned approval transaction" batch (design correction +
two more P1s, schema v6):** the design correction the review asked for
was structural, not a stronger check: `promptEnvelopeIntact` (v5) could
only ever detect specific tampering shapes someone thought to test for,
never rule out the whole class of "moved/duplicated/replaced envelope."
Fixed by splitting editing from protocol generation entirely -- a human
now edits only a TASK BODY (a plain opaque string); the nonce/protocol
envelope is generated exclusively by AgentFlock (`composeEnvelope`) and
spliced onto the task body at a fixed template position
(`assemblePrompt`) every time, so there is no code path left for edited
text to touch the envelope at all. Schema v6 renamed `approvals.
edited_prompt`/`reviewed_prompt_hash` to `edited_task_body`/
`reviewed_task_body_hash` and added `approved_prompt_hash` -- the hash of
the FULL prompt (envelope + whichever task body was authorized) at
approval time, so "what was reviewed" and "what was approved to be
dispatched" are two distinct, permanent facts.

Two more P1s: (1) the v4 migration's own backfill had never been proven
against a database genuinely stamped v4 (only against a v3-with-approved-
row scenario) -- added that test, which passed once v6's rename (not a
drop-and-recreate) was used specifically so existing values carry
forward. (2) A second, sharper bug: making the approvals table strictly
append-only (v4's original fix) meant a LEGITIMATE re-review of changed
content -- the exact re-gate flow the content-binding fix produces --
collided with itself: approving the new (correctly re-gated) content hit
the same "already approved with different parameters" conflict guard as
a genuinely confused duplicate call, since both look identical from the
signature alone. Fixed by distinguishing the two cases explicitly:
identical parameters = no-op retry; SAME reviewed-content hash but a
DIFFERENT outcome = genuinely ambiguous, rejected; DIFFERENT
reviewed-content hash = a legitimate supersession, upserted into
`approvals` (the CURRENT decision per signature) while the superseded
grant remains permanently in `audit_events` regardless -- full history
lives in the audit log, not in `approvals` needing to keep every version.

Also delivered: `recordApprovalDecision` and its audit event are ATOMIC
(`Journal.runInTransaction`, exported the same way `applyMigrations` was
for direct rollback testing) -- an injected failure between the two
writes rolls back both; `setCadenceWithAudit`/`revertCadenceWithAudit`/
`relaxGateWithAudit` give the same atomicity to cadence changes,
automatic reversion, and gate relaxation. The prior SIGKILL, concurrency,
and standalone-reversion test coverage was left untouched, as directed --
none of their underlying paths changed. 93/93 tests pass.

**2026-08-20, schema v7 + unconditional staleness check (two more P1s
found against a re-review of `5493c51`):** (1) v6's migration test used an
arbitrary string as a stand-in for a legacy `edited_prompt` value, which
never exercised the REAL failure mode -- an actual pre-v6 database's
`edited_prompt` held a FULL assembled prompt, envelope included (that's
what "editing" meant before the task-body split). Reinterpreting that
value as a v6+ task body and splicing a fresh envelope onto it
(`assemblePrompt`) produces a prompt with the envelope appearing TWICE --
exactly the failure mode the task-body split was built to make
structurally impossible, reintroduced at the migration boundary instead
of the edit boundary. There is no safe way to auto-repair this data (an
intentional legacy edit can't be told apart from arbitrary text), so
schema v7 detects the unambiguous signal (edited_task_body set,
reviewed_task_body_hash null -- a combination only a pre-v6 row can have,
since every v6+ write always sets both together) and INVALIDATES those
rows: deleted outright, forcing a fresh, correctly-composed gate on the
very next check, with the invalidation itself permanently recorded in
audit_events (new event type `approval_invalidated`). An un-edited legacy
approval is unaffected -- "approve without editing" always meant the same
thing regardless of prompt-assembly shape, so those rows still carry
forward safely. (2) The content-binding staleness check
(`Orchestrator.checkTurnGate`) only re-gated an approval when it had NOT
been edited, on the theory that an edit "overrides" the base and so a
changed base doesn't matter. That's backwards: an edit is written
relative to the base the human was looking at, so if that base has since
changed to something else entirely (a new steer note superseding the one
the edit was reacting to), the edit no longer reflects the current
situation any more than a stale un-edited approval would -- it was simply
never checked. Fixed by applying the mismatch check unconditionally,
regardless of whether the approval was edited. Both fixes have direct
regression tests, including successful re-approval and exactly-once
dispatch through the full re-gate cycle. 96/96 tests pass.

**2026-08-20, schema v8 (the already-stamped-v4 loss case, closed as a
PR2 prerequisite):** v4's own backfill only runs while a database is
upgrading FROM BELOW v4 -- `applyMigrations` skips any migration whose
version is not strictly greater than the database's current version. A
database that was already stamped v4 (ran real v4-era code for a while
before later upgrading further) never has v4's `up()` re-executed, so an
approval granted under that code (`pending_approval.status = 'approved'`)
whose `approvals` row was never written is invisible to every migration
from v5 through v7 -- none of them look at `pending_approval` at all.
Fixed by re-running the identical backfill unconditionally as v8, safe
via `ON CONFLICT DO NOTHING` whether or not v4's own backfill already
handled a given row. Reproduced and tested at the exact broken state
(version already = 4, an approved pending row, zero rows in `approvals`
before migration) plus an idempotence test proving v8 is a true no-op
when v4's own backfill already ran. 98/98 tests pass. PR1's approval/
cadence durable foundation is now closed; PR2 (real herdr runtime) is
next.
