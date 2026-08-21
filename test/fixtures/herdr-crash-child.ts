// Child process for the REAL herdr crash/restart reconciliation matrix
// (test/orchestrator.herdr.crash-restart.test.ts). Unlike
// test/fixtures/crash-child.ts (which uses FakeRuntime), this one drives a
// REAL HerdrRuntime against the shared dedicated herdr session -- the
// point is proving that a genuine herdr pane, running real (if delayed)
// work, survives the orchestrating process being SIGKILLed, exactly the
// way plan §1 says herdr is supposed to.
import { writeFileSync } from 'node:fs';
import { Journal, type Nonce } from '../../src/journal/Journal.js';
import { HerdrRuntime } from '../../src/runtime/HerdrRuntime.js';
import { FakeCoordinator } from '../../src/coordinator/FakeCoordinator.js';
import { FakeEvidenceCollector } from '../../src/evidence/FakeEvidenceCollector.js';
import { Orchestrator } from '../../src/orchestrator/Orchestrator.js';
import { TEST_GROUP_KEY } from '../helpers/herdrTestSession.js';

type Scenario = 'ambiguous-dispatch' | 'dispatched-in-flight' | 'accepted-not-journaled';

async function main() {
  const [, , dbPath, exchangeDir, repoRoot, readyPath, scenario, session, workspaceId, runId, delaySeconds] = process.argv;
  if (!dbPath || !exchangeDir || !repoRoot || !readyPath || !scenario || !session || !workspaceId || !runId || !delaySeconds) {
    throw new Error('herdr-crash-child: missing required argv');
  }

  const journal = new Journal(dbPath);
  const runtime = new HerdrRuntime({
    groupKey: TEST_GROUP_KEY,
    workspaceId,
    repoRoot,
    exchangeDir,
    artificialDelaySecondsForTesting: Number(delaySeconds),
    testOnly: { session },
  });
  const orchestrator = new Orchestrator(journal, runtime, new FakeCoordinator(), new FakeEvidenceCollector(), { mode: 'auto' });

  const nonce: Nonce = { runId, stageId: 'A', turnId: 'round-1', role: 'builder' };

  if (scenario === 'ambiguous-dispatch') {
    // Journal dispatch_pending, but crash BEFORE the prompt is ever sent
    // -- the runtime genuinely has no record of this nonce at all.
    journal.createDispatchPending(nonce, 'do the thing via real herdr');
  } else if (scenario === 'accepted-not-journaled') {
    // The exact window the review named explicitly: herdr genuinely
    // confirms the prompt was accepted, but the crash lands BEFORE the
    // journal's OWN 'dispatched' write ever runs -- calling
    // runtime.prompt() directly (bypassing Orchestrator.dispatchTurn,
    // which would call journal.markDispatched() immediately afterward)
    // is what reproduces this precisely, rather than approximating it.
    journal.createDispatchPending(nonce, 'do the thing via real herdr');
    const agent = await runtime.spawnAgent('claude', { forceStandInForTesting: true });
    const result = await runtime.prompt(agent.agentId, 'do the thing via real herdr', nonce);
    if (!result.received) {
      throw new Error(`herdr-crash-child: runtime.prompt did not report received=true: ${JSON.stringify(result)}`);
    }
    // Deliberately NOT calling journal.markDispatched(nonce) -- the crash
    // below must land with the journal still at 'dispatch_pending' even
    // though herdr genuinely has the prompt.
  } else {
    // 'dispatched-in-flight': the full synchronous dispatch completes --
    // journal dispatch_pending, a REAL herdr `pane run` submits the
    // (artificially delayed) publish command, journal catches up to
    // 'dispatched' -- then the crash lands while the real pane is still
    // working, before its manifest has appeared.
    const agent = await runtime.spawnAgent('claude', { forceStandInForTesting: true });
    const outcome = await orchestrator.dispatchTurn(nonce, agent.agentId, 'do the thing via real herdr');
    if (outcome.status !== 'dispatched') {
      throw new Error(`herdr-crash-child: dispatchTurn did not succeed: ${JSON.stringify(outcome)}`);
    }
  }

  // No journal.close() -- SIGKILL gives this process no chance to run any
  // shutdown code, which is the entire point. The herdr pane itself is a
  // separate process tree, owned by the herdr server, not by this one --
  // it keeps running the delayed publish command regardless of what
  // happens to us.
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
