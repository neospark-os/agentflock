// Child process for real SIGKILL tests around the four approval-integrity
// boundaries the review round asked for: approval -> dispatch, approval ->
// next round, approval -> next milestone, and stage completion ->
// temporary cadence reversion. Each scenario durably records the human's
// approval (or the stage completion, for the reversion case) and is then
// SIGKILLed BEFORE the corresponding action becomes durable -- exactly the
// window the P1 fixes closed. See test/orchestrator.approval-sigkill-crash.test.ts.
import { writeFileSync } from 'node:fs';
import { Journal, type Nonce } from '../../src/journal/Journal.js';
import { FakeRuntime } from '../../src/runtime/FakeRuntime.js';

type Scenario = 'approval-to-dispatch' | 'approval-to-round' | 'approval-to-milestone' | 'cadence-revert';

async function completeTurn(journal: Journal, runtime: FakeRuntime, nonce: Nonce, content: string): Promise<void> {
  journal.createDispatchPending(nonce, `prompt for ${nonce.turnId}/${nonce.role}`);
  await runtime.prompt(`${nonce.role}-1`, `prompt for ${nonce.turnId}/${nonce.role}`, nonce);
  journal.markDispatched(nonce);
  runtime.writeManifest(nonce, content);
  const status = await runtime.checkNonceStatus(nonce);
  journal.acceptManifest(nonce, status.manifest!, status.manifest!.content_hash);
}

async function main() {
  const [, , dbPath, runtimeDir, readyPath, scenario, runId] = process.argv;
  if (!dbPath || !runtimeDir || !readyPath || !scenario || !runId) {
    throw new Error('approval-crash-child: missing required argv');
  }

  const journal = new Journal(dbPath);
  const runtime = new FakeRuntime(runtimeDir);
  runtime.autoRespondManifests = false;

  const s = scenario as Scenario;

  if (s === 'approval-to-dispatch') {
    journal.setCadence(runId, 'turn');
    const signature = 'turn:A:round-1:builder';
    journal.createPendingApproval(runId, {
      kind: 'turn',
      stageId: 'A',
      signature,
      detail: { turnId: 'round-1', role: 'builder', taskBody: '', prompt: 'the default builder prompt' },
    });
    journal.recordApprovalDecision(runId, signature, 'turn', 'A', null, null, null, { signature, gateKind: 'turn', stageId: 'A' });
    // Deliberately no dispatch at all -- the crash lands strictly between
    // "approval durably recorded" and "the dispatch it authorizes ever
    // happening."
  } else if (s === 'approval-to-round') {
    journal.setCadence(runId, 'round');
    await completeTurn(journal, runtime, { runId, stageId: 'A', turnId: 'round-1', role: 'builder' }, 'builder round 1');
    await completeTurn(journal, runtime, { runId, stageId: 'A', turnId: 'round-1', role: 'reviewer' }, 'reviewer round 1');
    journal.recordVerdict(runId, 'A', 1, {
      context: 'round',
      decision: 'continue',
      reasons: ['still work to do'],
      rubric_scores: {},
    });
    const signature = 'round:A:1';
    journal.createPendingApproval(runId, { kind: 'round', stageId: 'A', signature, detail: { round: 1 } });
    journal.recordApprovalDecision(runId, signature, 'round', 'A', null, null, null, { signature, gateKind: 'round', stageId: 'A' });
    // No round-2 dispatch -- crash lands before the round gate's
    // authorized action (round 2 starting) ever happens.
  } else if (s === 'approval-to-milestone') {
    journal.markStageComplete(runId, 'A');
    const signature = 'milestone:B';
    journal.createPendingApproval(runId, { kind: 'milestone', stageId: 'B', signature, detail: { nextStageId: 'B' } });
    journal.recordApprovalDecision(runId, signature, 'milestone', 'B', null, null, null, { signature, gateKind: 'milestone', stageId: 'B' });
    // No stage-B dispatch -- crash lands before the milestone gate's
    // authorized action (stage B starting) ever happens.
  } else if (s === 'cadence-revert') {
    journal.setCadence(runId, 'turn', 'A');
    journal.markStageComplete(runId, 'A');
    // Deliberately nothing else -- crash lands the INSTANT stage A
    // completes, before any reversion logic (which in the old buggy
    // design was a one-shot side effect right here) could ever run.
  } else {
    throw new Error(`approval-crash-child: unknown scenario "${scenario}"`);
  }

  // No journal.close() -- SIGKILL gives this process no chance to run any
  // shutdown code, which is the entire point of these tests.
  writeFileSync(readyPath, 'ready');
  await new Promise(() => {
    /* block forever */
  });
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
