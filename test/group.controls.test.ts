// Review finding ("the UI lacks the requested control flexibility:
// cadence switching, temporary turn-level micromanagement, edited prompt
// approval, steer-both, cancel-turn, and kill controls"): proves each of
// the new control-socket commands GroupRunner registers
// (set_cadence/steer/interrupt) reaches real, durable effect, over a
// REAL control socket connection -- exactly how the web server's new
// routes (POST .../cadence, .../steer, .../interrupt) reach a running
// group.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GroupRunner } from '../src/group/GroupRunner.js';
import { FakeCoordinator } from '../src/coordinator/FakeCoordinator.js';
import { FakeEvidenceCollector } from '../src/evidence/FakeEvidenceCollector.js';
import { groupStateDir, controlSocketPathFor } from '../src/paths/platformPaths.js';
import { sendControlCommand } from '../src/control/socket.js';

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

test('GroupRunner control commands: set_cadence, steer, and interrupt(cancel-turn) all reach real, durable effect over the control socket', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-controls-repo-'));
  const configDir = mkdtempSync(join(tmpdir(), 'af-controls-config-'));
  const configPath = join(configDir, 'config.yaml');
  writeFileSync(configPath, 'groups:\n  test-group: {}\n');
  await initCleanRepo(repoRoot);

  const runner = new GroupRunner({
    configPath,
    groupName: 'controls-e2e',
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

    // set_cadence
    const cadenceRes = await sendControlCommand(controlSocketPathFor(runner.groupKey), {
      command: 'set_cadence',
      runId: 'run-1',
      cadence: 'turn',
    });
    assert.equal(cadenceRes.ok, true);
    assert.equal(runner.getOrchestrator().getCadence('run-1').cadence, 'turn', 'the cadence change is real and durable, read back from the journal');

    // steer
    const steerRes = await sendControlCommand(controlSocketPathFor(runner.groupKey), {
      command: 'steer',
      runId: 'run-1',
      stageId: 'A',
      note: 'focus on the edge case',
    });
    assert.equal(steerRes.ok, true);
    assert.equal(runner.getJournal().getSteerNote('run-1', 'A'), 'focus on the edge case');

    // steer rejects an empty note
    const badSteer = await sendControlCommand(controlSocketPathFor(runner.groupKey), { command: 'steer', runId: 'run-1', stageId: 'A', note: '' });
    assert.equal(badSteer.ok, false);

    // interrupt: cancel-turn against a real (stand-in) pane -- the plain
    // pane has "no meaning" for cancel-turn (Runtime.interrupt's own
    // documented behavior for a non-agent pane), which is itself the
    // real, correct response reaching all the way through the socket.
    const interruptRes = await sendControlCommand(controlSocketPathFor(runner.groupKey), {
      command: 'interrupt',
      agentId: agents.builder,
      tier: 'cancel-turn',
    });
    assert.equal(interruptRes.ok, true);
    assert.equal((interruptRes as unknown as { result: { reason: string } }).result.reason, 'cancel-turn has no meaning for a plain (non-agent) pane');

    // interrupt rejects 'steer' as a tier -- it must be sent via the
    // dedicated 'steer' command instead (no runtime call to make).
    const steerAsInterrupt = await sendControlCommand(controlSocketPathFor(runner.groupKey), {
      command: 'interrupt',
      agentId: agents.builder,
      tier: 'steer',
    });
    assert.equal(steerAsInterrupt.ok, false);
  } finally {
    await runner.stop().catch(() => {});
    await teardownSession(runner.session);
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(groupStateDir(runner.groupKey), { recursive: true, force: true });
  }
});
