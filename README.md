# AgentFlock

AgentFlock coordinates groups of CLI coding agents as one durable team: a
builder implements, a reviewer challenges the result, and a low-cost coordinator
detects convergence, circling, drift, and situations that need a human. `herdr`
owns the persistent terminal sessions; AgentFlock adds the milestone engine,
evidence checks, crash recovery, and a local web control plane.

Milestone review is the default. When a task needs closer supervision, you can
temporarily switch to round-by-round or turn-by-turn approval without restarting
the run.

> **Project status:** public beta (`0.1.0-beta.0`). The durable
> engine, real herdr runtime, evidence/coordinator layer, CLI, local web UI, and
> multi-group flocks are implemented and tested. Public-repository setup, npm
> account hardening, cross-platform verification, and supervised dogfooding remain
> release gates. See
> [`plans/2026-08-20-agentflock-open-source-release.md`](plans/2026-08-20-agentflock-open-source-release.md).

## Install as a Herdr plugin

The Herdr marketplace plugin installs from the public GitHub repository:

```bash
herdr plugin install neospark-os/agentflock
herdr plugin action list --plugin neospark.agentflock
```

From an active Herdr workspace, invoke **AgentFlock: Check this workspace** to
validate its `.agentflock/config.yaml`, or **AgentFlock: Open control plane** to
start the durable supervisors and local web UI in a dedicated Herdr tab. The
plugin prints the token-gated URL but never opens a desktop browser automatically.

For local plugin development:

```bash
npm ci
npm run build
herdr plugin link .
herdr plugin action list --plugin neospark.agentflock
herdr plugin unlink neospark.agentflock
```

## Install and run from source

Prerequisites:

- Node.js 22.13 or newer;
- `herdr` installed and on `PATH`;
- the `claude` and/or `codex` CLI required by your chosen roles;
- an API key for an OpenAI-compatible coordinator provider.

Clone AgentFlock, build it, then copy the minimal configuration into the repository
you want the agents to work on:

```bash
npm install
npm run build

mkdir -p /path/to/your-repo/.agentflock
cp examples/minimal/.agentflock/* /path/to/your-repo/.agentflock/
cd /path/to/your-repo

export OPENROUTER_API_KEY=...   # or the api_key_env named in your config

/path/to/agentflock/bin/agentflock.js doctor
/path/to/agentflock/bin/agentflock.js up
```

`up` prints a fresh local URL containing a single-use token. Copy the complete URL
into the in-app browser or any browser you choose. Keep the `up` terminal running.
AgentFlock never opens the desktop browser unless you explicitly pass
`--open true`.

From a second terminal, start a configured group:

```bash
cd /path/to/your-repo
/path/to/agentflock/bin/agentflock.js run default --run-id first-run
```

The web page shows the builder/reviewer turns, evidence, pending approvals,
cadence controls, steering, and durable history.

During the public beta, install explicitly from the `beta` tag:

```bash
npx agentflock@beta doctor
npx agentflock@beta up
npx agentflock@beta run default --run-id first-run
```

## Command examples

```bash
# Start/reconnect the local control plane; prints the token-gated URL.
agentflock up

# Explicitly opt in to opening the desktop browser.
agentflock up --open true

# Run one builder/reviewer group.
agentflock run default --run-id release-42

# Run several configured groups under one durable parent run.
agentflock flock all --run-id release-42
agentflock flock-status all release-42

# Inspect, recover, or stop.
agentflock status default
agentflock logs default release-42
agentflock attach default
agentflock stop default
```

`agentflock up` starts or reconnects the persistent supervisors and serves the web
UI. It does not begin a group run by itself. `run` starts the actual milestone
workflow. Closing `up` stops the local web server, so its old random-port URL will
correctly return `ERR_CONNECTION_REFUSED`; run `up` again and use the new URL.

## Minimal configuration

The complete copyable example lives at
[`examples/minimal/.agentflock/config.yaml`](examples/minimal/.agentflock/config.yaml).
The important defaults are:

```yaml
groups:
  default:
    repo: ..
    allow_dirty: false
    stage_manifest: stages.yaml
    agents:
      builder: {kind: claude}
      reviewer: {kind: codex}
    coordinator:
      provider: openrouter
      base_url: https://openrouter.ai/api/v1
      model: gpt-5.6-luna
      api_key_env: OPENROUTER_API_KEY
      mode: supervised
      rubric: default
    control:
      cadence: milestone
    loop:
      max_rounds: 5
      verification_commands:
        - command: npm
          args: [test]
```

Verification and acceptance commands are structured argv arrays, never shell
strings. Edit the example for your repository before starting a real run.

## Review cadence

- **Milestone** (default): agents work toward one bounded milestone, then present a
  consolidated result for approval.
- **Round:** pause between builder↔reviewer cycles.
- **Turn:** inspect or edit each agent task body before dispatch.

The web UI can apply a temporary turn-level override that reverts automatically at
the end of the current milestone. Safety escalations stop immediately at every
cadence.

## Open source

AgentFlock is licensed under the [MIT License](LICENSE). Contributions are welcome;
read [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md) first. The
`beta` tag intentionally remains separate from stable `latest` until the platform
and supervised-dogfood gates in the
[open-source release plan](plans/2026-08-20-agentflock-open-source-release.md) pass.

## Development commands

```bash
npm run typecheck
npm test
npm run verify:package
npm run release:check
```

## Implementation notes

The sections below retain detailed implementation and review history for current
contributors. They are not required for first use.

```bash
npx . doctor                    # public beta: npx agentflock@beta doctor
npx . up                        # starts the web UI and prints a token-gated URL
npx . up --open true            # explicitly opt in to opening a desktop browser
npx . run <group>               # drives that group's stage manifest for real
npx . flock <flock>             # launches one parent run across configured groups
npx . flock-status <flock>      # aggregate + per-child durable state
npx . status <group>
npx . stop <group>
npx . attach <group>            # interactive herdr session attach
npx . logs <group> <runId>
```

## What's here (PR1)

