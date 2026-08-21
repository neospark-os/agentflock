// PR4-closure review finding ("`agentflock run` stops the daemon
// immediately at a human gate... the browser cannot approve and resume a
// normal CLI-started run"): GroupSupervisor is the persistent-process
// fix. This proves the required scenario end to end, against a REAL
// dedicated herdr session, a REAL journal, and the REAL control socket
// (approvals sent as a genuinely separate client, exactly how the web
// server reaches it): pending approval -> browser-simulated approval ->
// AUTOMATIC continuation (no new process/call needed) -> a real
// restart (a brand-new GroupSupervisor object, same durable state) ->
// resume -> further approval-driven continuation -> a real final
// resolution.
//
// Honest scope note, not silently worked around: reaching literal
// STAGE COMPLETION (via a clean_audit no_objection) requires the
// reviewer's REAL published artifact to parse as valid
// `{"decision":"CLEAN",...}` JSON. GroupSupervisor's plain-pane stand-in
// path (this test uses forceStandIn, not a real paid LLM call) echoes
// back its own FULL PROMPT TEXT as that artifact -- and the prompt
// always has the nonce envelope spliced on AFTER the task body (by
// design, so edited/task text can never touch the envelope -- see
// Orchestrator's own composeEnvelope/assemblePrompt doc), so it can never
// be pure valid JSON. Fabricating one here would mean either calling a
// real paid LLM from an automated test (this program's standing policy
// against that) or deliberately weakening that prompt-injection
// protection just to make a test pass -- neither is acceptable. This
// test instead proves the full approve/continue/restart/resume
// architecture using round-context verdicts, reaching a genuine
// WAITING_HUMAN as its real final resolution -- a real, load-bearing
// terminal state (round-cap/escalate), not a placeholder. Stage
// completion via a genuinely clean review is already covered elsewhere
// (test/group.GroupRunner.test.ts's "full production wiring" test) using
// FakeEvidenceCollector, since GroupSupervisor's own RealEvidenceCollector
// has no injection point for canned evidence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GroupSupervisor } from '../src/group/GroupSupervisor.js';
import { FakeCoordinator } from '../src/coordinator/FakeCoordinator.js';
import { sendControlCommand } from '../src/control/socket.js';
import { controlSocketPathFor, groupStateDir } from '../src/paths/platformPaths.js';
import type { GroupConfig } from '../src/config/types.js';

const execFileAsync = promisify(execFile);

async function initCleanRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init', '-q'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'clean\n');
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

async function teardownSession(session: string): Promise<void> {
  await execFileAsync('herdr', ['session', 'stop', session, '--json']).catch(() => {});
  await execFileAsync('herdr', ['session', 'delete', session]).catch(() => {});
}

function makeGroupConfig(repoRoot: string, overrides: Partial<GroupConfig> = {}): GroupConfig {
  return {
    repo: repoRoot,
    allowDirty: false,
    stageManifestPath: '(unused -- stageManifest passed directly to GroupSupervisor)',
    agents: { builder: { kind: 'claude' }, reviewer: { kind: 'claude' } },
    coordinator: { provider: 'openrouter', baseUrl: 'http://unused.invalid', model: 'test-model', apiKeyEnv: 'UNUSED', protocol: 'openai-chat-completions', reasoningSplit: false, mode: 'supervised', rubric: 'default' },
    control: { cadence: 'milestone' },
    loop: { maxRounds: 3, verificationCommands: [] },
    ...overrides,
  };
}

// Polls `journal.getPendingApproval` (a real read against the durable
// journal, the same read-only-second-connection pattern used throughout
// this suite) until a pending approval appears whose signature is
// DIFFERENT from `excludeSignature`, or times out. `excludeSignature`
// matters because `Orchestrator.approve()` records the approval decision
// but does NOT itself clear the OLD `pending_approval` cache row -- that
// only happens when the gate is next re-checked (inside the re-entered
// checkVerdictGate, as part of continueRun's own resumeMilestones call,
// which runs ASYNCHRONOUSLY via the onApprove hook, not synchronously
// inside the 'approve' control command). Polling for "any pending
// approval" right after approving would have a real race: it could catch
// the STALE previous-round row before continueRun has had a chance to
// clear it and create the next one.
async function waitForPendingApproval(
  supervisor: GroupSupervisor,
  runId: string,
  excludeSignature: string | null = null,
  deadlineMs = 8000
): Promise<{ kind: string; signature: string }> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const pending = supervisor.getOrchestratorForTesting().getPendingApproval(runId);
    if (pending && pending.signature !== excludeSignature) return { kind: pending.gateKind, signature: pending.signature };
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for a pending approval on run "${runId}" distinct from "${excludeSignature}"`);
}

async function waitForWaitingHuman(supervisor: GroupSupervisor, runId: string, stageId: string, deadlineMs = 8000): Promise<string> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const journal = supervisor.getRunner().getJournal();
    const reason = journal.getWaitingHuman(runId, stageId);
    if (reason) return reason;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for run "${runId}" stage "${stageId}" to reach WAITING_HUMAN`);
}

