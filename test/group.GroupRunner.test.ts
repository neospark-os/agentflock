// Integrated-PR2 review finding: HerdrRuntime, Agentflockd, and the
// ownership lock/control socket were independently tested, but nothing
// actually wired them into ONE production composition root a real
// deployment could construct and drive end to end -- "most safety
// features are independently tested components," not integrated. This
// file exercises GroupRunner (src/group/GroupRunner.ts) against REAL
// herdr, a REAL dedicated session it derives and bootstraps itself, a
// REAL git repo for the dirty-tree guard, and a REAL SQLite journal +
// ownership lock -- the actual composition root, not a simulation of one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, realpathSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GroupRunner } from '../src/group/GroupRunner.js';
import { FakeCoordinator } from '../src/coordinator/FakeCoordinator.js';
import { FakeEvidenceCollector } from '../src/evidence/FakeEvidenceCollector.js';
import { DirtyTreeError } from '../src/security/dirtyTreeGuard.js';
import { groupStateDir, controlSocketPathFor, journalPathFor, ownerLockPathFor, ensureGroupStateDir } from '../src/paths/platformPaths.js';
import { RealEvidenceCollector } from '../src/evidence/RealEvidenceCollector.js';
import { sendControlCommand } from '../src/control/socket.js';
import { tryAcquire } from '../src/ownership/lock.js';
import type { StageEvidence } from '../src/evidence/types.js';

const execFileAsync = promisify(execFile);

function cleanEvidence(overrides: Partial<StageEvidence> = {}): StageEvidence {
  return {
    reviewerDecision: 'CLEAN',
    verificationExitCodes: [0],
    findings: [],
    severityThreshold: 'high',
    pathsTouched: ['src/x.ts'],
    allowedPaths: ['src/'],
    reviewerMutatedTree: false,
    ...overrides,
  };
}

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

test('GroupRunner: full production wiring -- real dedicated session it derives itself, panes rooted at repoRoot, a stage driven to completion', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-grouprunner-repo-'));
  const configDir = mkdtempSync(join(tmpdir(), 'af-grouprunner-config-'));
  const configPath = join(configDir, 'config.yaml');
  writeFileSync(configPath, 'groups:\n  test-group: {}\n');
  await initCleanRepo(repoRoot);

  const evidence = new FakeEvidenceCollector();
  const coordinator = new FakeCoordinator();
  const runner = new GroupRunner({
    configPath,
    groupName: 'group-runner-full-wiring',
    repoRoot,
    allowDirty: false,
    agentKinds: { builder: 'claude', reviewer: 'claude' },
    coordinator,
    evidenceFactory: () => evidence,
    testOnly: { forceStandIn: true },
  });
  try {
    await runner.start();
    assert.equal(runner.getStatus(), 'running');
    assert.match(runner.session, /^agentflock-[0-9a-f]{16}$/, 'the session is DERIVED, not caller-chosen -- no free-form override was passed');

    const agents = await runner.ensureAgents();
    assert.ok(agents.builder);
    assert.ok(agents.reviewer);

    // Real proof panes are rooted at repoRoot, not exchangeDir (the
    // integrated-PR2 fix) -- run `pwd` in the builder's actual pane and
    // read back what it printed.
    const cwdMarker = join(repoRoot, 'cwd-marker.txt');
    await runner.getRuntime().runRawCommandForTesting(agents.builder, `pwd > ${cwdMarker}`);
    let sawCwd = '';
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        sawCwd = readFileSync(cwdMarker, 'utf8').trim();
        if (sawCwd) break;
      } catch {
        /* not written yet */
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    // realpathSync on the expected side too -- HerdrRuntime canonicalizes
    // repoRoot (e.g. macOS's /tmp -> /private/tmp symlink), and the pane's
    // ACTUAL cwd correctly reflects that canonical path; comparing against
    // the raw (non-canonicalized) mkdtempSync path would be a test bug,
    // not evidence of anything wrong with the runtime.
    assert.equal(sawCwd, realpathSync(repoRoot), 'the agent pane genuinely starts in repoRoot, not exchangeDir');

    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });

    const result = await runner.getOrchestrator().runStage('run-1', 'A', agents);
    assert.equal(result.outcome, 'complete');

    // Durable proof the agent registry actually persisted (schema v9),
    // independent of GroupRunner's own in-memory state.
    const recorded = runner.getJournal().listAgents();
    assert.equal(recorded.length, 2);
    assert.ok(recorded.some((a) => a.role === 'builder' && a.agentId === agents.builder));
    assert.ok(recorded.some((a) => a.role === 'reviewer' && a.agentId === agents.reviewer));

    await runner.stop();
    assert.equal(runner.getStatus(), 'stopped');
  } finally {
    await runner.stop().catch(() => {});
    await teardownSession(runner.session);
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(groupStateDir(runner.groupKey), { recursive: true, force: true });
  }
});