A durable orchestration engine, tested against fakes (no real herdr/agents/
LLM involved yet -- that's PR2/PR3) but with real filesystem/process/SQLite
mechanics underneath the fakes, not simulated in-memory stand-ins:

- `src/journal/` -- SQLite (`node:sqlite`) durable journal: turns, verdicts,
  waiting-human state, stage completion, durable steer notes, and a typed
  operational stream (`stage_started`, turn dispatch/acceptance,
  `verification_finished`, coordinator verdict, and `stage_completed`).
  Each stage/turn/verdict/completion event commits atomically with the fact
  it describes, so the UI never displays an event whose underlying state
  rolled back. Real migration
  machinery (`src/journal/schema.ts`): versioned, ordered, transactional
  (a migration that throws partway through is rolled back, not left
  half-applied), refuses to open a database from a NEWER schema version
  than the running build understands, upgrades an existing older-schema
  database in place.
- `src/ownership/` -- per-group exclusive-lock ownership primitive
  (`<group_key>.owner.sqlite` under `BEGIN EXCLUSIVE`) and the config-path +
  group-name hash (`realpathSync`-canonicalized, so a symlinked config or
  worktree resolves to the SAME group identity, not a fragmented one).
- `src/orchestrator/` -- the deterministic state machine: dispatch (runtime
  errors fail closed to a rejected outcome rather than propagating as an
  uncaught crash), the nonce/manifest acceptance protocol (independent
  content-hash verification, never trusting a self-reported hash;
  `schema_version` validated, an unrecognized version rejected rather than
  optimistically parsed), the mechanical `candidate_clean` predicate
  (including boundary-aware, traversal-safe, `/**`-and-`/*`-glob-aware
  path-scope checking -- `isPathInScope`), and the coordinator hand-off
  (`COORDINATOR_ADVISE` / `COORDINATOR_AUDIT`). Crash recovery is two
  layers: `recover()` reconciles the journal against live runtime state
  (a per-turn runtime error escalates just that turn, not the whole
  recovery pass); `resume()` calls that and then keeps driving the SAME
  state machine `runStage()` uses, ALWAYS re-entering the highest
  journaled round rather than assuming a recorded verdict means its
  consequence was already applied -- a verdict and its consequence
  (`markStageComplete`, `setSteerNote`) are two different facts, and a
  crash between them used to make resume() skip straight past a stage
  that was already mechanically done. A durable steer note
  (`journal.steer_notes`) survives a crash between an `interrupt` verdict
  and either agent's next dispatched prompt (even a crash before the note
  itself was ever written -- it's re-derived from the verdict's own
  durably-recorded reasons), and is delivered to both agents exactly once.
- `src/artifact/` -- the real filesystem half of the artifact protocol:
  temp-write-then-rename (`publishAtomic`/`publishTurn`), same discipline
  the S0 spike proved against real herdr panes. Filenames are derived from
  all four nonce fields (run/stage/turn/role, each sanitized), not just
  turn+role -- two different runs or stages sharing one runtime directory
  can never collide on the same artifact path.
- `src/runtime/` -- the neutral `Runtime` interface plus `FakeRuntime`, a
  deterministic double for testing the engine without herdr. Not purely
  in-memory: artifacts/manifests are real files on disk via `src/artifact/`,
  and a small `receipts.json` sidecar persists prompt-received state --
  which is what makes real cross-process SIGKILL crash tests possible (a
  `FakeRuntime` constructed in a killed child process and one constructed
  afterward in the parent, pointed at the same directory, see the same
  state).
- `src/coordinator/` -- the discriminated-union verdict contract, its schema
  validator (fail-closed on anything malformed), an `HttpCoordinator` client
  for OpenAI-compatible providers, and `FakeCoordinator` for tests.
- `src/evidence/` -- the `StageEvidence` shape and `FakeEvidenceCollector`;
  real evidence collection (git diff, verification commands, structured
  findings) is PR3 scope.

**Control cadence** (`control.cadence: milestone | round | turn`, default
`milestone`, plan §3.2a) -- how OFTEN a human intervenes, kept strictly
separate from `coordinator.mode` (how much authority the coordinator has).
Durable, journal-backed (`Journal`'s `cadence`/`pending_approval` tables):
- `milestone` (default) -- agents coordinate freely through every round of
  a stage; one consolidated approval gate before the NEXT stage starts.
- `round` -- pause after each builder→reviewer→evidence→coordinator cycle.
- `turn` -- pause before every individual builder/reviewer dispatch.
- A cadence change never interrupts an already-dispatched turn, only the
  next ungated one; relaxing cadence past a pending gate resumes it exactly
  once without a separate approval; `Orchestrator.setCadence(runId,
  'turn', revertAtStageId)` supports "micromanage until this milestone
  ends," auto-reverting to `milestone` once that stage completes.
  `Orchestrator.runMilestones`/`resumeMilestones` drive a multi-stage
  `StageSpec[]` manifest end to end. Safety escalations (WAITING_HUMAN)
  are unaffected by cadence at any level. The visual approve/edit/steer
  controls and the aggregated milestone review packet are PR4 scope; PR1
  only guarantees the underlying state is correct and restart-safe.
- **Approval integrity**, hardened across five review rounds:
  - An approval is a durable record (`Journal.approvals`/
    `recordApprovalDecision`/`getApproval`, schema v4-v8), never a mutable
    flag deleted as part of deciding to proceed -- correctness never
    depends on a delete and the action it authorizes landing in the same
    instant, so a crash between "approved" and "acted on" can't lose the
    approval or force re-asking. Upgrading an older database (v3 with an
    unconsumed approved row, a real v4/v5 database, or a database that was
    ALREADY stamped v4 -- v4's own backfill only runs when upgrading FROM
    BELOW v4, so an approval granted while a database was already running
    v4-era code needed a separate migration, v8, to recover) carries a
    safe (un-edited) approval forward -- an in-flight approval survives
    the schema upgrade itself, not just later crashes.
  - **Editing operates on a TASK BODY, never a full prompt** (design
    correction): the nonce/protocol envelope is generated exclusively by
    AgentFlock (`composeEnvelope`) and spliced onto the task body at a
    FIXED template position (`assemblePrompt`) every time a prompt is
    assembled -- default or edited. There is no code path by which edited
    text can move, duplicate, or replace the envelope, because the
    envelope is never part of what's editable in the first place -- a
    structural guarantee, not a substring check on the result. A REAL
    pre-v6 database's `edited_prompt` held a full legacy prompt (envelope
    included, under the old design) -- schema v7 detects any edited row
    that predates hash-tracking and INVALIDATES it (deletes it, recording
    why in `audit_events`) rather than risk reinterpreting it as a task
    body, which would splice a second envelope onto an already-complete
    legacy prompt. Invalidation forces a fresh, correctly-composed gate on
    the very next check.
  - The approval is BOUND to the exact task body reviewed: `Journal`
    stores both `reviewed_task_body_hash` (the BASE content shown at
    review time) and `approved_prompt_hash` (the full prompt, envelope
    included, that was actually authorized) as two distinct, permanent
    facts. The staleness check applies to EVERY approval, edited or not --
    an edit is written relative to the base the human was looking at, so a
    base that's changed since (e.g. a new steer note superseding the one
    the edit was reacting to) invalidates an edited approval exactly like
    an un-edited one; the fresh gate can then be approved again and
    dispatches exactly once, never zero or twice.
  - `Orchestrator.approve(runId, signature, editedTaskBody?)` requires the
    CURRENT pending gate's exact signature and throws on a stale one, so a
    race can't authorize a different gate than the one actually reviewed.
  - `Journal.recordApprovalDecision` and its audit event are ATOMIC (one
    SQL transaction, `runInTransaction`) -- an injected failure between
    them rolls back both, never leaving a decision with no audit trail or
    vice versa. Retry semantics: an IDENTICAL retry (same task body edit,
    same both hashes) produces exactly one approval and one audit event,
    not a duplicate of either; a genuinely CONFLICTING retry (same
    reviewed content, different outcome) throws; a DIFFERENT
    reviewed-content hash legitimately supersedes the prior decision
    (a re-review after content changed), with the superseded grant
    preserved permanently in the audit log regardless.
  - Temporary cadence reversion (`reconcileCadenceReversion`) is a pure,
    idempotent function of durable state, enforced at EVERY public driver
    boundary -- inside `driveStage` the instant a stage completes, and at
    the top of `resume()` -- not just inside `runMilestones`/
    `resumeMilestones`, so a caller using `runStage`/`resume` directly
    still gets the reversion. The reversion write and its audit event are
    atomic too (`Journal.revertCadenceWithAudit`), as is a cadence change
    (`setCadenceWithAudit`) and a gate relaxing past a cadence change
    (`relaxGateWithAudit`).
  - `getApprovalHistory(runId)` shows the current decision per signature.
    The broader `audit_events` log (`getAuditEvents(runId)`) is the true
    permanent ledger -- cadence changes (actor `'human'`), automatic
    transitions like reversion and gate relaxation (actor `'system'`, with
    a `reason`), and every approval grant ever made, including ones later
    superseded -- who did what, when, and why.