test('GroupSupervisor: pending approval -> control-socket approval -> automatic continuation -> restart -> resume -> further approval -> real final resolution', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-supervisor-repo-'));
  const configDir = mkdtempSync(join(tmpdir(), 'af-supervisor-config-'));
  const configPath = join(configDir, 'config.yaml');
  writeFileSync(configPath, 'groups:\n  supervisor-e2e: {}\n');
  await initCleanRepo(repoRoot);

  const group = makeGroupConfig(repoRoot);
  const stageManifest = { stages: [{ id: 'A', scope: 'Real end-to-end supervisor test.', acceptanceCommands: [], paths: ['**'] }] };

  const coordinator = new FakeCoordinator();
  // Round 1 and round 2 both "continue" (the loop keeps going); round 3
  // "escalate" (a genuine, load-bearing terminal decision -- round cap is
  // maxRounds=3, so this is the LAST round regardless).
  coordinator.queueRound({ context: 'round', decision: 'continue', reasons: ['round 1: keep going'], rubric_scores: {} });
  coordinator.queueRound({ context: 'round', decision: 'continue', reasons: ['round 2: keep going'], rubric_scores: {} });
  coordinator.queueRound({ context: 'round', decision: 'escalate', reasons: ['round 3: a real problem'], rubric_scores: {} });

  const runId = 'run-e2e-1';
  let supervisor = new GroupSupervisor({
    configPath,
    groupName: 'supervisor-e2e',
    group,
    stageManifest,
    coordinator,
    testOnly: { forceStandIn: true },
  });
  let session = '';
  try {
    await supervisor.start();
    session = supervisor.getRunner().session;

    // Config wiring: the group's own cadence actually reached the
    // Orchestrator this supervisor drives.
    assert.equal(supervisor.getOrchestratorForTesting().getMode(), 'supervised');

    // Kick off the run remotely, via the SAME control-socket path a
    // separate `agentflock run` CLI invocation (targeting an
    // already-`up`'d group) would use -- not calling continueRun()
    // in-process.
    const [startRes, duplicateStartRes] = await Promise.all([
      sendControlCommand(controlSocketPathFor(supervisor.groupKey), { command: 'start_run', runId }),
      sendControlCommand(controlSocketPathFor(supervisor.groupKey), { command: 'start_run', runId }),
    ]);
    assert.equal(startRes.ok, true);
    assert.equal(duplicateStartRes.ok, true);

    // Round 1's verdict gate appears.
    const gate1 = await waitForPendingApproval(supervisor, runId);
    assert.equal(gate1.kind, 'verdict');
    assert.equal(supervisor.getRunner().getJournal().getRunState(runId)?.status, 'pending_approval');
    assert.equal(supervisor.getRunner().getJournal().listRunAttempts(runId).length, 1, 'simultaneous public start/resume commands shared one drive attempt');
    assert.equal(supervisor.getOrchestratorForTesting().getCadence(runId).cadence, group.control.cadence, 'the group\'s configured cadence reached the real Orchestrator');

    // Approve round 1 OVER THE CONTROL SOCKET -- exactly how the web
    // server's /approve route reaches a running group. No further calls
    // made by this test -- if round 2 dispatches and reaches its own
    // gate, that PROVES automatic continuation happened.
    const approve1 = await sendControlCommand(controlSocketPathFor(supervisor.groupKey), { command: 'approve', runId, signature: gate1.signature });
    assert.equal(approve1.ok, true);

    const gate2 = await waitForPendingApproval(supervisor, runId, gate1.signature);
    assert.notEqual(gate2.signature, gate1.signature, 'round 2 is a genuinely NEW gate, reached automatically after round 1\'s approval -- no new invocation was made');

    // --- Simulate a real restart: stop this supervisor (releasing the
    // ownership lock, closing the control socket, exactly like a process
    // exiting) WITHOUT approving round 2's gate, then construct a BRAND
    // NEW GroupSupervisor instance pointed at the SAME config/group. ---
    await supervisor.stop();

    const secondCoordinator = new FakeCoordinator(); // a fresh process would construct a fresh Coordinator too
    secondCoordinator.queueRound({ context: 'round', decision: 'escalate', reasons: ['round 3: a real problem'], rubric_scores: {} });
    supervisor = new GroupSupervisor({
      configPath,
      groupName: 'supervisor-e2e',
      group,
      stageManifest,
      coordinator: secondCoordinator,
      testOnly: { forceStandIn: true },
    });
    await supervisor.start();

    // Restart/resume: the SAME pending gate for round 2 is still there,
    // recovered from durable state by the new instance -- not lost, not
    // duplicated, no re-dispatch of round 1 or round 2's already-accepted
    // turns.
    const gate2AfterRestart = supervisor.getOrchestratorForTesting().getPendingApproval(runId);
    assert.ok(gate2AfterRestart, 'the pending gate survived the restart');
    assert.equal(gate2AfterRestart!.signature, gate2.signature, 'the SAME gate, not a new one -- the restarted instance recovered durable state rather than starting over');

    // Approve round 2 on the NEW instance, again over the control socket.
    const approve2 = await sendControlCommand(controlSocketPathFor(supervisor.groupKey), {
      command: 'approve',
      runId,
      signature: gate2AfterRestart!.signature,
    });
    assert.equal(approve2.ok, true);

    // Round 3's verdict gate appears automatically (post-restart
    // continuation working, not just pre-restart).
    const gate3 = await waitForPendingApproval(supervisor, runId, gate2.signature);
    assert.notEqual(gate3.signature, gate2.signature);

    // Approve round 3 -- its verdict is 'escalate', a genuine terminal
    // decision. Once applied, the run reaches a REAL final resolution:
    // WAITING_HUMAN, durably recorded, not a placeholder outcome.
    const approve3 = await sendControlCommand(controlSocketPathFor(supervisor.groupKey), { command: 'approve', runId, signature: gate3.signature });
    assert.equal(approve3.ok, true);

    const reason = await waitForWaitingHuman(supervisor, runId, 'A');
    assert.match(reason, /coordinator escalated/);
    assert.match(reason, /round 3: a real problem/);
    assert.equal(supervisor.getRunner().getJournal().getRunState(runId)?.status, 'waiting_human');

    // Real config wiring proof, end to end: three real rounds actually
    // ran (round-1/round-2/round-3 turns all durably journaled), driven
    // entirely by control-socket commands, across a real restart.
    const journal = supervisor.getRunner().getJournal();
    assert.equal(journal.highestRoundForStage(runId, 'A'), 3);
  } finally {
    await supervisor.stop().catch(() => {});
    if (session) await teardownSession(session);
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    const key = supervisor.groupKey;
    rmSync(groupStateDir(key), { recursive: true, force: true });
  }
});

