import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Journal } from '../src/journal/Journal.js';
import { FakeRuntime } from '../src/runtime/FakeRuntime.js';
import { FakeCoordinator } from '../src/coordinator/FakeCoordinator.js';
import { FakeEvidenceCollector } from '../src/evidence/FakeEvidenceCollector.js';
import { Orchestrator } from '../src/orchestrator/Orchestrator.js';

function withJournal(fn: (journal: Journal, dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'af-run-lifecycle-'));
  const journal = new Journal(join(dir, 'journal.sqlite'));
  return Promise.resolve(fn(journal, dir)).finally(() => {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
}

test('run lifecycle: admission is idempotent and attempts are independent from logical rounds', async () => {
  await withJournal((journal) => {
    journal.admitRun('run-1');
    journal.admitRun('run-1');
    assert.equal(journal.getLifecycleEvents('run-1').filter((event) => event.eventType === 'run_accepted').length, 1);

    const first = journal.beginRunAttempt('run-1');
    journal.finishRunAttempt('run-1', first.id, 'pending_approval', { stageId: 'A' });
    assert.equal(journal.getRunState('run-1')?.status, 'pending_approval');

    const second = journal.beginRunAttempt('run-1');
    journal.finishRunAttempt('run-1', second.id, 'completed', { stageId: 'B' });

    const attempts = journal.listRunAttempts('run-1');
    assert.deepEqual(
      attempts.map((attempt) => ({ index: attempt.attemptIndex, status: attempt.status })),
      [
        { index: 1, status: 'completed' },
        { index: 2, status: 'completed' },
      ]
    );
    assert.equal(journal.getRunState('run-1')?.status, 'completed');
    assert.deepEqual(
      journal.getLifecycleEvents('run-1').filter((event) => event.eventType === 'run_settled').map((event) => event.detail.outcome),
      ['completed']
    );
    assert.throws(() => journal.beginRunAttempt('run-1'), /already terminal/);
  });
});

test('operational lifecycle events follow durable stage, turn, verification, verdict, and completion facts', async () => {
  await withJournal((journal) => {
    const nonce = { runId: 'run-events', stageId: 'A', turnId: 'round-1', role: 'builder' as const };
    const manifest = {
      run_id: nonce.runId,
      stage_id: nonce.stageId,
      turn_id: nonce.turnId,
      role: nonce.role,
      content_hash: 'content-hash',
      schema_version: 1,
    };

    journal.admitRun(nonce.runId);
    journal.createDispatchPending(nonce, 'build the stage');
    journal.markDispatched(nonce);
    assert.deepEqual(journal.acceptManifest(nonce, manifest, manifest.content_hash), { accepted: true, alreadyAccepted: false });
    assert.deepEqual(journal.acceptManifest(nonce, manifest, manifest.content_hash), { accepted: false, alreadyAccepted: true });
    journal.recordVerificationFinished(nonce.runId, nonce.stageId, 1, [0, 1]);
    journal.recordVerdict(nonce.runId, nonce.stageId, 1, {
      context: 'round',
      decision: 'continue',
      reasons: ['verification still failing'],
      rubric_scores: { progress: 0.5 },
    });
    journal.markStageComplete(nonce.runId, nonce.stageId);
    journal.markStageComplete(nonce.runId, nonce.stageId);

    const operational = journal.getLifecycleEvents(nonce.runId).filter((event) => event.eventType !== 'run_accepted');
    assert.deepEqual(
      operational.map((event) => event.eventType),
      [
        'stage_started',
        'turn_dispatch_pending',
        'turn_dispatched',
        'turn_manifest_accepted',
        'verification_finished',
        'coordinator_verdict_recorded',
        'stage_completed',
      ]
    );
    assert.equal(operational.filter((event) => event.eventType === 'turn_manifest_accepted').length, 1, 'manifest replay emits no duplicate event');
    assert.equal(operational.filter((event) => event.eventType === 'stage_completed').length, 1, 'idempotent completion emits no duplicate event');
    assert.deepEqual(operational.find((event) => event.eventType === 'verification_finished')?.detail, {
      roundIndex: 1,
      exitCodes: [0, 1],
      passed: false,
    });
  });
});

test('operational event and the durable mutation it describes commit or roll back together', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-event-atomicity-'));
  const dbPath = join(dir, 'journal.sqlite');
  const journal = new Journal(dbPath);
  const injector = new DatabaseSync(dbPath);
  try {
    injector.exec(`
      CREATE TRIGGER reject_pending_event
      BEFORE INSERT ON lifecycle_events
      WHEN NEW.event_type = 'turn_dispatch_pending'
      BEGIN
        SELECT RAISE(ABORT, 'injected lifecycle event failure');
      END;
    `);
    const nonce = { runId: 'run-atomic', stageId: 'A', turnId: 'round-1', role: 'builder' as const };
    assert.throws(() => journal.createDispatchPending(nonce, 'must roll back'), /injected lifecycle event failure/);
    assert.equal(journal.getTurn(nonce), null, 'a turn cannot survive when its factual event failed to commit');
    assert.deepEqual(journal.getLifecycleEvents(nonce.runId), [], 'the stage-start event in the same transaction also rolled back');
  } finally {
    injector.close();
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run lifecycle: abort intent is durable, idempotent, terminal, and prevents another attempt', async () => {
  await withJournal((journal) => {
    assert.throws(() => journal.requestRunAbort('never-admitted', 'bad target'), /unknown run/);
    assert.equal(journal.getRunState('never-admitted'), null);
    journal.admitRun('run-abort');
    const attempt = journal.beginRunAttempt('run-abort');
    journal.requestRunAbort('run-abort', 'operator stopped it');
    journal.requestRunAbort('run-abort', 'identical retry');
    assert.equal(journal.isRunAbortRequested('run-abort'), true);
    assert.equal(journal.getLifecycleEvents('run-abort').filter((event) => event.eventType === 'abort_requested').length, 1);

    journal.settleRunAborted('run-abort', 'operator stopped it');
    journal.settleRunAborted('run-abort', 'idempotent retry');
    assert.equal(journal.getRunState('run-abort')?.status, 'aborted');
    assert.equal(journal.listRunAttempts('run-abort').find((row) => row.id === attempt.id)?.status, 'aborted');
    assert.equal(journal.getLifecycleEvents('run-abort').filter((event) => event.eventType === 'run_settled').length, 1);
    assert.throws(() => journal.beginRunAttempt('run-abort'), /durable abort request|already terminal/);
  });
});

test('run lifecycle: restart closes a stale running attempt as unknown and gated states are not auto-resumable', async () => {
  await withJournal((journal) => {
    const stale = journal.beginRunAttempt('run-crashed');
    assert.equal(stale.status, 'running');
    assert.throws(() => journal.beginRunAttempt('run-crashed'), /already has an active drive attempt/);
    assert.equal(journal.reconcileInterruptedAttempts(), 1);
    const replacement = journal.beginRunAttempt('run-crashed');
    assert.equal(replacement.attemptIndex, 2);
    assert.equal(journal.listRunAttempts('run-crashed')[0]?.status, 'unknown_outcome');
    assert.equal(journal.getLifecycleEvents('run-crashed').some((event) => event.eventType === 'unknown_outcome'), true);

    journal.finishRunAttempt('run-crashed', replacement.id, 'pending_approval', { stageId: 'A' });
    assert.deepEqual(journal.listAutoResumableRunIds(), []);
    assert.deepEqual(journal.listNonTerminalRunIds(), ['run-crashed']);
  });
});

test('orchestrator observes a durable abort while awaiting a manifest and dispatches no reviewer turn', async () => {
  await withJournal(async (journal, dir) => {
    const runtime = new FakeRuntime(join(dir, 'runtime'));
    runtime.autoRespondManifests = false;
    const builder = await runtime.spawnAgent('claude', {});
    const reviewer = await runtime.spawnAgent('codex', {});
    const orchestrator = new Orchestrator(journal, runtime, new FakeCoordinator(), new FakeEvidenceCollector(), {
      mode: 'shadow',
      maxRounds: 2,
    });

    const run = orchestrator.runStage('run-live-abort', 'A', { builder: builder.agentId, reviewer: reviewer.agentId });
    await new Promise((resolve) => setTimeout(resolve, 30));
    journal.requestRunAbort('run-live-abort', 'stop now');
    const result = await run;

    assert.equal(result.outcome, 'aborted');
    assert.equal(journal.listTurnsForStage('run-live-abort', 'A').length, 1, 'the reviewer was never dispatched after abort intent became durable');
  });
});
