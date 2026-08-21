// Real SIGKILL tests around the four approval-integrity boundaries named
// explicitly in the review round: approval -> dispatch, approval -> next
// round, approval -> next milestone, and stage completion -> temporary
// cadence reversion. Each spawns a genuine child process
// (test/fixtures/approval-crash-child.ts) that durably records an
// approval (or a stage completion, for the reversion case) and is then
// actually SIGKILLed BEFORE the corresponding action ever becomes
// durable -- exactly the crash window the P1 fixes closed. A regression
// back to the old design (delete-before-durable, or a one-shot reversion
// side effect) would make these tests either re-ask for an approval that
// was already granted, or fail to revert cadence, respectively.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Journal } from '../src/journal/Journal.js';
import { FakeRuntime } from '../src/runtime/FakeRuntime.js';
import { FakeCoordinator } from '../src/coordinator/FakeCoordinator.js';
import { FakeEvidenceCollector } from '../src/evidence/FakeEvidenceCollector.js';
import { Orchestrator, type StageSpec } from '../src/orchestrator/Orchestrator.js';
import type { StageEvidence } from '../src/evidence/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CHILD_SCRIPT = join(__dirname, 'fixtures', 'approval-crash-child.js');
const AGENTS = { builder: 'builder-1', reviewer: 'reviewer-1' };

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

async function runAndKill(dbPath: string, runtimeDir: string, readyPath: string, scenario: string, runId: string): Promise<void> {
  const child = spawn(process.execPath, [CHILD_SCRIPT, dbPath, runtimeDir, readyPath, scenario, runId], { stdio: 'ignore' });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const ready = await pollForFile(readyPath, 5000);
  assert.ok(ready, `approval-crash-child for scenario "${scenario}" must confirm it reached the step before we can kill it meaningfully`);
  child.kill('SIGKILL');
  await exited;
}

