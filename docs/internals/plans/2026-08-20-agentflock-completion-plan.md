# AgentFlock completion plan

**Status:** execution plan after PR4 review  
**Starting point:** `12a68eb` (`241/241` tests passing)  
**Default operating style:** milestone-based human control  
**Target:** a publishable local web control plane coordinating multiple
builder/reviewer groups through herdr, with optional turn-level micromanagement
and benchmark-gated automation.

This plan replaces incremental review/fix exchanges. The builder should complete
each delivery block in full, run its complete acceptance suite, self-review the
whole diff against this document, and report once. Do not return after individual
file changes or isolated test additions.

## 1. Delivery and reporting rules

1. Work in the order below. A later block must not be used to defer a failed exit
   criterion from an earlier block.
2. Make one cohesive commit per delivery block, with optional local work-in-progress
   commits squashed before handoff.
3. Do not report implementation narration such as “now editing X.” Report only:
   completed block, commit, acceptance evidence, deviations, and genuine blockers.
4. A green unit suite is necessary but not sufficient. Each block has at least one
   subprocess or real-runtime journey that must pass.
5. Never weaken or delete existing crash, SIGKILL, concurrency, migration,
   ownership, interrupt, evidence, or security coverage to make a new test pass.
6. If blocked only by a paid provider credential, finish every deterministic and
   mock-provider path, document the exact one-command live check, and continue with
   all other work in the block.
7. The reviewer reviews at block boundaries, not after micro-commits.

## 2. Target runtime architecture

There must be one persistent local controller process for one config file:

```text
agentflock up
  |
  +-- secured localhost web server
  +-- config-level controller
       +-- group A runner (one journal/runtime/orchestrator/control socket)
       +-- group B runner (one journal/runtime/orchestrator/control socket)
       +-- group C runner ...

agentflock run/status/stop/approve/...  ---> controller/control sockets
browser actions                         ---> web server ---> same live runners
```

The process that owns a group lock must also own that group's authoritative
`Journal`, `HerdrRuntime`, `RealEvidenceCollector`, and `Orchestrator`. Do not
construct a second production orchestrator over the same journal as a shortcut.

Only one drive operation may be active for a group/run at a time. Human approval,
cadence changes, and steering are durable commands. After a command resolves a
gate, the owning controller automatically resumes the same run; the human must
not issue a second `run` command.

`agentflock up` may remain a foreground process for v1, but it must keep all live
group controllers available until explicit stop or process termination. A later
background-service mode is optional and must not delay v1.

### 2.1 Flue-inspired contracts without a framework rewrite

Flue's useful contribution to this design is its durability contract, not a reason
to replace herdr or rebuild AgentFlock as a generic agent SDK. AgentFlock remains
the visual control plane for existing CLI agents, independent evidence, human
cadence, and multi-group supervision. The following concepts are adopted:

- Every admitted run/control submission has an explicit durable lifecycle and
  reaches exactly one terminal outcome: `completed`, `failed`, or `aborted`.
  `pending_approval`, `waiting_human`, and `unknown_outcome` are non-terminal
  states. Absence of a gate or a running process is never treated as completion.
- Persist admission before dispatch. Track execution attempts independently from
  logical builder/reviewer rounds, with bounded attempt counts, provider/runtime
  timeouts, and an optional total wall-clock budget.
- Persist abort intent before attempting cancellation. Restart must finish
  reconciliation of an aborted run rather than accidentally resuming it.
- An ambiguous external side effect is recorded as `unknown_outcome`; it is never
  silently re-executed. This generalizes the existing no-silent-duplicate dispatch
  rule to verification, provider, and future tool calls.
- Emit a typed durable event stream (`run_started`, `stage_started`,
  `turn_dispatched`, `gate_opened`, `verification_finished`, `run_settled`, and
  related failure/abort events) separately from agent-authored prose. The web UI,
  CLI JSON output, and later telemetry all project from this stream.
- A future delegated group is represented as a durable child run, not an ephemeral
  prompt. Its parent waits for the child's terminal outcome, and controller restart
  recursively resumes unresolved descendants.