## What's here (PR2)

The real runtime, one group, safe by default -- everything PR1's fakes stood
in for is now proven against the actual herdr binary, plus the safety
primitives plan §3.6 requires before any real group can start unattended.

- `src/group/GroupRunner.ts` -- the ONE production composition root: owns
  `Agentflockd` (ownership lock + control socket lifetime), the dedicated
  herdr session, the journal, `HerdrRuntime`, and the `Orchestrator`, in
  that dependency order. `ensureAgents()` checks the durable agent
  registry (`Journal.agents`, schema v9) first and reconnects an existing
  identity (same pane, same agentId) rather than spawning a duplicate.
  Proven end to end against real herdr: full wiring through a stage driven
  to completion, a second instance reconnecting after a crash, the
  dirty-tree guard refusing a start through the full root (not just
  `Agentflockd` in isolation), and the `coordinator.mode: auto` gate
  refusing to start without a passing benchmark record.
- `src/runtime/HerdrRuntime.ts` -- the production `Runtime` implementation.
  The herdr session is DERIVED from the group's own identity hash
  (`src/session/dedicatedSession.ts`'s `deriveSessionName`, run through
  `assertNotDefaultSession`) -- there is no field left for a caller to
  point production code at the default or a personal session. `repoRoot`
  is mandatory and canonicalized; every agent pane's `cwd` is `repoRoot`
  (not the artifact exchange directory), so a real agent can actually see
  the repository it's working in. `spawnAgent` prefers a REAL interactive
  agent CLI (`herdr agent start`) when one is installed and authenticated;
  a real-agent start failure THROWS unless `forceStandInForTesting` was
  explicitly passed -- a stand-in is unreachable by accident in what looks
  like a production call. The nonce/manifest exchange goes through a real
  herdr pane running `src/artifact/publish-cli.ts` -- the SAME production
  `publishTurn` code PR1's `FakeRuntime` uses. A durable, nonce-keyed
  dispatch RECEIPT (written by the pane itself for the plain-pane path,
  fully decoupled from the orchestrating process) gives `checkNonceStatus`
  a real signal for "was the prompt received" independent of "has the
  manifest landed yet" -- closing the exact crash window between herdr
  confirming acceptance and the journal's own `dispatched` write landing.
  Every real-agent prompt carries a fixed completion-contract trailer
  (write your output to a file, then run `publish-cli.js --file <path>`)
  so a real agent has an actual, deterministic way to complete the
  artifact/manifest protocol, not just an implicit expectation. The full
  `kill` escalation contract (Ctrl-C, re-fetch the CURRENT foreground
  pgid, abort on a moved target, validated SIGKILL) is ported from the S0
  spike and verified against real herdr; `steer` never touches the
  runtime (pure journal state); `cancel-turn` is implemented for a real
  agent pane but, like the real-agent dispatch path itself, deliberately
  unverified end-to-end here -- sending an unattended live LLM a real
  prompt from an automated test is out of scope for cost and safety
  reasons, the same class of boundary S0 left open for the coordinator's
  provider endpoint. `reconnectAgent` lets a restarted daemon reattach to
  the SAME pane/agent identity -- herdr itself preserves pane TOPOLOGY
  across its own server restart but not the live process inside a pane,
  confirmed empirically (`test/orchestrator.herdr.server-restart.test.ts`
  actually stops and restarts the dedicated herdr server, not just the
  orchestrating process).
- `src/paths/platformPaths.ts` -- the one decided location for durable
  runtime state (`~/.local/state/agentflock` on Linux honoring
  `$XDG_STATE_HOME`, `~/Library/Application Support/agentflock` on macOS),
  keyed per-group by `group_key`. The CLI↔daemon control socket lives
  under the OS temp dir instead, on purpose: `sockaddr_un`'s ~104-byte path
  cap on macOS means the state-root path (with a 64-char `group_key`)
  fails `listen()` with EINVAL, an easy miss since the error isn't
  `ENAMETOOLONG`.
- `src/control/socket.ts` + `src/daemon/agentflockd.ts` -- the minimal
  daemon: `Agentflockd.start()` runs the dirty-tree guard (if a `repoRoot`
  is configured) BEFORE even attempting the ownership lock, so a refused
  start never contends against a legitimate holder; then acquires the
  per-group exclusive lock (`src/ownership/lock.ts`, PR1) for its own
  lifetime and serves `status`/`stop` over a real Unix domain socket.
  `stop()` closes the control channel before releasing the lock, so no
  window exists where a command could be accepted against a group this
  process no longer owns. A remote `stop` command drives a genuine,
  ordered shutdown -- proven by re-acquiring the lock afterward, not just
  by the socket going quiet.