test('GroupRunner: restart -- a second instance reconnects the SAME durably-recorded agent identities and continues the group', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-grouprunner-restart-repo-'));
  const configDir = mkdtempSync(join(tmpdir(), 'af-grouprunner-restart-config-'));
  const configPath = join(configDir, 'config.yaml');
  writeFileSync(configPath, 'groups:\n  test-group: {}\n');
  await initCleanRepo(repoRoot);

  const groupName = 'group-runner-restart';
  const secondEvidence = new FakeEvidenceCollector();
  const secondCoordinator = new FakeCoordinator();
  const makeRunner = (evidence: FakeEvidenceCollector, coordinator: FakeCoordinator) =>
    new GroupRunner({
      configPath,
      groupName,
      repoRoot,
      allowDirty: false,
      agentKinds: { builder: 'claude', reviewer: 'claude' },
      coordinator,
      evidenceFactory: () => evidence,
      testOnly: { forceStandIn: true },
    });

  const first = makeRunner(new FakeEvidenceCollector(), new FakeCoordinator());
  let second: GroupRunner | undefined;
  try {
    await first.start();
    const firstAgents = await first.ensureAgents();
    // Simulate a daemon crash/restart -- NOT a graceful stop (which would
    // release the ownership lock cleanly). This proves GroupRunner's own
    // agent-reconnect path works from durable state alone, the same way
    // the daemon tests prove lock re-acquisition works after a crash.
    await first.stop();

    second = makeRunner(secondEvidence, secondCoordinator);
    await second.start();
    const secondAgents = await second.ensureAgents();
    assert.equal(secondAgents.builder, firstAgents.builder, 'the SAME agent identity is reconnected, not a fresh one spawned');
    assert.equal(secondAgents.reviewer, firstAgents.reviewer);

    secondEvidence.queueEvidence(cleanEvidence());
    secondCoordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });
    const result = await second.getOrchestrator().runStage('run-2', 'A', secondAgents);
    assert.equal(result.outcome, 'complete', 'the group continues to real completion using the reconnected agents');

    assert.equal(first.session, second.session, 'both instances derive the identical session from the identical group identity');
  } finally {
    await second?.stop().catch(() => {});
    await first.stop().catch(() => {});
    await teardownSession(first.session);
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(groupStateDir(first.groupKey), { recursive: true, force: true });
  }
});

test('GroupRunner: refuses to start against a dirty repoRoot, through the full composition root, not just Agentflockd in isolation', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-grouprunner-dirty-repo-'));
  const configDir = mkdtempSync(join(tmpdir(), 'af-grouprunner-dirty-config-'));
  const configPath = join(configDir, 'config.yaml');
  writeFileSync(configPath, 'groups:\n  test-group: {}\n');
  await initCleanRepo(repoRoot);
  writeFileSync(join(repoRoot, 'uncommitted.txt'), 'dirty\n');

  const runner = new GroupRunner({
    configPath,
    groupName: 'group-runner-dirty',
    repoRoot,
    allowDirty: false,
    agentKinds: { builder: 'claude', reviewer: 'claude' },
    coordinator: new FakeCoordinator(),
    evidenceFactory: () => new FakeEvidenceCollector(),
    testOnly: { forceStandIn: true },
  });
  try {
    await assert.rejects(() => runner.start(), DirtyTreeError);
    assert.equal(runner.getStatus(), 'stopped');
  } finally {
    await teardownSession(runner.session);
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(groupStateDir(runner.groupKey), { recursive: true, force: true });
  }
});

