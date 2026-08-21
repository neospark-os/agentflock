// PR2: the real herdr-backed Runtime, exercised against a REAL herdr
// binary (not FakeRuntime) -- dedicated-session isolation, the
// nonce/manifest atomic-write protocol end to end, and confirmation that
// the "real agent" dispatch path (herdr agent start) genuinely works when
// a real agent CLI is available, alongside the plain-pane stand-in path
// used everywhere else in this suite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HerdrRuntime } from '../src/runtime/HerdrRuntime.js';
import { listHerdrSessions, assertNotDefaultSession } from '../src/session/dedicatedSession.js';
import { ensureTestSession, getOrCreateWorkspace, TEST_SESSION, TEST_GROUP_KEY } from './helpers/herdrTestSession.js';
import type { Nonce } from '../src/journal/Journal.js';

const execFileAsync = promisify(execFile);

test('dedicated session: never the default, has its own distinct socket', async () => {
  await ensureTestSession();
  const sessions = await listHerdrSessions();
  const testSession = sessions.find((s) => s.name === TEST_SESSION);
  assert.ok(testSession?.running, `dedicated session "${TEST_SESSION}" exists and is running`);
  assert.equal(testSession!.isDefault, false);
  const defaultSession = sessions.find((s) => s.isDefault);
  assert.ok(defaultSession);
  assert.notEqual(testSession!.socketPath, defaultSession!.socketPath, 'dedicated session has its own socket, distinct from the default session');
});

test('assertNotDefaultSession rejects "default" outright, independent of any config', () => {
  assert.throws(() => assertNotDefaultSession('default'), /refusing to use herdr's default session/);
  assert.doesNotThrow(() => assertNotDefaultSession('agentflock-anything'));
});

test('spawnAgent + prompt + checkNonceStatus: a real herdr pane round-trips a turn end to end', async () => {
  await ensureTestSession();
  const workspaceId = await getOrCreateWorkspace();
  const dir = mkdtempSync(join(tmpdir(), 'af-herdr-roundtrip-'));
  const runtime = new HerdrRuntime({ groupKey: TEST_GROUP_KEY, workspaceId, repoRoot: dir, exchangeDir: dir, testOnly: { session: TEST_SESSION } });
  let agentId: string | undefined;
  try {
    const agent = await runtime.spawnAgent('claude', { forceStandInForTesting: true });
    agentId = agent.agentId;
    assert.ok(agent.agentId);

    const nonce: Nonce = { runId: 'run-herdr-roundtrip', stageId: 'A', turnId: 'round-1', role: 'builder' };
    const content = '# Stage A build summary\n\nDid the thing via REAL herdr.\n';
    const result = await runtime.prompt(agent.agentId, content, nonce);
    assert.equal(result.received, true);

    // Poll -- the pane executes the publish CLI on its OWN schedule via
    // real herdr `pane run`, exactly like a real agent's turn would.
    let status;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      status = await runtime.checkNonceStatus(nonce);
      if (status.manifest) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(status?.manifest, 'the manifest appeared on disk via a REAL herdr pane running the publish CLI');
    assert.equal(status!.promptReceived, true);
    assert.equal(status!.manifest!.run_id, nonce.runId);
    assert.equal(status!.manifest!.turn_id, nonce.turnId);

    const actualHash = createHash('sha256').update(status!.artifactBytes!).digest('hex');
    assert.equal(status!.manifest!.content_hash, actualHash, 'the manifest\'s hash matches the ACTUAL bytes on disk, written by the real pane');
  } finally {
    if (agentId) await runtime.closePane(agentId);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkNonceStatus before the pane has finished: manifest absent, no false positive', async () => {
  await ensureTestSession();
  const workspaceId = await getOrCreateWorkspace();
  const dir = mkdtempSync(join(tmpdir(), 'af-herdr-pending-'));
  const runtime = new HerdrRuntime({ groupKey: TEST_GROUP_KEY, workspaceId, repoRoot: dir, exchangeDir: dir, artificialDelaySecondsForTesting: 2, testOnly: { session: TEST_SESSION } });
  let agentId: string | undefined;
  try {
    const agent = await runtime.spawnAgent('claude', { forceStandInForTesting: true });
    agentId = agent.agentId;
    const nonce: Nonce = { runId: 'run-herdr-pending', stageId: 'A', turnId: 'round-1', role: 'builder' };
    await runtime.prompt(agent.agentId, 'slow turn', nonce);

    const immediately = await runtime.checkNonceStatus(nonce);
    assert.equal(immediately.manifest, null, 'the artificial delay means the manifest genuinely has not landed yet -- this is REAL async timing through herdr, not a synchronous write');

    let status;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      status = await runtime.checkNonceStatus(nonce);
      if (status.manifest) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(status?.manifest, 'it does eventually land once the pane\'s delayed command completes');
  } finally {
    if (agentId) await runtime.closePane(agentId);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the REAL agent dispatch path (herdr agent start) works when a real agent CLI is available on PATH', async () => {
  await ensureTestSession();
  const workspaceId = await getOrCreateWorkspace();
  const dir = mkdtempSync(join(tmpdir(), 'af-herdr-real-agent-'));
  const runtime = new HerdrRuntime({ groupKey: TEST_GROUP_KEY, workspaceId, repoRoot: dir, exchangeDir: dir, testOnly: { session: TEST_SESSION } });
  let agentId: string | undefined;
  try {
    let claudeOnPath = true;
    try {
      await execFileAsync('which', ['claude']);
    } catch {
      claudeOnPath = false;
    }

    // Production must never silently replace a missing agent CLI. This
    // explicit test-only switch exercises the stand-in branch on clean CI
    // runners while local machines with Claude still exercise the genuine
    // `herdr agent start` path.
    const agent = await runtime.spawnAgent('claude', { forceStandInForTesting: !claudeOnPath });
    agentId = agent.agentId;

    if (!claudeOnPath) {
      assert.equal(
        runtime.isRealAgentForTesting(agentId),
        false,
        'without a real "claude" CLI on PATH, spawnAgent correctly falls back to the plain-pane stand-in path'
      );
      return;
    }

    // A real `claude` CLI IS on PATH in this environment -- confirm the
    // production path genuinely started it. Deliberately NOT sending it
    // a real prompt from here: dispatching a live nested coding agent
    // autonomously has real cost and unpredictable side effects, out of
    // scope for an automated test to trigger. This proves the wiring
    // (herdr agent start succeeds, the agent is detected and
    // interactive_ready) without actually running one.
    assert.equal(runtime.isRealAgentForTesting(agentId), true, 'herdr agent start succeeded against a real, installed agent CLI');
  } finally {
    if (agentId) await runtime.closePane(agentId);
    rmSync(dir, { recursive: true, force: true });
  }
});