- `src/security/dirtyTreeGuard.ts` -- `assertCleanOrAllowed(repoRoot,
  allowDirty)`, the single enforcement point every group-start path calls
  through (plan §3.6: AgentFlock cannot tell its own agents' changes apart
  from a human's in-flight work).
- `src/security/egress.ts`, wired into `src/coordinator/HttpCoordinator.ts`'s
  `call()` -- the ONE outbound path every remote coordinator request
  actually goes through, not just an independently-tested module: secret-
  pattern redaction and the max-diff-size cap run on the full prompt right
  before it reaches `fetch`, proven against a real local HTTP server
  (`test/coordinator.httpEgress.test.ts` inspects what the server actually
  received, not a mocked call). `RealEvidenceCollector` (PR3, below) goes
  further upstream: excluded-path content never enters the evidence bundle
  in the first place, before a coordinator prompt is even built.
- **Argv-only spawning, structurally enforced, not just followed by
  convention**: every `child_process` import across `src/` is audited by
  `test/security.argvOnlySpawning.test.ts` -- no file may import the
  shell-interpolating `exec`/`execSync`, only `execFile`/`spawn`. The one
  documented exception (`pane run`'s own command-string argument, herdr's
  own protocol design) still single-quote-escapes only AgentFlock's own
  controlled path segments, never untrusted agent/task-body content.
- **The real herdr crash/restart reconciliation matrix**
  (`test/orchestrator.herdr.crash-restart.test.ts`, via
  `test/fixtures/herdr-crash-child.ts`): a genuine child process, driving a
  REAL `HerdrRuntime` (not `FakeRuntime`) against the shared dedicated
  session, is SIGKILLed mid-dispatch. `dispatch_pending` with no runtime
  record at all escalates to `WAITING_HUMAN`, never guessing; `dispatched`
  with the manifest still genuinely in flight (an artificial delay proves
  the manifest had NOT landed at kill time) resumes waiting -- no
  duplicate dispatch -- then drives the stage to real completion once the
  REAL pane's delayed manifest lands on its own schedule, exactly as plan
  §1 promises ("herdr keeps agent terminals alive across a disconnect"),
  proven against the real binary rather than asserted.
- **The real herdr SERVER restart matrix**
  (`test/orchestrator.herdr.server-restart.test.ts`): actually stops and
  restarts the dedicated herdr session's server process (not just the
  orchestrating process), against a dedicated, disposable session so it
  never disrupts the other herdr test files. Confirms empirically that
  pane TOPOLOGY survives a server restart but the live process inside a
  pane does not; that in-flight work genuinely lost this way makes the
  group safely escalate to `WAITING_HUMAN` rather than hang or falsely
  complete; and that a reconnected agent in the SAME pane
  (`HerdrRuntime.reconnectAgent`) completes fresh work after the restart.

## What's here (PR3)

Real evidence collection and the benchmark/shadow-mode machinery plan §3.5
requires before `auto` mode can ever be trusted.

- `src/evidence/RealEvidenceCollector.ts` -- git diff per changed file
  (tracked AND untracked -- `git diff --name-only HEAD` alone silently
  misses new files, so changed-file detection goes through
  `git status --porcelain` instead, with `git diff --no-index` standing in
  for untracked files since plain `git diff` never shows them), real
  verification-command exit codes and captured output, and the reviewer's
  structured findings -- read from the reviewer's own published artifact
  (parsed as JSON), never a second sidecar file the protocol would have to
  separately remember. Excluded-path content (`.env`, `*.pem`, etc.) is
  stripped from the evidence bundle itself, before any coordinator prompt
  is even built -- one layer earlier than `HttpCoordinator`'s own egress
  redaction. `reviewerMutatedTree` is measured via a new
  `EvidenceCollector.snapshotBeforeReviewer` hook
  (`Orchestrator.driveStage` calls it between the builder and reviewer
  turns) and fails CLOSED -- assumes mutation -- if no snapshot exists,
  rather than assuming innocence on an ambiguity.
- `src/journal/Journal.ts`'s `matchOrCreateFinding` (schema v10) -- the
  durable, orchestrator-owned finding registry plan §3.3 describes: a
  reviewer proposes `(file, line, rule, severity, status)`; the
  orchestrator fuzzy-matches against prior rounds (same file+rule, line
  within ±5) to decide whether it's the same finding reworded or genuinely
  new, and only ever the orchestrator mints the stable `F-NN` id.
