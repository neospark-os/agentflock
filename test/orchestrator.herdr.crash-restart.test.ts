// PR2: the real herdr crash/restart reconciliation matrix -- a genuine
// child process, driving a REAL HerdrRuntime (not FakeRuntime) against the
// shared dedicated herdr session, is actually SIGKILLed mid-dispatch. The
// herdr pane itself is a separate process tree the herdr SERVER owns, not
// this test's child -- it keeps running (and, once its artificial delay
// elapses, keeps writing its manifest) regardless of the orchestrating
// process dying. This is what plan §1 promises ("herdr keeps agent
// terminals alive across a disconnect") proven against the real binary,
// not asserted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Journal } from '../src/journal/Journal.js';
import { HerdrRuntime } from '../src/runtime/HerdrRuntime.js';
import { FakeCoordinator } from '../src/coordinator/FakeCoordinator.js';
import { FakeEvidenceCollector } from '../src/evidence/FakeEvidenceCollector.js';
import { Orchestrator } from '../src/orchestrator/Orchestrator.js';
import { ensureTestSession, getOrCreateWorkspace, TEST_SESSION, TEST_GROUP_KEY } from './helpers/herdrTestSession.js';
import type { StageEvidence } from '../src/evidence/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CHILD_SCRIPT = join(__dirname, 'fixtures', 'herdr-crash-child.js');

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

async function pollForFile(path: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return existsSync(path);
}

async function runAndKillChild(args: {
  dbPath: string;
  exchangeDir: string;
  repoRoot: string;
  readyPath: string;
  scenario: string;
  workspaceId: string;
  runId: string;
  delaySeconds: number;
}): Promise<void> {
  const child = spawn(
    process.execPath,
    [
      CHILD_SCRIPT,
      args.dbPath,
      args.exchangeDir,
      args.repoRoot,
      args.readyPath,
      args.scenario,
      TEST_SESSION,
      args.workspaceId,
      args.runId,
      String(args.delaySeconds),
    ],
    { stdio: 'ignore' }
  );
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const ready = await pollForFile(args.readyPath, 8000);
  assert.ok(ready, `herdr-crash-child for scenario "${args.scenario}" must confirm it reached the step before we can kill it meaningfully`);
  child.kill('SIGKILL');
  await exited;
}

