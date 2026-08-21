// Integrated-PR2 review finding: no test actually restarted the herdr
// SERVER, despite earlier crash/restart tests being described that way --
// they only ever killed the ORCHESTRATING process, never herdr itself.
// This is a materially different scenario, confirmed empirically (see
// plan/memory notes): `herdr session stop <name>` genuinely kills the
// server's whole process tree, including any in-flight command a pane was
// running -- pane TOPOLOGY (pane ids, cwd) survives on disk and comes
// back after a fresh `herdr --session <name>`, but the live process
// inside a pane, and any `herdr agent start` registration bound to it, do
// NOT. This file exercises a REAL herdr session stop + restart, not a
// simulation of one, against a dedicated (not shared) session so it can
// never disrupt the other herdr test files that share TEST_SESSION.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/journal/Journal.js';
import { HerdrRuntime } from '../src/runtime/HerdrRuntime.js';
import { FakeCoordinator } from '../src/coordinator/FakeCoordinator.js';
import { FakeEvidenceCollector } from '../src/evidence/FakeEvidenceCollector.js';
import { Orchestrator } from '../src/orchestrator/Orchestrator.js';
import { ensureDedicatedSession, getHerdrSession } from '../src/session/dedicatedSession.js';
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

async function freshDedicatedSession(label: string): Promise<{ session: string; workspaceId: string }> {
  const session = `agentflock-restart-${label}-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
  await ensureDedicatedSession(session);
  const { stdout } = await execFileAsync('herdr', ['workspace', 'list', '--session', session]);
  const parsed = JSON.parse(stdout);
  const existing = parsed.result.workspaces[0]?.workspace_id as string | undefined;
  if (existing) return { session, workspaceId: existing };
  const { stdout: created } = await execFileAsync('herdr', ['workspace', 'create', '--session', session]);
  return { session, workspaceId: JSON.parse(created).result.workspace.workspace_id };
}

async function restartHerdrServer(session: string, timeoutMs = 10_000): Promise<void> {
  await execFileAsync('herdr', ['session', 'stop', session, '--json']);
  const child = spawn('herdr', ['--session', session], { stdio: 'ignore', detached: true });
  child.unref();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await getHerdrSession(session);
    if (info?.running) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`restartHerdrServer: session "${session}" did not come back within ${timeoutMs}ms`);
}

test('REAL herdr SERVER restart: in-flight work genuinely dies with it -- the group safely escalates rather than hanging or falsely completing', async () => {
  const { session, workspaceId } = await freshDedicatedSession('inflight-loss');
  const dir = mkdtempSync(join(tmpdir(), 'af-herdr-server-restart-loss-'));
  try {
    const dbPath = join(dir, 'run.db');
    const exchangeDir = join(dir, 'exchange');
    const runId = 'run-herdr-server-restart-loss';

    const journal = new Journal(dbPath);
    // A real, generous artificial delay -- long enough that stopping the
    // herdr server well before it elapses is unambiguous proof the work
    // was genuinely still in flight (not a race against a fast local
    // write), and long enough that the manifest could never land even if
    // the server restart somehow preserved SOMETHING (it doesn't -- this
    // is the actual point being proven).
    const runtime = new HerdrRuntime({
      groupKey: 'restart-loss-group',
      workspaceId,
      repoRoot: dir,
      exchangeDir,
      artificialDelaySecondsForTesting: 6,
      testOnly: { session },
    });
    const orchestrator = new Orchestrator(journal, runtime, new FakeCoordinator(), new FakeEvidenceCollector(), { mode: 'auto' });

    const agent = await runtime.spawnAgent('claude', { forceStandInForTesting: true });
    const nonce = { runId, stageId: 'A', turnId: 'round-1', role: 'builder' as const };
    const outcome = await orchestrator.dispatchTurn(nonce, agent.agentId, 'do the thing via real herdr, then the server dies mid-flight');
    assert.equal(outcome.status, 'dispatched');

    const beforeRestart = await runtime.checkNonceStatus(nonce);
    assert.equal(beforeRestart.manifest, null, 'sanity: still genuinely in flight before we kill the server');

    // The actual, real restart -- not a simulation of one.
    await restartHerdrServer(session);

    // A FRESH HerdrRuntime, exactly as a real daemon restart would
    // construct one -- this test intentionally does NOT reconnect the
    // old agent identity first, to prove the safety property holds even
    // for the simplest possible caller: just ask whether the turn ever
    // completes, on a runtime that has no in-memory memory of the old
    // pane at all.
    const freshRuntime = new HerdrRuntime({
      groupKey: 'restart-loss-group',
      workspaceId,
      repoRoot: dir,
      exchangeDir,
      testOnly: { session },
    });
    const freshOrchestrator = new Orchestrator(journal, freshRuntime, new FakeCoordinator(), new FakeEvidenceCollector(), { mode: 'auto' });

    // The turn was already durably 'dispatched' before the crash, so
    // recover() will NOT treat it as ambiguous -- it will wait, exactly
    // like the daemon-only-crash tests. The difference here is that the
    // work behind it is now genuinely, permanently gone (the server that
    // was running it no longer exists), so awaitManifest's own timeout is
    // what must eventually catch this -- proving the safety property
    // holds even when reconciliation itself cannot tell the difference
    // between "still working" and "the pane silently went idle."
    const result = await freshOrchestrator.awaitManifest(nonce, 3000, 50);
    assert.equal(result.status, 'timeout', 'the manifest can never arrive -- the process that would have written it no longer exists after the server restart');

    const recoverResult = await freshOrchestrator.resume(runId, 'A', { builder: agent.agentId, reviewer: agent.agentId });
    assert.equal(recoverResult.outcome, 'waiting_human', 'lost in-flight work escalates to a human rather than hanging forever or being silently treated as complete');
    assert.equal(journal.getTurn(nonce)!.status, 'dispatched', 'never falsely marked manifest_accepted for work that was actually lost');

    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await execFileAsync('herdr', ['session', 'stop', session, '--json']).catch(() => {});
    await execFileAsync('herdr', ['session', 'delete', session]).catch(() => {});
  }
});

test('REAL herdr SERVER restart: pane topology survives -- a reconnected agent in the SAME pane completes fresh work after the restart', async () => {
  const { session, workspaceId } = await freshDedicatedSession('reconnect');
  const dir = mkdtempSync(join(tmpdir(), 'af-herdr-server-restart-reconnect-'));
  try {
    const dbPath = join(dir, 'run.db');
    const exchangeDir = join(dir, 'exchange');
    const runId = 'run-herdr-server-restart-reconnect';

    const journal = new Journal(dbPath);
    const runtime = new HerdrRuntime({ groupKey: 'restart-reconnect-group', workspaceId, repoRoot: dir, exchangeDir, testOnly: { session } });

    const agent = await runtime.spawnAgent('claude', { forceStandInForTesting: true });
    const record = runtime.getAgentRecordForRegistry(agent.agentId);
    journal.recordAgent({ agentId: record.agentId, kind: record.kind, role: 'builder', paneId: record.paneId, workspaceId: record.workspaceId, real: record.real });

    // The actual, real restart.
    await restartHerdrServer(session);

    // A fresh runtime + reconnecting the durably-recorded agent identity
    // (via Journal.getAgent, exactly as GroupRunner does on daemon
    // restart) -- the SAME pane id, the SAME agentId, genuinely usable
    // for NEW work even though the server that hosted it is a completely
    // different process now.
    const freshRuntime = new HerdrRuntime({ groupKey: 'restart-reconnect-group', workspaceId, repoRoot: dir, exchangeDir, testOnly: { session } });
    const stored = journal.getAgent(record.agentId);
    assert.ok(stored, 'the agent registry survives the restart -- it is our own durable record, not herdr\'s');
    await freshRuntime.reconnectAgent({ agentId: stored!.agentId, kind: stored!.kind as 'claude' | 'codex', paneId: stored!.paneId, workspaceId: stored!.workspaceId, real: stored!.real });

    const freshOrchestrator = new Orchestrator(journal, freshRuntime, new FakeCoordinator(), new FakeEvidenceCollector(), { mode: 'auto' });
    const nonce = { runId, stageId: 'A', turnId: 'round-1', role: 'builder' as const };
    const outcome = await freshOrchestrator.dispatchTurn(nonce, agent.agentId, 'fresh work after the real herdr server restart');
    assert.equal(outcome.status, 'dispatched', 'the reconnected pane genuinely accepts new work');

    let status;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      status = await freshRuntime.checkNonceStatus(nonce);
      if (status.manifest) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(status?.manifest, 'the reconnected REAL pane actually completed the fresh turn post-restart');

    const evidence = new FakeEvidenceCollector();
    const coordinator = new FakeCoordinator();
    const freshOrchestrator2 = new Orchestrator(journal, freshRuntime, coordinator, evidence, { mode: 'auto' });
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });
    const result = await freshOrchestrator2.resume(runId, 'A', { builder: agent.agentId, reviewer: agent.agentId });
    assert.equal(result.outcome, 'complete', 'the group continues to full stage completion after a real herdr server restart, using the reconnected agent identity');

    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await execFileAsync('herdr', ['session', 'stop', session, '--json']).catch(() => {});
    await execFileAsync('herdr', ['session', 'delete', session]).catch(() => {});
  }
});