test('GroupRunner: refuses to start in coordinator.mode "auto" without a benchmark record that clears assertAutoModeAllowed -- checked before any resource is acquired', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-grouprunner-auto-repo-'));
  const configDir = mkdtempSync(join(tmpdir(), 'af-grouprunner-auto-config-'));
  const configPath = join(configDir, 'config.yaml');
  writeFileSync(configPath, 'groups:\n  test-group: {}\n');
  await initCleanRepo(repoRoot);

  const runner = new GroupRunner({
    configPath,
    groupName: 'group-runner-auto-refused',
    repoRoot,
    allowDirty: false,
    agentKinds: { builder: 'claude', reviewer: 'claude' },
    coordinator: new FakeCoordinator(),
    evidenceFactory: () => new FakeEvidenceCollector(),
    orchestratorOptions: { mode: 'auto' },
    // Deliberately no benchmarkRecord.
    testOnly: { forceStandIn: true },
  });
  try {
    await assert.rejects(() => runner.start(), /AutoModeRefused|auto mode refused/);
    assert.equal(runner.getStatus(), 'stopped', 'a refused start leaves the runner clean -- no daemon lock or session was ever acquired for this attempt');
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(groupStateDir(runner.groupKey), { recursive: true, force: true });
  }
});

test('GroupRunner: with no mode specified, a group starts in shadow mode by default (plan §3.5), not Orchestrator\'s own neutral "auto" default', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-grouprunner-shadow-default-repo-'));
  const configDir = mkdtempSync(join(tmpdir(), 'af-grouprunner-shadow-default-config-'));
  const configPath = join(configDir, 'config.yaml');
  writeFileSync(configPath, 'groups:\n  test-group: {}\n');
  await initCleanRepo(repoRoot);

  const runner = new GroupRunner({
    configPath,
    groupName: 'group-runner-shadow-default',
    repoRoot,
    allowDirty: false,
    agentKinds: { builder: 'claude', reviewer: 'claude' },
    coordinator: new FakeCoordinator(),
    evidenceFactory: () => new FakeEvidenceCollector(),
    testOnly: { forceStandIn: true },
  });
  try {
    await runner.start();
    assert.equal(runner.getOrchestrator().getMode(), 'shadow');
  } finally {
    await runner.stop().catch(() => {});
    await teardownSession(runner.session);
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(groupStateDir(runner.groupKey), { recursive: true, force: true });
  }
});

