// Requirement: durable steer survives a crash and reaches BOTH agents
// exactly once. An in-memory-only steer note (PR1's first pass) is lost
// the instant the process dies between "coordinator said interrupt" and
// "both agents' next prompts were composed" -- this suite proves the
// journal-backed version survives exactly that gap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/journal/Journal.js';
import { FakeRuntime } from '../src/runtime/FakeRuntime.js';
import { FakeCoordinator } from '../src/coordinator/FakeCoordinator.js';
import { FakeEvidenceCollector } from '../src/evidence/FakeEvidenceCollector.js';
import { Orchestrator } from '../src/orchestrator/Orchestrator.js';
import type { StageEvidence } from '../src/evidence/types.js';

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

test('durable steer: reaches both round-2 agents\' prompts, and is cleared exactly once completion is reached', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-steer-'));
  try {
    const journal = new Journal(join(dir, 'run.db'));
    const runtime = new FakeRuntime(join(dir, 'runtime'));
    const coordinator = new FakeCoordinator();
    const evidence = new FakeEvidenceCollector();
    const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, {  maxRounds: 3, mode: 'auto' });

    evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
    coordinator.queueRound({ context: 'round', decision: 'interrupt', reasons: ['focus on the ledger, not naming'], rubric_scores: {} });
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean after the steer'] });

    const result = await orchestrator.runStage('run-steer', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });
    assert.equal(result.outcome, 'complete');
    assert.equal(result.rounds, 2);

    const builderRound2 = journal.getTurn({ runId: 'run-steer', stageId: 'A', turnId: 'round-2', role: 'builder' });
    const reviewerRound2 = journal.getTurn({ runId: 'run-steer', stageId: 'A', turnId: 'round-2', role: 'reviewer' });
    assert.match(builderRound2!.prompt, /focus on the ledger, not naming/, 'the steer note reached the builder\'s round-2 prompt');
    assert.match(reviewerRound2!.prompt, /focus on the ledger, not naming/, 'the steer note reached the reviewer\'s round-2 prompt too, not just the builder');

    const builderRound1 = journal.getTurn({ runId: 'run-steer', stageId: 'A', turnId: 'round-1', role: 'builder' });
    assert.doesNotMatch(builderRound1!.prompt, /focus on the ledger/, 'round 1 predates the interrupt decision, so it must not already contain the note');

    assert.equal(journal.getSteerNote('run-steer', 'A'), null, 'the durable steer row is cleared once delivered to both agents');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('durable steer: survives a crash between the interrupt verdict and round 2 ever being dispatched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-steer-crash-'));
  try {
    const dbPath = join(dir, 'run.db');
    const runtimeDir = join(dir, 'runtime');

    // Pre-crash instance: round 1 completes and the coordinator decides to
    // interrupt. Simulate the crash happening the INSTANT after that
    // verdict+steer note are journaled -- before round 2's builder/reviewer
    // turns are ever dispatched. We drive this directly (rather than via
    // runStage, which wouldn't give us a hook to interrupt mid-flight) by
    // journaling exactly the state driveStage itself would have produced
    // at that point.
    {
      const journal = new Journal(dbPath);
      const runtime = new FakeRuntime(runtimeDir);
      const builderNonce = { runId: 'run-steer-crash', stageId: 'A', turnId: 'round-1', role: 'builder' as const };
      const reviewerNonce = { runId: 'run-steer-crash', stageId: 'A', turnId: 'round-1', role: 'reviewer' as const };
      journal.createDispatchPending(builderNonce, 'nonce: {}\n[builder turn]');
      await runtime.prompt('builder-1', 'nonce: {}\n[builder turn]', builderNonce);
      journal.markDispatched(builderNonce);
      const builderStatus = await runtime.checkNonceStatus(builderNonce);
      journal.acceptManifest(builderNonce, builderStatus.manifest!, builderStatus.manifest!.content_hash);

      journal.createDispatchPending(reviewerNonce, 'nonce: {}\n[reviewer turn]');
      await runtime.prompt('reviewer-1', 'nonce: {}\n[reviewer turn]', reviewerNonce);
      journal.markDispatched(reviewerNonce);
      const reviewerStatus = await runtime.checkNonceStatus(reviewerNonce);
      journal.acceptManifest(reviewerNonce, reviewerStatus.manifest!, reviewerStatus.manifest!.content_hash);

      journal.recordVerdict('run-steer-crash', 'A', 1, {
        context: 'round',
        decision: 'interrupt',
        reasons: ['scope drifted into naming bikeshedding'],
        rubric_scores: {},
      });
      journal.setSteerNote('run-steer-crash', 'A', '[coordinator steer] scope drifted into naming bikeshedding');
      journal.close(); // crash: round 2 was never even started
    }

    // Post-crash instance: a fresh Orchestrator, resuming.
    const journal = new Journal(dbPath);
    const runtime = new FakeRuntime(runtimeDir);
    const coordinator = new FakeCoordinator();
    const evidence = new FakeEvidenceCollector();
    const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, {  maxRounds: 3, mode: 'auto' });

    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });

    const result = await orchestrator.resume('run-steer-crash', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'complete', 'resume() drives the stage all the way to completion, not just to reconciled rows');
    assert.equal(result.rounds, 2, 'resumed at round 2, exactly where the crash left off, not restarted from round 1');

    const builderRound2 = journal.getTurn({ runId: 'run-steer-crash', stageId: 'A', turnId: 'round-2', role: 'builder' });
    const reviewerRound2 = journal.getTurn({ runId: 'run-steer-crash', stageId: 'A', turnId: 'round-2', role: 'reviewer' });
    assert.match(builderRound2!.prompt, /scope drifted into naming bikeshedding/, 'the pre-crash steer note survived and reached the builder after resume');
    assert.match(reviewerRound2!.prompt, /scope drifted into naming bikeshedding/, 'and reached the reviewer too -- both agents, exactly once');
    assert.equal(journal.getSteerNote('run-steer-crash', 'A'), null, 'cleared after delivery, not left dangling for a future round to accidentally reuse');

    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('human steer entered after a completed round targets both roles next turns and is not cleared by replaying the old round', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-human-steer-replay-'));
  try {
    const journal = new Journal(join(dir, 'run.db'));
    const runtime = new FakeRuntime(join(dir, 'runtime'));
    for (const role of ['builder', 'reviewer'] as const) {
      const nonce = { runId: 'run-human-steer', stageId: 'A', turnId: 'round-1', role };
      const prompt = `old round without the later steer\nnonce: {}\n[${role} turn]`;
      journal.createDispatchPending(nonce, prompt);
      await runtime.prompt(`${role}-1`, prompt, nonce);
      journal.markDispatched(nonce);
      const status = await runtime.checkNonceStatus(nonce);
      journal.acceptManifest(nonce, status.manifest!, status.manifest!.content_hash);
    }
    journal.recordVerdict('run-human-steer', 'A', 1, {
      context: 'round',
      decision: 'continue',
      reasons: ['continue'],
      rubric_scores: {},
    });

    journal.setSteerNote('run-human-steer', 'A', 'human steer after round one');
    assert.deepEqual(journal.getSteerNoteState('run-human-steer', 'A'), {
      note: 'human steer after round one',
      builderTargetTurnId: 'round-2',
      reviewerTargetTurnId: 'round-2',
    });

    const coordinator = new FakeCoordinator();
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });
    const evidence = new FakeEvidenceCollector();
    evidence.queueEvidence(cleanEvidence());
    const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, { maxRounds: 2, mode: 'auto' });
    const result = await orchestrator.resume('run-human-steer', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'complete');
    for (const role of ['builder', 'reviewer'] as const) {
      assert.doesNotMatch(journal.getTurn({ runId: 'run-human-steer', stageId: 'A', turnId: 'round-1', role })!.prompt, /human steer/);
      assert.match(journal.getTurn({ runId: 'run-human-steer', stageId: 'A', turnId: 'round-2', role })!.prompt, /human steer after round one/);
    }
    assert.equal(journal.getSteerNote('run-human-steer', 'A'), null);
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