- `src/orchestrator/Orchestrator.ts`'s `CoordinatorMode` (`'shadow' |
  'supervised' | 'auto'`) -- shadow mode still calls the coordinator and
  durably records its verdict (a benchmark harness needs that), but the
  verdict does not drive the state machine: the orchestrator instead
  always continues to round cap or reviewer-CLEAN, exactly the plan's own
  fallback rule. `Orchestrator`'s own default stays `'auto'` (backward
  compatible with every pre-existing test); `GroupRunner` is where the
  actual product policy ("every group starts in shadow mode," plan §3.5)
  is enforced, one layer out. **Supervised mode gates every verdict on an
  explicit human `approve()`/`rejectVerdict()` before it is applied** (see
  the review-driven hardening section below) -- it is not a tracking-only
  variant of `auto`.
- `src/benchmark/replaySuite.ts` -- one hand-authored, labelled fixture per
  plan-named category (productive continuation, circular review, scope
  drift, false-clean -- both a genuine miss AND a correctly-caught case,
  to prove the metric isn't just "mechanically clean and wrong" --
  real-clean, agent-blocked, test-failure-despite-optimistic-prose,
  repeated-finding-reworded). No real ExamPrep `.herdr-exchange`
  transcripts were available to seed from in this environment; stated
  honestly rather than fabricated.
- `src/benchmark/scoreReplaySuite.ts` -- false-clean rate and
  coordinator/human agreement rate, computed against the EXACT SAME
  `computeCandidateClean` predicate production code uses (exported
  standalone from `Orchestrator.ts` so the harness doesn't need to
  construct a full `Orchestrator`). The plan's other named metrics (extra
  rounds, wall-clock, cost, regressions) are properties of a real
  multi-round run over time, not of one fixture scored in isolation --
  left for PR4/PR5's run-history telemetry rather than fabricated here.
- `src/benchmark/autoModeGate.ts`'s `assertAutoModeAllowed` -- structural
  refusal of `coordinator.mode: auto` (plan §3.5): throws unless a
  `BenchmarkRecord` has a POPULATED (> 0, not just present) minimum-
  sample-count AND agreement threshold, zero false-cleans, a sample count
  meeting the minimum, and an agreement rate meeting the threshold. Wired
  into `GroupRunner.start()`, checked BEFORE any resource (lock, session,
  journal) is even acquired -- a real integration test
  (`test/group.GroupRunner.test.ts`) proves the refusal happens through
  the actual composition root, not just the standalone gate function.

No ExamPrep dogfood attempted in this PR, per standing instruction (PR5
scope, gated behind the benchmark actually existing).

## PR3-continuation: review-driven hardening

A second review round found PR3's green suite was masking several
load-bearing production gaps. Closed, each with a dedicated regression
test:

- **Real supervised approval, not auto-with-tracking.**
  `Orchestrator.checkVerdictGate` (schema v12's `mode_state` table +
  `GateKind: 'verdict'`) blocks applying ANY coordinator verdict in
  supervised mode until a human `approve()`s it -- unapproved, the run
  reports `pending_approval`; approved, the same verdict then applies
  exactly as `auto` would. `rejectVerdict` is the dispute path: a human
  rejecting a clean_audit `no_objection` (the mechanical predicate AND the
  coordinator both already accepted the stage as clean) is treated as a
  genuine, live false-clean -- it durably demotes the RUN to `shadow`
  (`Journal.setModeOverride`, consulted every round via
  `Orchestrator.getEffectiveMode`, survives a restart) and escalates to
  `WAITING_HUMAN` rather than completing.
- **The agent registry enforces "at most one row per role,"
  transactionally.** Schema v11 adds a partial unique index on
  `agents.role`; `Journal.replaceAgentForRole` deletes any stale
  different-`agent_id` holder and inserts the replacement in one
  transaction. `GroupRunner.ensureAgents` reads via the new
  `getAgentForRole` (not a `created_at`-ordered linear scan, which kept
  returning the OLDEST -- stale -- row forever once a role was ever
  reassigned).
- **Typed pane-absent handling, not a blanket catch.**
  `HerdrRuntime.reconnectAgent` throws a specific `PaneNotFoundError` for
  the one case that actually means "gone, safe to spawn a replacement";
  `ensureAgents` only catches that type -- any other reconnect failure
  (a transient herdr error, `agent start` failing on a pane that's still
  there) now propagates and fails closed instead of risking a duplicate
  agent.
- **Reviewer artifact validation is fail-closed on the FULL schema.**
  `RealEvidenceCollector`'s `isValidFinding` checks every field's actual
  domain (severity is a real `Severity` enum value, file/rule are
  non-empty strings, line is a positive integer, status/message are
  well-typed) -- one malformed finding now fails the WHOLE artifact closed
  (treated as unparseable) rather than letting e.g. an invalid severity
  string silently defeat `computeCandidateClean`'s severity gate
  (`SEVERITY_ORDER['bogus']` is `undefined`, and `undefined >= n` is
  always `false`).
- **Reviewer same-file mutations are now detected.** The
  `snapshotBeforeReviewer` snapshot moved from a `Set<string>` of touched
  paths to a `Map<string, string>` of path→content-hash -- a reviewer
  editing a file the BUILDER already touched (already a member of the old
  path set, and therefore invisible to a membership-only check) is now
  caught via a changed content hash, not just a brand-new path.
- **A literal NUL byte in `RealEvidenceCollector`'s snapshot-key
  separator** (the reason `git`/`file` reported that source file as binary,
  not text) is now a plain `:` -- `git status --porcelain` gave no signal
  of this; only inspecting the file's actual bytes did.
- **Verification commands are bounded.** `execFile`'s own `timeout` and
  `maxBuffer` are wired through (configurable,
  `verificationTimeoutMs`/`verificationMaxOutputBytes`, generous
  defaults); a command that hangs or floods output is terminated and
  reported as a distinct `exitCode: 124`, never left to block evidence
  collection (and by extension the daemon) indefinitely.
- **The completion-contract shell command is fully quoted.**
  `HerdrRuntime`'s trailer used every one of its OWN paths raw --
  `shQuote` (already used elsewhere in this file) now wraps
  `PUBLISH_CLI_PATH`/`exchangeDir`/`outputPath`, so a space in e.g. a
  default macOS home directory can't split the command's arguments.
- **A control-socket `stop` now tears down the owning `GroupRunner`, not
  just the daemon.** `Agentflockd` gained an `onStopped` hook, invoked as
  the LAST step of `stop()` regardless of whether it was reached via a
  direct call or an external CLI's control-socket command; `GroupRunner`
  wires it to the same teardown `stop()` itself uses, so an
  externally-triggered stop can no longer leave a `GroupRunner`'s
  journal/runtime/orchestrator dangling above a daemon that no longer owns
  anything.
- **The benchmark record cannot be fabricated.** `GroupRunner` no longer
  accepts a `BenchmarkRecord` object from a caller at all --
  `src/benchmark/benchmarkStore.ts` is a durable, atomically-written JSON
  store that only ONE function in the codebase ever writes to:
  `src/benchmark/runRealReplay.ts`'s `runRealReplayAndPersist`, which
  calls the REAL `Coordinator` (`round()`/`cleanAudit()`) against every
  labelled replay-suite fixture -- never reading the suite's own
  hand-authored canned verdicts, which exist only to prove
  `scoreReplaySuite`'s arithmetic in CI without a live provider -- and
  persists the scored result with full provenance
  (`providerModel`/`coordinatorPromptHash`/`rubricHash`/`suiteVersion`/
  `suiteHash`/`generatedAt`, all newly required by
  `assertAutoModeAllowed`). `GroupRunner` only ever reads that store back
  by `coordinatorVersion`.

## What's here (PR4)

A real web UI and CLI on top of everything above -- `npx agentflock up`
cold on a machine reaches a token-gated browser view of a live group (the
plan's own PR4 exit criterion), proven as an actual subprocess in
`test/cli.main.test.ts`, not just by calling internal functions.

- **`src/config/`** -- a real, fail-closed `.agentflock/config.yaml` +
  stage-manifest YAML loader (`loadConfig.ts`/`loadStageManifest.ts`,
  plan §3.7's own schema), js-yaml's safe `load` (no arbitrary-code-exec
  schema). Every field is validated against its actual domain at load
  time (an invalid `coordinator.mode`, a missing structural
  `{command,args}` verification-command shape, a `repo` that doesn't
  exist on disk, all rejected outright) -- the same discipline
  `RealEvidenceCollector`'s reviewer-artifact validation already
  established. `repo` and `stage_manifest` resolve to absolute,
  `realpathSync`-canonicalized paths relative to the CONFIG FILE's own
  directory, never the process cwd.
- **`src/web/server.ts`** -- a real Fastify server, loopback-only,
  implementing plan §3.6's security model in full:
  - **Fragment-bootstrap token auth** (`src/web/session.ts`): a random
    32-byte token, printed as `http://127.0.0.1:<port>/#token=...` --
    NEVER a query parameter (the fragment is never sent to the server by
    the browser at all). The page's own script reads it once, POSTs it
    in a JSON body to `/api/session/exchange`, and the server mints a
    single-use-consumed session (an `HttpOnly; SameSite=Strict` cookie)
    plus a separate CSRF token returned in the response body -- then
    clears the fragment from the visible URL/history.
  - **CSRF** (`src/web/session.ts`'s `validateCsrf`): every mutating
    route requires a matching `X-Agentflock-Csrf` header, timing-safe
    compared against the value bound to that session -- defense in depth
    on top of `SameSite=Strict` (which already blocks the cookie from
    ever being sent cross-site).
  - **Host/Origin validation** (`src/web/security.ts`): every mutating
    route also checks `Host` matches the server's own bound
    `127.0.0.1:<port>` and `Origin` matches `http://<that host>` exactly
    -- proven against a REAL DNS-rebinding-style forged `Host` header via
    a raw `node:http` client in `test/web.server.test.ts` (`fetch()`
    itself forbids overriding `Host`, which is precisely why this defense
    matters: a real DNS-rebinding attacker's browser sends whatever
    `Host` its own URL implies, unspoofed).
- **Strict rendering of agent-produced content**
    (`src/web/page.ts`): every turn's prompt and published-artifact
    output reaches the DOM EXCLUSIVELY via `textContent`, never
    `innerHTML` or a markup-interpolated template -- not a
    markdown-then-sanitize pass (an allowlist/denylist that can always
    miss a case), but structurally never parsed as HTML at all, so there
    is no code path for it to execute script regardless of content.
  - **Live durable projection**: the page refreshes its journal-backed group
    and run state every 1.5 seconds, pauses refresh while a human is editing
    a control, and naturally reconnects after browser/daemon sleep. It does
    not scrape terminal output or depend on an in-memory event cache.
- **`src/web/groupState.ts`** -- READ-ONLY access to a group's real state:
  a SEPARATE `Journal` connection to the same on-disk file a running
  `GroupRunner`'s daemon is writing to (the same multi-connection pattern
  already proven safe elsewhere in this suite), plus reading a turn's
  actual published artifact off disk once its manifest is accepted. The
  web server never constructs a `GroupRunner` or `Orchestrator` itself.