Scope boundary: v1 does not add a React-style hooks DSL, a generic tool/MCP
framework, hosted channels, or cloud sandbox platform. A later runtime adapter may
allow a Flue HTTP agent to participate as one AgentFlock role, but Flue is not a
core dependency and herdr remains the v1 CLI runtime.

## 3. Delivery block A — complete the actual product loop

**Estimated implementation:** 2–3 focused days.  
**Goal:** from a clean installation, a real configured milestone can start, pause,
be inspected or edited in the browser, resume automatically, and complete.

### A1. Replace the split CLI lifecycle with a persistent controller

- Introduce a config-level controller responsible for starting/stopping groups and
  the web server.
- Refactor `GroupRunner` construction so its single authoritative orchestrator is
  built with the real evidence collector after journal/runtime initialization.
  Prefer an evidence factory or an explicit staged construction API; do not pass a
  fake collector and later construct a second orchestrator.
- Add daemon/control commands at minimum:
  - `start_run` / `resume_run`
  - `approve_gate`
  - `reject_verdict`
  - `set_cadence`
  - `steer`
  - `cancel_turn`
  - `kill_turn`
  - `status`
  - `stop_group`
- Make `agentflock run <group>` submit work to the already-running controller. If
  no controller exists, return an actionable instruction to run `agentflock up`;
  do not create a short-lived runner that disappears at the first gate.
- When a run reaches `pending_approval`, retain ownership and runtime state. When
  the approval command succeeds, schedule exactly one resume automatically.
- Serialize drive requests per group. Duplicate start/resume requests must be
  idempotent or rejected clearly; they must never dispatch duplicate turns.
- On controller restart, discover durable incomplete runs, reconcile them, and
  expose their state. Ambiguous dispatch remains `WAITING_HUMAN`; never guess or
  silently resend.
- Add an explicit durable run/submission status model. Public status and the UI
  must distinguish active, gated, waiting-human, unknown-outcome, completed,
  failed, and aborted runs; they must not infer terminality from an empty gate.
- Make stop/abort intent durable before signalling the live runtime. Reconciliation
  must never resume new work for a run whose abort was accepted.
- Store attempt records separately from logical rounds so transient runtime or
  provider retries cannot consume or disguise builder/reviewer progress.

### A2. Wire the full stage and group configuration into execution

- Extend the production `StageSpec`/execution context to include:
  - stable stage ID;
  - stage scope/task text;
  - allowed paths;
  - stage acceptance commands;
  - builder and reviewer identities;
  - any stage-specific completion criteria required by the prompt.
- Replace the empty task body with role-specific instructions:
  - builder receives the milestone scope, allowed paths, acceptance commands,
    current round, prior review findings/steer note, and artifact contract;
  - reviewer receives the same milestone definition, the builder artifact/diff
    context, a no-mutation instruction, the structured findings contract, and the
    artifact contract.
- Keep the nonce/protocol envelope structurally separate from editable task text.
- Apply `loop.max_rounds`; do not silently use the orchestrator default.
- Initialize a new run's durable cadence from `control.cadence`. Existing runs keep
  their durable cadence on restart.
- Default cadence remains `milestone` when omitted.
- Run both applicable verification layers:
  - group-wide `loop.verification_commands`;
  - the current stage's `acceptance_commands`.
  Preserve argv-array spawning, individual exit codes, timeouts, output caps, and
  egress redaction.
- Resolve and load the configured rubric. Include its content in coordinator
  prompts and hash exactly that content for benchmark provenance.
- Stage completion must remain mechanical: valid reviewer CLEAN, all required
  commands passing, no blocking findings, allowed paths only, matching nonce
  fields/hashes, and no reviewer mutation.

### A3. Deliver milestone-default control with optional micromanagement

The browser must make the existing durable cadence system usable:

- Show configured groups even when stopped, plus their durable historical and
  pending runs. Liveness is a chip, not a condition for hiding journal state.
- Show the effective per-run cadence and mode, including durable overrides—not
  merely the static YAML values.
- Provide cadence controls:
  - `milestone` (default);
  - `round`;
  - `turn`;
  - “turn until this milestone ends,” using the existing durable reversion model.