test('GroupSupervisor: abort_run records intent before stopping work and remains terminal across restart', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-supervisor-abort-repo-'));
  const configDir = mkdtempSync(join(tmpdir(), 'af-supervisor-abort-config-'));
  const configPath = join(configDir, 'config.yaml');
  writeFileSync(configPath, 'groups:\n  supervisor-abort: {}\n');
  await initCleanRepo(repoRoot);

  const group = makeGroupConfig(repoRoot);
  const stageManifest = { stages: [{ id: 'A', scope: 'Abort integration test.', acceptanceCommands: [], paths: ['**'] }] };
  const coordinator = new FakeCoordinator();
  coordinator.queueRound({ context: 'round', decision: 'continue', reasons: ['would continue without abort'], rubric_scores: {} });
  const runId = 'run-abort-public';
  let supervisor = new GroupSupervisor({
    configPath,
    groupName: 'supervisor-abort',
    group,
    stageManifest,
    coordinator,
    testOnly: { forceStandIn: true },
  });
  let session = '';
  try {
    await supervisor.start();
    session = supervisor.getRunner().session;
    await sendControlCommand(controlSocketPathFor(supervisor.groupKey), { command: 'start_run', runId });
    await waitForPendingApproval(supervisor, runId);
    const turnsBeforeAbort = supervisor.getRunner().getJournal().listTurnsForStage(runId, 'A').length;

    const aborted = await sendControlCommand(controlSocketPathFor(supervisor.groupKey), {
      command: 'abort_run',
      runId,
      reason: 'public abort integration test',
    });
    assert.equal(aborted.ok, true);
    assert.equal(supervisor.getRunner().getJournal().getRunState(runId)?.status, 'aborted');
    assert.equal(supervisor.getRunner().getJournal().isRunAbortRequested(runId), true);
    assert.equal(
      supervisor.getRunner().getJournal().getLifecycleEvents(runId).filter((event) => event.eventType === 'run_settled').length,
      1
    );

    await supervisor.stop();
    supervisor = new GroupSupervisor({
      configPath,
      groupName: 'supervisor-abort',
      group,
      stageManifest,
      coordinator: new FakeCoordinator(),
      testOnly: { forceStandIn: true },
    });
    await supervisor.start();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(supervisor.getRunner().getJournal().getRunState(runId)?.status, 'aborted');
    assert.equal(supervisor.getRunner().getJournal().listTurnsForStage(runId, 'A').length, turnsBeforeAbort, 'restart did not dispatch more work');
  } finally {
    await supervisor.stop().catch(() => {});
    if (session) await teardownSession(session);
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(groupStateDir(supervisor.groupKey), { recursive: true, force: true });
  }
});