- **Writes reach the live group through exactly one path**: `Agentflockd`
  gained a generic `commands` map (`src/daemon/agentflockd.ts`) --
  `GroupRunner.start()` registers `'approve'`/`'reject_verdict'`,
  delegating straight to the SAME `Orchestrator` instance the daemon
  already owns in-process. Proven end to end in
  `test/web.server.integration.test.ts`: a real supervised-mode gate,
  read back through the web API's JSON, approved via a POST through the
  web server (a genuinely separate connection from `GroupRunner`'s own),
  reaching the exact same live run.
- **`src/cli/main.ts`** -- `agentflock doctor|up|run|stop|status|attach|logs`:
  - `doctor` -- Node version, herdr-on-PATH, per-group dirty-tree state,
    agent-CLI-on-PATH, and coordinator-API-key-env checks, each stating
    what to actually do about a failure (never auto-fixing a group's own
    config choices). Dirty tree / missing herdr / wrong Node version are
    HARD failures; a missing API key or agent CLI are SOFT warnings (a
    group is still viewable read-only without them).
  - `up` -- runs doctor, starts the web server, prints and opens the
    bootstrap URL. Stated honestly: this does NOT itself start driving any
    group's builder↔reviewer loop (nothing in this codebase auto-drives a
    run on a timer or on `up` -- that would be new engine behavior beyond
    what PR1-PR3 designed). A group with no daemon running is still shown,
    correctly, as not running.
  - `run <group>` -- genuinely drives one group's configured stage
    manifest for real: a real `HttpCoordinator` (using the group's
    `api_key_env`), a real `RealEvidenceCollector` (using
    `loop.verification_commands` -- not yet split per-stage against each
    stage's own `acceptance_commands`, an honest scope note, not silently
    dropped), a real `GroupRunner`, calling
    `Orchestrator.resumeMilestones` for real.
  - `stop`/`status` -- forward to the daemon's control socket; report
    "not running" clearly rather than crashing when no daemon is up.
  - `attach` -- executes (not just prints) `herdr session attach
    agentflock-<hash>` interactively, plan §3.6's own safety-rail
    instruction for "the UI can never answer an agent's own interactive
    prompt."
  - `logs` -- prints a run's durable AUDIT TRAIL (cadence changes,
    approvals, demotions). Honest scope note: there is no raw
    stdout/stderr process-log file anywhere in this codebase yet
    (`Agentflockd` runs with `logger: false`) -- this is real, durable
    decision history, not process output capture.
- **`bin/agentflock.js`** + `package.json`'s `bin` field -- the actual
  `npx agentflock` entry point, a one-line shim into the compiled CLI
  (plan §3.8: "no install-time build," TypeScript compiled at publish).

## Multi-group flocks

A flock is a durable parent run over two or more ordinary groups. Each
child group retains its own builder/reviewer agents, milestone-first
cadence, approvals, safety stops, journal, and dedicated herdr session;
the flock layer only dispatches them concurrently and aggregates their
explicit outcomes.

```yaml
flocks:
  release:
    groups: [backend, frontend, docs]
```

`agentflock up --no-open true` starts the single-owner flock coordinators
alongside group supervisors. `agentflock flock release --run-id release-42`
creates child runs `release-42::backend`, `release-42::frontend`, and
`release-42::docs`. Completion requires every child to be explicitly
`completed`; pending approval and waiting-human states propagate upward,
and an ambiguous crash across child dispatch becomes `unknown_outcome`
without automatic resend. The web UI shows parent/child progress and a
manual durable-state reconciliation action.