- At a turn gate, show the task body and permit editing only that body before
  approval. The protocol envelope remains generated by AgentFlock and uneditable.
- Render buttons according to gate type. Do not show `reject verdict` for a turn,
  round, or milestone gate where that operation is invalid.
- Add manual steer entry. A steer is delivered to both builder and reviewer on
  their next prompts and is journaled/audited.
- Expose the three interrupt tiers distinctly:
  - steer (non-destructive, next prompts);
  - cancel current turn;
  - kill current foreground process group, with a confirmation step and the
    existing independent-read pgid validation.
- Add group stop and attach instructions. The web page must never answer an
  agent's own interactive CLI prompt.
- Continue using `textContent` for every agent-authored value.
- Use SSE/polling to refresh group and run state after a command without requiring
  a full browser reload.
- Back SSE and history views with typed durable lifecycle events rather than
  parsing status from logs or agent-authored Markdown.

### A4. Close lifecycle and local-security gaps

- Make `GroupRunner.start()` transactional. If any step after acquiring ownership
  fails—session startup, journal migration/open, workspace discovery, runtime,
  evidence collector, or orchestrator construction—close/release everything
  already acquired in reverse order and return to a restartable `stopped` state.
- Add deterministic fault injection at every startup boundary and assert no owner
  lock, control socket, journal handle, or false running status survives.
- Put control sockets in a user-private directory:
  - directory mode `0700`;
  - socket mode `0600`;
  - verify the directory/file owner before use;
  - reject unexpected filesystem object types and symlinks.
- Bound control requests by bytes and time. Reject malformed schemas and unknown
  fields for privileged commands.
- Preserve web fragment bootstrap, one-use token, Host/Origin validation,
  HttpOnly/SameSite cookie, CSRF token, and untrusted-content rendering tests.

### A5. Block-A acceptance journey

Add one real subprocess test that uses the compiled CLI and the real herdr runtime
(stand-in agent processes are acceptable; direct method calls are not):

1. Start `agentflock up` against a clean temporary repo and two-stage manifest.
2. Start a supervised run through the public CLI or HTTP UI.
3. Prove the builder prompt contains the actual stage scope and acceptance
   commands.
4. Reach a turn or verdict gate while the group remains running.
5. Change cadence from milestone to turn temporarily.
6. Edit and approve one task body in the browser API.
7. Prove the envelope appears exactly once and the edited body is dispatched once.
8. Apply a steer and prove both roles receive it.
9. Approve the gate and prove the controller resumes without another `run` call.
10. Complete stage A, prove cadence automatically reverts to milestone, approve
    the milestone boundary, then complete stage B.
11. Restart the controller during the journey and prove no duplicate dispatch,
    lost approval, lost steer, or skipped verdict consequence.
12. Prove stopped/historical state remains visible afterward.
13. Prove the run reaches an explicit durable terminal outcome and that the CLI,
    UI, and journal agree; an empty gate alone is not accepted as success.
14. Accept an abort, crash before the live signal completes, restart, and prove no
    new turn is dispatched and the run converges to `aborted` or an explicit
    human-reconciliation state.

Additional required tests:

- configured `max_rounds` values other than 5 affect the real CLI path;
- stage acceptance failure prevents completion even when group checks pass;
- each startup boundary rolls back completely;
- socket modes/ownership are asserted on macOS/Linux;
- two simultaneous resume commands cause one drive operation;
- `npm test`, typecheck, and every pre-existing real-herdr/SIGKILL test remain green.

**Block A exit gate:** the above journey passes from public entry points. Component
tests alone do not satisfy this gate.

## 4. Delivery block B — multi-group isolation and trustworthy automation

**Estimated implementation:** 1–2 focused days.  
**Goal:** multiple groups operate concurrently, and auto mode cannot activate on
benchmark data produced for a different coordinator setup.

### B1. Multi-group concurrency

- The controller starts and supervises every configured group independently.
- Each group retains independent lock, session, workspace, journal, exchange
  directory, agents, run queue, cadence, mode, API provider, and failure state.
- A stopped, crashed, gated, or provider-failed group must not block status updates,
  commands, or execution in another group.