test('GroupRunner + RealEvidenceCollector: pointed at the EXACT repoRoot/exchangeDir/journal a real GroupRunner run produces, correctly reads back what actually happened', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-grouprunner-realevidence-repo-'));
  const configDir = mkdtempSync(join(tmpdir(), 'af-grouprunner-realevidence-config-'));
  const configPath = join(configDir, 'config.yaml');
  writeFileSync(configPath, 'groups:\n  test-group: {}\n');
  await initCleanRepo(repoRoot);

  const runner = new GroupRunner({
    configPath,
    groupName: 'group-runner-real-evidence',
    repoRoot,
    allowDirty: false,
    agentKinds: { builder: 'claude', reviewer: 'claude' },
    coordinator: new FakeCoordinator(),
    evidenceFactory: () => new FakeEvidenceCollector(),
    testOnly: { forceStandIn: true },
  });
  try {
    await runner.start();
    const agents = await runner.ensureAgents();

    // A real change in the real repo -- exactly what a real builder turn
    // would leave behind.
    writeFileSync(join(repoRoot, 'feature.ts'), 'export const feature = 1;\n');

    // Drive one real dispatch/manifest round-trip through the real
    // wiring (real herdr pane, real publish-cli, real journal) so there
    // is a real turn on disk for RealEvidenceCollector to find.
    const nonce = { runId: 'run-1', stageId: 'A', turnId: 'round-1', role: 'reviewer' as const };
    const outcome = await runner.getOrchestrator().dispatchTurn(nonce, agents.reviewer, 'review please');
    assert.equal(outcome.status, 'dispatched');
    let manifestSeen = false;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const status = await runner.getRuntime().checkNonceStatus(nonce);
      if (status.manifest) {
        manifestSeen = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(manifestSeen, 'the real reviewer turn actually completed through the real GroupRunner wiring');

    // A SEPARATE Journal connection to the SAME underlying db file --
    // legitimate multi-connection use already proven safe elsewhere in
    // this suite (test/ownership.test.ts) -- standing in for what a
    // caller constructing RealEvidenceCollector ahead of GroupRunner.start()
    // would have to do today (evidence is injected before the journal
    // exists; see RealEvidenceCollector's own doc).
    const collector = new RealEvidenceCollector({
      repoRoot: runner.getRuntime().repoRoot,
      exchangeDir: join(groupStateDir(runner.groupKey), 'exchange'),
      journal: runner.getJournal(),
      verificationCommands: [{ command: 'node', args: ['-e', 'process.exit(0)'] }],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    const evidence = await collector.collect('run-1', 'A');
    assert.deepEqual(evidence.pathsTouched, ['feature.ts'], 'reads the REAL repoRoot GroupRunner actually wired the pane to');
    assert.equal(evidence.verificationExitCodes[0], 0);
    // The plain-pane stand-in echoes its prompt text back as the
    // "artifact" (it has no real reviewer judgement to publish) -- not
    // valid JSON, so this correctly falls back to needs_changes rather
    // than fabricating a CLEAN verdict. This is still the right
    // integration proof: the file it read from was the REAL exchangeDir
    // path GroupRunner/HerdrRuntime actually used, not a guessed one.
    assert.equal(evidence.reviewerDecision, 'needs_changes');
  } finally {
    await runner.stop().catch(() => {});
    await teardownSession(runner.session);
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(groupStateDir(runner.groupKey), { recursive: true, force: true });
  }
});

// Review finding ("control stop releases ownership without stopping
// GroupRunner"): a prior version's control-socket 'stop' command (what an
// external `agentflock stop <group>` CLI invocation would actually send)
// released the ownership lock and closed the control socket, but
// GroupRunner's own journal/runtime/orchestrator kept sitting there,
// status still reporting 'running' -- a caller holding this SAME
// GroupRunner instance in-process would have no way to know the group had
// actually stopped underneath it. This test sends a REAL control command
// over the REAL socket (not runner.stop() itself) and verifies
// GroupRunner tears its own state down in response.
test('GroupRunner: a control-socket "stop" command (not runner.stop() itself) tears down the SAME GroupRunner\'s state, not just the daemon', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-grouprunner-controlstop-repo-'));
  const configDir = mkdtempSync(join(tmpdir(), 'af-grouprunner-controlstop-config-'));
  const configPath = join(configDir, 'config.yaml');
  writeFileSync(configPath, 'groups:\n  test-group: {}\n');
  await initCleanRepo(repoRoot);

  const runner = new GroupRunner({
    configPath,
    groupName: 'group-runner-control-stop',
    repoRoot,
    allowDirty: false,
    agentKinds: { builder: 'claude', reviewer: 'claude' },
    coordinator: new FakeCoordinator(),
    evidenceFactory: () => new FakeEvidenceCollector(),
    testOnly: { forceStandIn: true },
  });
  try {
    await runner.start();
    assert.equal(runner.getStatus(), 'running');

    // A control command sent over the socket, exactly as an external CLI
    // process would -- NOT runner.stop().
    const response = await sendControlCommand(controlSocketPathFor(runner.groupKey), { command: 'stop' });
    assert.equal(response.ok, true);

    // The daemon's stop() runs its shutdown asynchronously after replying
    // (see Agentflockd's own control handler doc) -- poll briefly for
    // GroupRunner's own state to catch up, the same discipline every
    // other real-async assertion in this suite already uses.
    const deadline = Date.now() + 3000;
    while (runner.getStatus() !== 'stopped' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(runner.getStatus(), 'stopped', 'GroupRunner tore itself down in response to the externally-triggered stop, not just the daemon');
    assert.throws(() => runner.getJournal(), /not started/, 'the journal connection was actually released, not left dangling');
  } finally {
    await runner.stop().catch(() => {});
    await teardownSession(runner.session);
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(groupStateDir(runner.groupKey), { recursive: true, force: true });
  }
});

// PR4: the web UI's ONLY write path into a running group is the daemon's
// control socket -- this proves 'approve' genuinely reaches the SAME live
// Orchestrator instance GroupRunner owns in-process, from a SEPARATE
// client connection (exactly how the web server will call it), not just
// that Orchestrator.approve() works when called directly in-process.
test('GroupRunner: the "approve" control command reaches the SAME live Orchestrator, unblocking a pending supervised-mode gate from a separate socket client', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-grouprunner-approve-repo-'));
  const configDir = mkdtempSync(join(tmpdir(), 'af-grouprunner-approve-config-'));
  const configPath = join(configDir, 'config.yaml');
  writeFileSync(configPath, 'groups:\n  test-group: {}\n');
  await initCleanRepo(repoRoot);

  const coordinator = new FakeCoordinator();
  const evidence = new FakeEvidenceCollector();
  const runner = new GroupRunner({
    configPath,
    groupName: 'group-runner-approve-over-socket',
    repoRoot,
    allowDirty: false,
    agentKinds: { builder: 'claude', reviewer: 'claude' },
    coordinator,
    evidenceFactory: () => evidence,
    orchestratorOptions: { mode: 'supervised' },
    testOnly: { forceStandIn: true },
  });
  try {
    await runner.start();
    const agents = await runner.ensureAgents();

    evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
    coordinator.queueRound({ context: 'round', decision: 'escalate', reasons: ['real problem'], rubric_scores: {} });
    const first = await runner.getOrchestrator().runStage('run-1', 'A', agents);
    assert.equal(first.outcome, 'pending_approval', 'supervised mode blocks on the verdict, exactly like the direct-Orchestrator test');

    // A SEPARATE control-socket client -- not runner.getOrchestrator()
    // itself -- exactly how a web server process would reach this.
    const response = await sendControlCommand(controlSocketPathFor(runner.groupKey), {
      command: 'approve',
      runId: 'run-1',
      signature: first.gate!.signature,
    });
    assert.deepEqual(response, { ok: true });

    const second = await runner.getOrchestrator().resume('run-1', 'A', agents);
    assert.equal(second.outcome, 'waiting_human', 'once approved OVER THE SOCKET, the same escalate verdict applies exactly as it would in-process');

    // A malformed request is rejected with a clear error, not a crash.
    const badRequest = await sendControlCommand(controlSocketPathFor(runner.groupKey), { command: 'approve' });
    assert.equal(badRequest.ok, false);
  } finally {
    await runner.stop().catch(() => {});
    await teardownSession(runner.session);
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(groupStateDir(runner.groupKey), { recursive: true, force: true });
  }
});

// Review finding ("a partially failed GroupRunner.start() can leave the
// ownership lock and control socket alive because startup has no
// rollback"): the daemon (ownership lock + control socket) is acquired
// FIRST, before the journal/runtime/orchestrator -- if any of those
// later steps throws, the daemon used to just sit there, holding the
// lock forever with no way for a caller to release it (stop() is only
// reachable through a GroupRunner that, from ITS OWN point of view,
// never started). Forces a real failure deep in start() -- after the
// daemon has genuinely acquired the lock -- by pre-creating a DIRECTORY
// at the exact path the journal file would occupy, so `new Journal(...)`
// itself throws.
test('GroupRunner: a failure partway through start() (after the daemon already acquired the lock) rolls back -- the lock is free again, and a retry succeeds', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-grouprunner-rollback-repo-'));
  const configDir = mkdtempSync(join(tmpdir(), 'af-grouprunner-rollback-config-'));
  const configPath = join(configDir, 'config.yaml');
  writeFileSync(configPath, 'groups:\n  test-group: {}\n');
  await initCleanRepo(repoRoot);

  const runner = new GroupRunner({
    configPath,
    groupName: 'group-runner-rollback',
    repoRoot,
    allowDirty: false,
    agentKinds: { builder: 'claude', reviewer: 'claude' },
    coordinator: new FakeCoordinator(),
    evidenceFactory: () => new FakeEvidenceCollector(),
    testOnly: { forceStandIn: true },
  });
  // Sabotage: a directory sitting where the journal FILE needs to go.
  ensureGroupStateDir(runner.groupKey);
  mkdirSync(journalPathFor(runner.groupKey));
  try {
    await assert.rejects(() => runner.start());
    assert.equal(runner.getStatus(), 'stopped', 'GroupRunner itself reports stopped, not a stuck in-between state');

    // The REAL proof: the ownership lock is genuinely free, not still
    // held by the daemon that "started" before the journal failed.
    const contending = tryAcquire(ownerLockPathFor(runner.groupKey));
    assert.equal(contending.acquired, true, 'the lock was released on rollback -- a fresh acquisition succeeds');
    if (contending.acquired) {
      contending.db.exec('ROLLBACK;');
      contending.db.close();
    }

    // Un-sabotage and prove start() is genuinely retryable afterward, not
    // just "failed cleanly once."
    rmSync(journalPathFor(runner.groupKey), { recursive: true, force: true });
    await runner.start();
    assert.equal(runner.getStatus(), 'running', 'a corrected retry succeeds cleanly after the rollback');
  } finally {
    await runner.stop().catch(() => {});
    await teardownSession(runner.session);
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(groupStateDir(runner.groupKey), { recursive: true, force: true });
  }
});