test('SIGKILL between "approval recorded" and the dispatch it authorizes: resume() dispatches WITHOUT re-asking for approval', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-approval-sigkill-a-'));
  try {
    const dbPath = join(dir, 'run.db');
    const runtimeDir = join(dir, 'runtime');
    const runId = 'run-approval-dispatch';

    await runAndKill(dbPath, runtimeDir, join(dir, 'ready'), 'approval-to-dispatch', runId);

    const journal = new Journal(dbPath);
    const runtime = new FakeRuntime(runtimeDir);
    const coordinator = new FakeCoordinator();
    const evidence = new FakeEvidenceCollector();
    const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, { mode: 'auto' });

    assert.equal(journal.getTurn({ runId, stageId: 'A', turnId: 'round-1', role: 'builder' }), null, 'sanity: the child never actually dispatched');
    assert.equal(runtime.promptCallCount, 0);

    const result = await orchestrator.resume(runId, 'A', AGENTS);

    assert.equal(result.outcome, 'pending_approval', 'the reviewer has its OWN, never-approved turn gate next -- cadence is still "turn"');
    assert.equal(result.gate?.kind, 'turn');
    assert.equal((result.gate?.detail as any).role, 'reviewer', 'the builder was silently dispatched using the durable approval -- it did not re-block');
    assert.equal(runtime.promptCallCount, 1, 'exactly one dispatch -- the builder -- happened automatically, using the pre-crash approval');
    assert.equal(
      journal.getTurn({ runId, stageId: 'A', turnId: 'round-1', role: 'builder' })!.status,
      'manifest_accepted',
      'the builder turn actually completed, not just got journaled as pending'
    );

    // Finish the stage to confirm nothing else is broken.
    orchestrator.approve(runId, result.gate!.signature);
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });
    const final = await orchestrator.resume(runId, 'A', AGENTS);
    assert.equal(final.outcome, 'complete');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SIGKILL between "round-gate approval recorded" and round 2 starting: resume() proceeds to round 2 WITHOUT re-asking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-approval-sigkill-b-'));
  try {
    const dbPath = join(dir, 'run.db');
    const runtimeDir = join(dir, 'runtime');
    const runId = 'run-approval-round';

    await runAndKill(dbPath, runtimeDir, join(dir, 'ready'), 'approval-to-round', runId);

    const journal = new Journal(dbPath);
    const runtime = new FakeRuntime(runtimeDir);
    const coordinator = new FakeCoordinator();
    const evidence = new FakeEvidenceCollector();
    const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, {  maxRounds: 5, mode: 'auto' });

    const promptsBefore = runtime.promptCallCount;
    assert.equal(
      journal.getTurn({ runId, stageId: 'A', turnId: 'round-2', role: 'builder' }),
      null,
      'sanity: round 2 never started before the crash'
    );

    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean in round 2'] });

    const result = await orchestrator.resume(runId, 'A', AGENTS);

    assert.equal(result.outcome, 'complete', 'round 2 ran and completed the stage, entirely automatically -- no re-ask for the round gate');
    assert.equal(result.rounds, 2);
    assert.equal(runtime.promptCallCount, promptsBefore + 2, 'exactly round 2\'s builder+reviewer dispatched -- nothing duplicated from round 1');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SIGKILL between "milestone-gate approval recorded" and stage B starting: resumeMilestones() proceeds WITHOUT re-asking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-approval-sigkill-c-'));
  try {
    const dbPath = join(dir, 'run.db');
    const runtimeDir = join(dir, 'runtime');
    const runId = 'run-approval-milestone';

    await runAndKill(dbPath, runtimeDir, join(dir, 'ready'), 'approval-to-milestone', runId);

    const journal = new Journal(dbPath);
    const runtime = new FakeRuntime(runtimeDir);
    const coordinator = new FakeCoordinator();
    const evidence = new FakeEvidenceCollector();
    const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, { mode: 'auto' });
    const stages: StageSpec[] = [
      { stageId: 'A', agents: AGENTS },
      { stageId: 'B', agents: AGENTS },
    ];

    assert.equal(journal.isStageComplete(runId, 'A'), true, 'sanity: stage A was already complete before the crash');
    assert.equal(journal.getTurn({ runId, stageId: 'B', turnId: 'round-1', role: 'builder' }), null, 'sanity: stage B never started');

    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['B clean'] });

    const result = await orchestrator.resumeMilestones(runId, stages);

    assert.equal(result.outcome, 'complete', 'stage B ran and completed entirely automatically -- no re-ask for the milestone gate');
    assert.equal(journal.isStageComplete(runId, 'B'), true);
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SIGKILL the instant stage A completes (before any reversion logic could run): resumeMilestones() still reverts cadence for stage B', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-approval-sigkill-d-'));
  try {
    const dbPath = join(dir, 'run.db');
    const runtimeDir = join(dir, 'runtime');
    const runId = 'run-approval-revert';

    await runAndKill(dbPath, runtimeDir, join(dir, 'ready'), 'cadence-revert', runId);

    const journal = new Journal(dbPath);
    const runtime = new FakeRuntime(runtimeDir);
    const coordinator = new FakeCoordinator();
    const evidence = new FakeEvidenceCollector();
    const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, { mode: 'auto' });
    const stages: StageSpec[] = [
      { stageId: 'A', agents: AGENTS },
      { stageId: 'B', agents: AGENTS },
    ];

    assert.equal(journal.isStageComplete(runId, 'A'), true, 'sanity: stage A completed right before the crash');
    assert.equal(orchestrator.getCadence(runId).cadence, 'turn', 'sanity: the OLD buggy design would have left this stuck at "turn" forever');
    assert.equal(orchestrator.getCadence(runId).revertAtStageId, 'A');

    // The milestone gate is unconditional regardless of cadence -- approve it first.
    const gated = await orchestrator.resumeMilestones(runId, stages);
    assert.equal(gated.outcome, 'pending_approval');
    assert.equal(gated.gate?.kind, 'milestone');
    orchestrator.approve(runId, gated.gate!.signature);

    assert.equal(orchestrator.getCadence(runId).cadence, 'milestone', 'cadence reverted the moment reconcileCadenceReversion ran, before stage B was even reached');

    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['B clean'] });

    const result = await orchestrator.resumeMilestones(runId, stages);

    assert.equal(
      result.outcome,
      'complete',
      'stage B ran straight through with NO turn-level gating -- if reversion had been lost (the old bug), this would come back pending_approval/turn instead'
    );
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