- Enforce a configurable controller-wide concurrency limit and per-provider request
  timeout/backoff; avoid an unbounded fan-out of coordinator calls.
- Add a real interleaving test with at least three groups:
  - one completes;
  - one pauses for human approval;
  - one is killed/restarted mid-turn.
  Prove their artifacts, journals, control commands, and agent mappings never cross.

### B1a. Durable parent/child group delegation

- Allow a milestone to submit bounded work to another configured group as a child
  run with a durable parent/run/stage relationship.
- The parent consumes only the child's structured terminal result and evidence
  references; it must not infer success from pane state or free-form prose.
- Propagate cancellation as durable intent while retaining independent child audit
  history. A child failure or unknown outcome fails closed at the parent.
- On controller restart, reconcile unresolved descendants before advancing their
  parents. Add a crash test with a parent and two child groups proving no duplicate
  child submission and no premature parent completion.
- Keep this feature bounded to configured AgentFlock groups. Arbitrary recursive
  agent spawning and self-selected delegation are outside v1.

### B2. Bind auto promotion to the exact measured system

- Change the base `Orchestrator` default from implicit `auto` to explicit mode
  selection or a safe `shadow` default. No exported production construction path
  may gain coordinator authority by omission.
- Add a public benchmark command that invokes the configured real coordinator
  against the labelled replay suite and writes a schema-validated record.
- A promotion record must bind to the current:
  - provider and base URL identity;
  - model;
  - coordinator contract/prompt-template hash;
  - rubric content hash;
  - replay-suite version and content hash;
  - AgentFlock version/commit or protocol version;
  - thresholds and sample counts;
  - generation timestamp.
- At group startup, calculate expected provenance from current code/config and
  compare every field. Nonempty provenance is insufficient. Any mismatch fails
  closed to shadow/refusal.
- Fully validate persisted JSON types, ranges, finite numbers, counts, and internal
  arithmetic. Corrupt or future-schema records fail closed with an actionable
  message.
- State the trust boundary honestly: a machine owner can edit their own files.
  The guarantee is that ordinary product APIs cannot inject scores and stale or
  mismatched records cannot promote a group—not that a hostile local owner is
  cryptographically prevented from modifying state they own.
- Initial v1 promotion gate:
  - zero false-clean decisions;
  - at least 24 scored cases across at least three independent suite passes;
  - every labelled category represented in every pass;
  - agreement rate at least 90%;
  - explicit human promotion from supervised to auto after the numeric gate.
- Any human-observed false-clean in supervised or auto durably demotes that run and
  group to shadow until a new benchmark and explicit promotion occur.

### B3. Block-B acceptance journey

Run three groups concurrently through the public controller. During the run, change
one group's cadence, approve another, and crash/restart the third. Then run the
benchmark command and prove:

- an exact-provenance passing record permits explicit promotion;
- changing model, rubric, prompt template, suite, or threshold invalidates it;
- a malformed/fabricated-through-public-API record cannot promote;
- one observed false-clean demotes immediately and durably;
- the other groups continue unaffected.

**Block B exit gate:** concurrency and promotion are demonstrated together, not in
separate component-only tests.

## 5. Delivery block C — package, dogfood, and release

**Estimated implementation:** 1–2 focused days.  
**Goal:** prove a new user can install and use AgentFlock, then use it safely on
ExamPrep under supervision.

### C1. Make the npm artifact real

- Remove or intentionally resolve `private: true` before publication.
- Correct the `bin` metadata so npm does not auto-remove it.
- Add `prepack`/release scripts that build once; no install-time compilation.
- Publish only runtime files, license, README, templates/example config, and any
  required assets. Exclude compiled tests and fixtures.
- Ensure runtime dependencies, Node `>=22.13`, platform limitations, and herdr
  prerequisite are explicit.
- Test the packed tarball—not the workspace checkout—from a fresh temporary
  directory with clean npm state:
  - `npm exec --package <tarball> agentflock doctor`;
  - `... up` and bootstrap exchange;
  - one supervised stand-in group journey;
  - package subpath imports that are intentionally public.
- Add a clean uninstall/state-location explanation. Never delete durable group state
  implicitly during package uninstall.

