// P1: "Persisted verdict consequences can be skipped after a crash."
//
// A verdict being durably recorded in the journal is NOT the same fact as
// its CONSEQUENCE having been applied. The previous resume() conflated the
// two: it treated "a verdict exists for the highest round" as proof that
// round was fully resolved, and jumped straight to round + 1 -- skipping
// past ever re-entering that round to actually apply what the verdict
// said. For a 'clean_audit'/'no_objection' verdict, whose consequence is
// markStageComplete(), that meant a crash between recordVerdict(...) and
// markStageComplete(...) would cause resume() to start a WHOLE EXTRA
// ROUND on a stage that was already mechanically done -- not a narrow
// theoretical race, a real, demonstrable bug reproduced directly below.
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

test('resume(): a clean_audit/no_objection verdict recorded but not yet applied (crash before markStageComplete) completes on resume WITHOUT starting an extra round', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-verdict-consequence-'));
  try {
    const dbPath = join(dir, 'run.db');
    const runtimeDir = join(dir, 'runtime');
    const runId = 'run-verdict-consequence';

    // Pre-crash instance: round 1's builder+reviewer turns complete, and
    // the verdict (clean_audit/no_objection) is recorded -- but the crash
    // happens in the EXACT gap this finding names: after recordVerdict,
    // before markStageComplete/clearWaitingHuman ever run.
    {
      const journal = new Journal(dbPath);
      const runtime = new FakeRuntime(runtimeDir);
      const builderNonce = { runId, stageId: 'A', turnId: 'round-1', role: 'builder' as const };
      const reviewerNonce = { runId, stageId: 'A', turnId: 'round-1', role: 'reviewer' as const };

      for (const nonce of [builderNonce, reviewerNonce]) {
        journal.createDispatchPending(nonce, 'do the thing');
        await runtime.prompt(nonce.role, 'do the thing', nonce);
        journal.markDispatched(nonce);
        const status = await runtime.checkNonceStatus(nonce);
        journal.acceptManifest(nonce, status.manifest!, status.manifest!.content_hash);
      }

      journal.recordVerdict(runId, 'A', 1, {
        context: 'clean_audit',
        decision: 'no_objection',
        reasons: ['reviewer CLEAN, all checks green'],
      });
      // Deliberately NOT calling markStageComplete/clearWaitingHuman --
      // this is the crash.
      journal.close();
    }

    // Post-crash instance.
    const journal = new Journal(dbPath);
    const runtime = new FakeRuntime(runtimeDir);
    const coordinator = new FakeCoordinator();
    const evidence = new FakeEvidenceCollector();
    const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, { mode: 'auto' });

    // Deliberately queue NOTHING on coordinator/evidence -- if resume()
    // regresses to the old behavior and tries to start round 2, calling
    // FakeEvidenceCollector.collect() or FakeCoordinator.round()/cleanAudit()
    // with an empty queue throws immediately, which fails this test loudly
    // rather than silently accepting the regression.
    const preResumePromptCalls = runtime.promptCallCount;

    const result = await orchestrator.resume(runId, 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'complete', 'the stage was ALREADY mechanically done -- resume must complete it, not start a new round');
    assert.equal(result.rounds, 1, 'still round 1 -- no extra round was dispatched');
    assert.equal(journal.isStageComplete(runId, 'A'), true, 'markStageComplete\'s consequence was applied on resume, even though it never ran before the crash');
    assert.equal(
      runtime.promptCallCount,
      preResumePromptCalls,
      'no additional prompt() calls at all -- proof no round-2 turns were ever dispatched'
    );

    // Round 2 must never have been journaled either.
    assert.equal(
      journal.getTurn({ runId, stageId: 'A', turnId: 'round-2', role: 'builder' }),
      null,
      'no round-2 turn exists in the journal -- resume did not even attempt to start a new round'
    );

    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resume(): an interrupt verdict recorded but not yet applied (crash before setSteerNote) still delivers the note on resume', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-verdict-consequence-interrupt-'));
  try {
    const dbPath = join(dir, 'run.db');
    const runtimeDir = join(dir, 'runtime');
    const runId = 'run-verdict-consequence-interrupt';

    {
      const journal = new Journal(dbPath);
      const runtime = new FakeRuntime(runtimeDir);
      const builderNonce = { runId, stageId: 'A', turnId: 'round-1', role: 'builder' as const };
      const reviewerNonce = { runId, stageId: 'A', turnId: 'round-1', role: 'reviewer' as const };

      for (const nonce of [builderNonce, reviewerNonce]) {
        journal.createDispatchPending(nonce, 'do the thing');
        await runtime.prompt(nonce.role, 'do the thing', nonce);
        journal.markDispatched(nonce);
        const status = await runtime.checkNonceStatus(nonce);
        journal.acceptManifest(nonce, status.manifest!, status.manifest!.content_hash);
      }

      journal.recordVerdict(runId, 'A', 1, {
        context: 'round',
        decision: 'interrupt',
        reasons: ['scope drifted into naming bikeshedding'],
        rubric_scores: {},
      });
      // Deliberately NOT calling setSteerNote -- crash happens before the
      // verdict's consequence (writing the durable steer row) ever runs.
      journal.close();
    }

    const journal = new Journal(dbPath);
    const runtime = new FakeRuntime(runtimeDir);
    const coordinator = new FakeCoordinator();
    const evidence = new FakeEvidenceCollector();
    const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, {  maxRounds: 3, mode: 'auto' });

    evidence.queueEvidence({
      reviewerDecision: 'CLEAN',
      verificationExitCodes: [0],
      findings: [],
      severityThreshold: 'high',
      pathsTouched: ['src/x.ts'],
      allowedPaths: ['src/'],
      reviewerMutatedTree: false,
    });
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });

    const result = await orchestrator.resume(runId, 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'complete');
    assert.equal(result.rounds, 2, 'resume re-derived the interrupt\'s consequence and correctly proceeded through round 2');

    const builderRound2 = journal.getTurn({ runId, stageId: 'A', turnId: 'round-2', role: 'builder' });
    assert.match(
      builderRound2!.prompt,
      /scope drifted into naming bikeshedding/,
      'the note, re-derived from the durably-recorded verdict\'s own reasons, still reached round 2 even though setSteerNote itself never ran before the crash'
    );

    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