test('REAL herdr crash/restart: ambiguous dispatch (crash before the prompt was ever sent) escalates to WAITING_HUMAN, never guesses', async () => {
  await ensureTestSession();
  const workspaceId = await getOrCreateWorkspace();
  const dir = mkdtempSync(join(tmpdir(), 'af-herdr-crash-ambiguous-'));
  try {
    const dbPath = join(dir, 'run.db');
    const exchangeDir = join(dir, 'exchange');
    const runId = 'run-herdr-crash-ambiguous';

    await runAndKillChild({ dbPath, exchangeDir, repoRoot: dir, readyPath: join(dir, 'ready'), scenario: 'ambiguous-dispatch', workspaceId, runId, delaySeconds: 0 });

    const journal = new Journal(dbPath);
    const runtime = new HerdrRuntime({ groupKey: TEST_GROUP_KEY, workspaceId, repoRoot: dir, exchangeDir, testOnly: { session: TEST_SESSION } });
    const orchestrator = new Orchestrator(journal, runtime, new FakeCoordinator(), new FakeEvidenceCollector(), { mode: 'auto' });

    await orchestrator.recover(runId);

    const reason = journal.getWaitingHuman(runId, 'A');
    assert.ok(reason, 'a genuinely ambiguous dispatch (no herdr record at all) must escalate, not guess');
    assert.match(reason ?? '', /cannot tell if the prompt was actually sent/);
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('REAL herdr crash/restart: dispatched + genuinely in-flight -- resume() waits (no duplicate dispatch), then completes once the REAL pane\'s delayed manifest lands', async () => {
  await ensureTestSession();
  const workspaceId = await getOrCreateWorkspace();
  const dir = mkdtempSync(join(tmpdir(), 'af-herdr-crash-inflight-'));
  try {
    const dbPath = join(dir, 'run.db');
    const exchangeDir = join(dir, 'exchange');
    const runId = 'run-herdr-crash-inflight';

    // The child's herdr pane starts a 2-second-delayed publish command,
    // then the child itself is SIGKILLed almost immediately after -- the
    // manifest has NOT landed yet at kill time (confirmed below), so this
    // genuinely exercises "crashed while real work was still in flight,"
    // not a race that happens to always resolve one way.
    await runAndKillChild({ dbPath, exchangeDir, repoRoot: dir, readyPath: join(dir, 'ready'), scenario: 'dispatched-in-flight', workspaceId, runId, delaySeconds: 2 });

    const journal = new Journal(dbPath);
    const runtime = new HerdrRuntime({ groupKey: TEST_GROUP_KEY, workspaceId, repoRoot: dir, exchangeDir, testOnly: { session: TEST_SESSION } });
    const coordinator = new FakeCoordinator();
    const evidence = new FakeEvidenceCollector();
    const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, { mode: 'auto' });

    const builderNonce = { runId, stageId: 'A', turnId: 'round-1', role: 'builder' as const };
    const preRecoverStatus = await runtime.checkNonceStatus(builderNonce);
    assert.equal(preRecoverStatus.manifest, null, 'sanity: the real pane genuinely had not finished yet at the moment we killed the child');

    await orchestrator.recover(runId);
    assert.equal(journal.getTurn(builderNonce)!.status, 'dispatched', 'still legitimately in flight -- not ambiguous, since the dispatch itself completed durably before the crash');
    assert.equal(journal.getWaitingHuman(runId, 'A'), null, 'waiting for a REAL pane that has not finished yet is not itself an error');

    // A fresh reviewer agent for the round to actually complete with --
    // the builder's own (now-stale, process-local) agentId is never
    // needed again, since its turn is already durably dispatched and
    // ensureTurnComplete will only ever await it, never re-dispatch it.
    const reviewerAgent = await runtime.spawnAgent('claude', { forceStandInForTesting: true });

    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });

    const result = await orchestrator.resume(runId, 'A', { builder: 'unused-stale-agent-id', reviewer: reviewerAgent.agentId });

    assert.equal(result.outcome, 'complete', 'resume() waited for the REAL pane\'s delayed manifest, then drove the whole stage to completion');
    assert.equal(result.rounds, 1);
    assert.equal(journal.getTurn(builderNonce)!.status, 'manifest_accepted', 'the builder turn is now resolved from the manifest the real (surviving) pane eventually wrote');

    const reviewerTurn = journal.getTurn({ runId, stageId: 'A', turnId: 'round-1', role: 'reviewer' });
    assert.ok(reviewerTurn, 'the reviewer was freshly dispatched (via the NEW agent spawned after restart) once the builder resolved');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('REAL herdr crash/restart: prompt genuinely accepted by herdr, but the crash lands BEFORE the journal\'s own "dispatched" write -- recover() must not treat this as ambiguous', async () => {
  // This is the exact window a review named explicitly: dispatchTurn's own
  // two steps (journal dispatch_pending -> runtime.prompt -> journal
  // markDispatched) are NOT atomic with each other, so there is a real gap
  // between "herdr confirms" and "the journal knows." Before the
  // dispatch-receipt fix (HerdrRuntime.checkNonceStatus), promptReceived
  // was defined as "a manifest exists" -- which in this exact window is
  // essentially always false (the manifest takes real time to appear
  // after acceptance), so recover() could never actually confirm receipt
  // here and would always escalate needlessly. The child reproduces this
  // precisely by calling runtime.prompt() directly (never
  // orchestrator.dispatchTurn, and never journal.markDispatched) before
  // crashing.
  await ensureTestSession();
  const workspaceId = await getOrCreateWorkspace();
  const dir = mkdtempSync(join(tmpdir(), 'af-herdr-crash-accepted-'));
  try {
    const dbPath = join(dir, 'run.db');
    const exchangeDir = join(dir, 'exchange');
    const runId = 'run-herdr-crash-accepted';

    // A real, nonzero delay before the pane's publish-cli step -- without
    // it, this test's assertions would be racing whether the manifest ALSO
    // happens to land before we check, which (being a genuinely fast
    // local Node invocation) it often does, making "dispatched, not yet
    // manifest_accepted" flaky rather than a real proof of THIS window
    // specifically. The delay keeps the manifest from existing yet while
    // still exercising the exact accepted-but-not-journaled gap.
    await runAndKillChild({
      dbPath,
      exchangeDir,
      repoRoot: dir,
      readyPath: join(dir, 'ready'),
      scenario: 'accepted-not-journaled',
      workspaceId,
      runId,
      delaySeconds: 3,
    });

    const journal = new Journal(dbPath);
    const builderNonce = { runId, stageId: 'A', turnId: 'round-1', role: 'builder' as const };
    assert.equal(journal.getTurn(builderNonce)!.status, 'dispatch_pending', 'sanity: the child genuinely never reached markDispatched before the crash');

    const runtime = new HerdrRuntime({ groupKey: TEST_GROUP_KEY, workspaceId, repoRoot: dir, exchangeDir, testOnly: { session: TEST_SESSION } });
    // The receipt is written by the REAL pane's own command execution,
    // asynchronously relative to when `herdr pane run` merely SUBMITTED
    // it -- the child signals "ready to be killed" the instant
    // runtime.prompt() returns (proving the crash landed right at the
    // target window), which can be microseconds before the pane has
    // actually run its first statement. Poll briefly for the same reason
    // every other real-timing assertion in this suite does (real
    // asynchronous herdr execution, not a synchronous Node-side write).
    let status;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      status = await runtime.checkNonceStatus(builderNonce);
      if (status.promptReceived) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(status?.promptReceived, true, 'the dispatch-receipt file (written by the pane itself, independent of the journal) proves herdr genuinely received this prompt');

    const orchestrator = new Orchestrator(journal, runtime, new FakeCoordinator(), new FakeEvidenceCollector(), { mode: 'auto' });
    await orchestrator.recover(runId);

    assert.equal(journal.getWaitingHuman(runId, 'A'), null, 'a genuinely received prompt must NOT be treated as an unresolvable ambiguity');
    assert.equal(journal.getTurn(builderNonce)!.status, 'dispatched', 'recover() catches the journal up to what actually happened, from dispatch_pending to dispatched');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