Not yet done, stated honestly: Windows named-pipe verification, arbitrary
nested flocks, cross-flock dependency DAGs, and the first paid-provider
ExamPrep dogfood run.

## Build & test

```bash
npm install
npm run typecheck
npm test
```

`npm test` builds then runs the full suite via `node --test` with serialized
test files because several integration files deliberately share and even
restart one real local herdr server (parallel files are not isolated and can
kill or starve each other's panes),
covering:

- State-machine transitions (clean/continue/interrupt/escalate/round-cap/
  coordinator-fail-closed).
- **Real SIGKILL crash tests** (`test/orchestrator.sigkill-crash.test.ts`):
  a genuine child process (`test/fixtures/crash-child.ts`) is spawned,
  performs exactly one dispatch-lifecycle step against a shared journal DB
  and file-backed runtime directory, confirms the step landed, and is then
  actually SIGKILLed -- no clean shutdown, no flush. The parent then
  proves `resume()` drives the stage to real completion, not merely
  reconciled rows, and that prompt-call counts never increase for a turn
  that was already resolved (no automatic duplicate dispatch).
- Durable-steer crash survival (`test/orchestrator.durable-steer.test.ts`):
  an interrupt verdict + steer note journaled just before a simulated
  crash still reaches both agents' next prompts, exactly once, after
  `resume()`.
- Atomic artifact publication (`test/artifact.publish.test.ts`): the
  target path is provably absent until the single rename that makes it
  visible, and corruption after the fact is detectable by re-hashing.
- Schema migration (`test/journal.migration.test.ts`): a database manually
  constructed at an older schema version is upgraded in place, existing
  rows preserved, `migrate()` idempotent on repeat calls.
- Symlink-stable group identity (`test/ownership.test.ts`): a symlinked
  config file or a symlinked parent directory resolves to the same
  `group_key` as the real path.
- Scope-glob correctness (`test/orchestrator.transitions.test.ts`):
  prefix-collision paths (`backend/assessment-extra/` vs. an allowed
  `backend/assessment`) and traversal paths (`../../secrets/x.ts`) are
  both correctly rejected, both at the `isPathInScope` unit level and
  through `computeCandidateClean` itself.
- Manifest hash-mismatch rejection, unrecognized `schema_version`
  rejection, duplicate-manifest discarding, the coordinator's schema
  validator, and the ownership lock's busy/retry behavior.
- Verdict-consequence crash safety
  (`test/orchestrator.resume-verdict-consequence.test.ts`): a verdict
  recorded but crashed before its consequence ran (`markStageComplete`
  for a clean audit, `setSteerNote` for an interrupt) still applies
  correctly on `resume()`, rather than resume() treating "a verdict
  exists" as proof the round was already fully handled.
- Runtime-error fail-closed behavior (`test/orchestrator.crash-resume.test.ts`):
  a `Runtime` implementation that throws during dispatch, manifest
  polling, or recovery fails that turn closed instead of crashing the
  orchestrator process or hanging; one turn's runtime error doesn't abort
  recovery for other turns in the same run.
- Migration transactionality and future-version safety
  (`test/journal.migration.test.ts`): a migration that throws partway
  through is rolled back and safely retryable; a database stamped with a
  newer schema version than the running build understands is refused.
- The published package's `exports` map actually resolves
  (`test/package-exports.test.ts`) -- each subpath is imported for real
  via Node's own package self-reference resolution, not just eyeballed.
- Control cadence (`test/orchestrator.cadence.test.ts`): every acceptance
  criterion above -- default-to-milestone, a milestone boundary blocking
  the next stage until approved, mid-turn cadence tightening/relaxing,
  restart-preserved cadence and pending approvals, two runs GENUINELY
  interleaved via `Promise.all` (not just sequential) with independent
  cadences, safety escalations unaffected by cadence, the
  temporary-micromanage auto-revert, a stale approval signature rejected,
  turn-gate prompt inspection/editing, and permanent approval audit
  history.
- **Real SIGKILL tests for all four approval-integrity boundaries**
  (`test/orchestrator.approval-sigkill-crash.test.ts`, via
  `test/fixtures/approval-crash-child.ts`): approval → dispatch, approval
  → next round, approval → next milestone, and stage completion →
  temporary cadence reversion. Each spawns a real child process that
  durably records an approval (or a stage completion) and is genuinely
  SIGKILLed before the corresponding action becomes durable, proving the
  parent's `resume()`/`resumeMilestones()` proceeds automatically without
  re-asking -- or, for reversion, that cadence still reverts correctly.
- v3→current schema migration backfills an already-approved,
  never-consumed `pending_approval` row into the new `approvals` table;
  a database already stamped v4 (the real v4 shape, pre-v5/v6 columns)
  also migrates forward with its approved row intact
  (`test/journal.migration.test.ts`) -- an in-flight approval survives the
  upgrade itself, not just a later crash.
- Approval bound to the exact reviewed task body (a changed default
  re-gates, can be approved again, then dispatches exactly once); edited
  task bodies structurally cannot move/duplicate/replace the protocol
  envelope; `recordApprovalDecision`'s identical-succeeds/
  conflicting-throws/legitimate-supersede retry semantics; an injected
  failure between recording a decision and its audit event rolling back
  both; cadence change/reversion/relaxation each committing atomically
  with their own audit event; standalone `runStage`/`resume` performing
  temporary cadence reversion without going through the milestone driver;
  and full audit-event coverage (actor, reason, hashes, cadence changes,
  automatic transitions) -- all in `test/orchestrator.cadence.test.ts`.
- **Real herdr round-trip + kill contract**
  (`test/runtime.herdr.roundtrip.test.ts`, `test/runtime.herdr.kill.test.ts`):
  dedicated-session isolation (distinct socket from the default session),
  `spawnAgent`+`prompt`+`checkNonceStatus` round-tripping a turn through a
  REAL herdr pane end to end (manifest content-hash verified against the
  actual bytes on disk), an artificial-delay proof that `checkNonceStatus`
  never false-positives before the pane has actually finished, the real
  agent-CLI dispatch path succeeding when one is installed (never sending
  it a real prompt), Ctrl-C-alone settlement, the full SIGKILL-group
  escalation against a SIGINT-ignoring process, `steer` never reaching the
  runtime, and `cancel-turn` correctly reporting "no meaning" against a
  plain pane.
- **The real herdr crash/restart reconciliation matrix**
  (`test/orchestrator.herdr.crash-restart.test.ts`): ambiguous dispatch
  (crash before the prompt was ever sent) escalates to `WAITING_HUMAN`;
  dispatched-and-genuinely-in-flight (proven via an artificial delay that
  the manifest had NOT landed at kill time) resumes waiting with no
  duplicate dispatch, then reaches real completion once the surviving
  REAL pane's delayed manifest lands.
- Canonical state paths (`test/paths.platformPaths.test.ts`): one decided,
  platform-appropriate location, distinct journal/lock files per group,
  the control socket kept short enough to stay under macOS's `sockaddr_un`
  cap.
- The control socket (`test/control.socket.test.ts`): real request/response
  round-trips over a Unix domain socket, an unknown command and a
  handler exception both reported as `ok:false` rather than hanging or
  crashing, binding over a stale leftover socket file (the shape a
  crashed daemon leaves behind) still works, and a client connecting to
  nothing listening rejects rather than hanging forever.
- The daemon (`test/daemon.agentflockd.test.ts`): `start()`/`stop()`
  genuinely acquire/release the group ownership lock (verified by a
  competing `tryAcquire` call, not just watching the daemon's own status
  field); a second daemon for the same group fails to start while the
  first still owns it, and is left in a clean, restartable state rather
  than stuck mid-`starting`; the control socket answers `status`
  correctly and a remote `stop` command drives a real, ordered shutdown;
  the dirty-tree guard refuses a start (and never even attempts the
  ownership lock) against an unclean `repoRoot` unless `allowDirty` is set.
- The dirty-tree guard (`test/security.dirtyTreeGuard.test.ts`) and the
  egress redaction/size-cap/excluded-paths module
  (`test/security.egress.test.ts`), including the combined
  `prepareForEgress` call site.
- Argv-only spawning, audited structurally
  (`test/security.argvOnlySpawning.test.ts`): no `src/` file imports the
  shell-interpolating `exec`/`execSync`.
- **GroupRunner, the full production composition root**
  (`test/group.GroupRunner.test.ts`): a real dedicated session it derives
  and bootstraps itself, agent panes rooted at the real `repoRoot` (proven
  by running `pwd` in the actual pane), a full stage driven to real
  completion, a second instance reconnecting the SAME durably-recorded
  agent identities after a crash, the dirty-tree guard and the
  `coordinator.mode: auto` benchmark gate both refusing to start through
  the FULL composition root (not just their own standalone unit), and
  `RealEvidenceCollector` reading back real repoRoot changes and a real
  dispatched turn through the exact paths/journal GroupRunner itself
  wires.
- The real herdr SERVER restart matrix
  (`test/orchestrator.herdr.server-restart.test.ts`) and the exact "prompt
  accepted before the journal's dispatched write lands" crash window
  (`test/orchestrator.herdr.crash-restart.test.ts`) -- see "What's here
  (Integrated PR2)" above.
- Egress redaction actually wired into the coordinator's outbound HTTP
  call, proven against a real local server
  (`test/coordinator.httpEgress.test.ts`).
- `RealEvidenceCollector` (`test/evidence.RealEvidenceCollector.test.ts`):
  real git diffs (tracked and untracked files), real verification exit
  codes/output, reviewer findings parsed from a real published artifact
  with orchestrator-assigned stable ids, excluded-path content withheld
  from the evidence bundle itself, and `reviewerMutatedTree`'s
  before/after snapshot including its fail-closed default.
- The orchestrator-owned finding registry
  (`test/journal.findings.test.ts`): a fresh finding gets a stable id; the
  same finding restated (even at a nearby line) reuses it; a different
  rule or a distant line gets its own id; ids never collide across
  stages.
- Shadow/supervised/auto mode (`test/orchestrator.shadowMode.test.ts`): a
  shadow-mode escalate/interrupt verdict in round context is recorded but
  never stops the loop or applies a steer note; a disputing clean_audit
  verdict never blocks a mechanically clean completion; the round cap
  still escalates regardless of mode; auto honors a verdict immediately;
  **supervised blocks on an explicit human `approve()` before applying
  ANY verdict**, and `rejectVerdict()` on a false-clean clean_audit
  durably demotes the run to shadow (see the PR3-continuation section
  above); the no-mode-specified default is `'auto'`, not `'shadow'` (that
  policy lives in `GroupRunner`, not `Orchestrator`).
- The replay-suite scoring harness
  (`test/benchmark.scoreReplaySuite.test.ts`): a mechanically-clean,
  coordinator-missed, actually-wrong fixture counts as false-clean; the
  identical fixture with a coordinator that correctly disputes it does
  NOT; a mechanically-not-clean fixture never counts regardless of the
  ground-truth label; agreement is scored independent of false-clean; the
  hand-authored `REPLAY_SUITE` itself has exactly one genuine false-clean
  miss and all eight plan-named categories represented.
- The auto-mode benchmark gate (`test/benchmark.autoModeGate.test.ts`):
  refuses with no record at all, an unpopulated (zero) threshold, ANY
  nonzero false-clean count, an undersized sample, or an agreement rate
  below threshold; passes only when every condition is genuinely met.
- Durable accepted-run lifecycle (`test/journal.runLifecycle.test.ts`,
  `test/cli.run.e2e.test.ts`): explicit `completed`/`failed`/`aborted`
  terminal outcomes, visible non-terminal gate/reconciliation states,
  execution attempts separate from logical review rounds, typed lifecycle
  events, durable abort intent, and restart reconciliation of an attempt
  whose owning controller disappeared. The compiled-CLI journey now
  proves a failing stage acceptance command blocks completion, temporary
  milestone→turn micromanagement, edited-task approval with one immutable
  envelope, steer delivery to both roles, duplicate-resume deduplication,
  automatic cadence reversion, and two completed stand-in milestones
  across a controller restart. It waits for the journal's explicit
  `completed` outcome—never merely an empty approval cache. Root scope
  pattern `"**"` is regression-tested against actual changed files, and
  steers persist per-role target turn IDs so replay cannot consume them.
  Desktop-browser launch is opt-in (`--open true`), never the default;
  automated CLI journeys also pass `--no-open true` as a belt-and-braces
  veto and therefore cannot take over the user's working browser.
- Durable multi-group flocks (`test/flock.*.test.ts`): validated group
  membership, compare-and-swap child dispatch claims, monotonic aggregate
  outcomes, restart reconciliation at the ambiguous dispatch boundary,
  and two genuine child daemons overlapping through real Unix control
  sockets before the parent settles from both child journals.

Requires **Node ≥22.13** (for a flag-free `node:sqlite`).