### C2. Disposable-repo soak

- Run the full multi-group controller for several milestones in disposable repos.
- Exercise milestone, round, turn, temporary-turn, steer, cancel, kill, daemon
  restart, herdr restart, malformed agent artifact, provider timeout, dirty tree,
  and benchmark invalidation.
- Record duration, rounds, provider calls/cost, escalations, false-clean count,
  duplicate-dispatch count, and human interventions.
- Carry stable trace identifiers across group, run, stage, turn, attempt,
  verification, coordinator call, and child run. Provide an optional OpenTelemetry
  exporter; local durable operation must not depend on an external collector.
- Required result: zero false-cleans, zero duplicate dispatches, zero cross-group
  contamination, and no unreconciled ownership/control resources after shutdown.

### C3. ExamPrep dogfood—supervised first

- Create an ExamPrep-specific config and explicit stage manifest without modifying
  unrelated existing work.
- Start in `supervised` mode and `milestone` cadence.
- Run one bounded, non-critical milestone first. Review the complete milestone
  packet: diff, command results, findings, coordinator recommendation, audit trail,
  and cost/round metrics.
- Do not enable auto on ExamPrep merely because disposable benchmarks passed. The
  human explicitly promotes only after the supervised ExamPrep result is accepted.
- If promoted, run one further bounded milestone in auto with the round cap and all
  safety gates unchanged. Any false-clean or unexplained drift demotes immediately.

### C4. Release documentation

- Rewrite README around the actual public journey:
  install, doctor, configure, up, start run, browser controls, recovery, stop.
- Document milestone cadence as the default and how to temporarily micromanage.
- Clearly distinguish reported agent state, durable accepted artifacts, mechanical
  completion evidence, and coordinator advice.
- Document egress/provider behavior, secret redaction limits, local security model,
  state paths, backup/removal, Node/herdr requirements, macOS/Linux support, and
  Windows's unverified status.
- Make CLI automation strict and composable: declared flags only, `--json` for
  machine-readable results, primary payloads on stdout, and diagnostics/progress on
  stderr. Document the durable run and event schemas as versioned interfaces.
- Include a troubleshooting table for dirty tree, missing API key, stale benchmark,
  unavailable daemon, pending ambiguous dispatch, blocked interactive agent, and
  ownership contention.

**Block C exit gate:** installation from the packed artifact and the supervised
ExamPrep milestone both succeed. Only then is v1 release-ready.

## 6. Definition of done

AgentFlock v1 is done only when all statements below are true:

- `agentflock up` owns a persistent control plane and browser UI.
- A user can start and control multiple real groups without managing terminals by
  hand.
- Agents receive the actual milestone task and acceptance criteria.
- Default interaction is milestone-sized; round/turn micromanagement is available
  and durable when deliberately selected.
- Browser approval resumes the same run automatically.
- All completion facts come from independent evidence, never coordinator assertion.
- Crash/restart produces no silent duplicate dispatch or lost human decision.
- Every accepted run reaches an explicit durable terminal outcome, or remains in a
  visible non-terminal reconciliation state; completion is never inferred.
- Abort intent, execution attempts, and typed lifecycle events survive restart.
- Parent/child group delegation, when enabled, cannot complete a parent before all
  required children have durable terminal outcomes.
- Auto authority is unavailable without exact-provenance benchmark success and
  explicit human promotion.
- The control channel and web surface meet the documented local security boundary.
- The packed npm artifact—not just the repository—passes the user journey.
- A supervised ExamPrep milestone has completed successfully.

## 7. Expected handoff format

At the end of each block, report exactly:

```text
Block: A | B | C
Commit: <sha>
Outcome: PASS | BLOCKED
Public journey exercised: <one paragraph>
Acceptance results: <commands and counts>
Existing critical suites preserved: <SIGKILL/herdr/migration/concurrency/security>
Deviations from plan: <none, or explicit list with reason>
External blocker: <none, or exact credential/system requirement>
Next block: <B, C, or release-ready>
```

Do not send a running transcript of edits. If a block fails internally, keep working
until it passes or a genuinely external blocker prevents further progress.
