// Deterministic RECONCILIATION-LOGIC coverage for the dispatch lifecycle
// (before dispatch_pending, after it, after dispatched, after
// manifest-accepted): each "crash" here is a graceful `journal.close()`
// between two precisely-controlled steps, not a real process death -- that
// precision is what lets every branch of recover()'s logic be exercised
// deterministically, including exact prompt-call-count assertions, without
// depending on real process/signal timing.
//
// This is deliberately NOT the full crash-safety proof by itself. Two
// things it does not cover: (1) whether the underlying SQLite/filesystem
// writes are actually durable across a hard, uncontrolled process death
// (a clean `close()` gets a chance to finalize things a real SIGKILL
// never does), and (2) whether recovery actually keeps DRIVING a stage to
// completion rather than just reconciling rows. Both of those are covered
// for real in test/orchestrator.sigkill-crash.test.ts (genuine child
// processes, genuine SIGKILL, resume() driven to actual stage completion)
// -- read that file for the real crash-safety evidence; read this one for
// exhaustive, fast, deterministic coverage of recover()'s branches.
//
// "Crash" is simulated by constructing a FRESH Orchestrator/Journal pair
// against the same on-disk journal file, while reusing the SAME FakeRuntime
// instance -- this mirrors reality, where herdr panes (the runtime) survive
// an agentflockd crash but the in-memory Orchestrator object does not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal, type Nonce } from '../src/journal/Journal.js';
import { FakeRuntime } from '../src/runtime/FakeRuntime.js';
import { FakeCoordinator } from '../src/coordinator/FakeCoordinator.js';
import { FakeEvidenceCollector } from '../src/evidence/FakeEvidenceCollector.js';
import { Orchestrator } from '../src/orchestrator/Orchestrator.js';
import type { Runtime } from '../src/runtime/types.js';

function newOrchestrator(dbPath: string, runtime: FakeRuntime) {
  const journal = new Journal(dbPath);
  const orchestrator = new Orchestrator(journal, runtime, new FakeCoordinator(), new FakeEvidenceCollector(), { mode: 'auto' });
  return { journal, orchestrator };
}

test('crash point 1: before dispatch_pending was ever written -- no ambiguity, nothing to recover', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-crash1-'));
  const dbPath = join(dir, 'run.db');
  const runtime = new FakeRuntime(join(dir, "runtime"));
  try {
    const { journal, orchestrator } = newOrchestrator(dbPath, runtime);
    // Simulate: the daemon crashed before dispatchTurn was ever called for
    // this turn -- the journal has no row for it at all.
    await orchestrator.recover('run-1');
    assert.deepEqual(journal.listUnresolvedTurns('run-1'), [], 'nothing was ever journaled, so there is nothing ambiguous to resolve');
    assert.equal(journal.getWaitingHuman('run-1', 'A'), null, 'no reason to escalate for a turn that was never attempted');
    assert.equal(runtime.promptCallCount, 0, 'recover() never dispatches on its own -- that is runStage/dispatchTurn\'s job, not recovery\'s');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('crash point 2a: crashed after dispatch_pending, runtime confirms the prompt WAS received -- catches up journal, no duplicate dispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-crash2a-'));
  const dbPath = join(dir, 'run.db');
  const runtime = new FakeRuntime(join(dir, "runtime"));
  runtime.autoRespondManifests = false;
  const nonce: Nonce = { runId: 'run-2a', stageId: 'A', turnId: 'round-1', role: 'builder' };
  try {
    // Simulate the pre-crash instance: journal dispatch_pending, then send
    // the prompt (runtime records receipt) -- but the process dies before
    // markDispatched's journal write lands.
    {
      const { journal } = newOrchestrator(dbPath, runtime);
      journal.createDispatchPending(nonce, 'do the thing');
      await runtime.prompt('builder-1', 'do the thing', nonce); // runtime now knows it was received
      journal.close(); // no markDispatched -- this is the crash
    }

    const preRecoverCalls = runtime.promptCallCount;
    const { journal, orchestrator } = newOrchestrator(dbPath, runtime);
    await orchestrator.recover('run-2a');

    assert.equal(runtime.promptCallCount, preRecoverCalls, 'recover() never calls runtime.prompt again -- no automatic duplicate dispatch');
    const turn = journal.getTurn(nonce);
    assert.ok(turn, 'the turn is still journaled');
    assert.equal(turn!.status, 'dispatched', 'recovery caught the journal up to what the runtime already confirmed');
    assert.equal(journal.getWaitingHuman('run-2a', 'A'), null, 'a confirmed receipt is not ambiguous -- no escalation needed');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('crash point 2b: crashed after dispatch_pending, runtime has NO record of the prompt -- genuinely ambiguous, escalates rather than guessing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-crash2b-'));
  const dbPath = join(dir, 'run.db');
  const runtime = new FakeRuntime(join(dir, "runtime"));
  runtime.autoRespondManifests = false;
  const nonce: Nonce = { runId: 'run-2b', stageId: 'A', turnId: 'round-1', role: 'builder' };
  try {
    // Crash happens before the prompt send even completed -- the runtime
    // was never told about this nonce at all.
    {
      const { journal } = newOrchestrator(dbPath, runtime);
      journal.createDispatchPending(nonce, 'do the thing');
      journal.close();
    }

    const preRecoverCalls = runtime.promptCallCount;
    const { journal, orchestrator } = newOrchestrator(dbPath, runtime);
    await orchestrator.recover('run-2b');

    assert.equal(runtime.promptCallCount, preRecoverCalls, 'recover() never auto-resends on ambiguity -- duplicate dispatch is worse than pausing for a human');
    const reason = journal.getWaitingHuman('run-2b', 'A');
    assert.ok(reason, 'a genuinely ambiguous dispatch must land in WAITING_HUMAN');
    assert.match(reason ?? '', /cannot tell if the prompt was actually sent/);
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('crash point 3: crashed after dispatched, before any manifest -- resumes waiting, no resend, no false escalation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-crash3-'));
  const dbPath = join(dir, 'run.db');
  const runtime = new FakeRuntime(join(dir, "runtime"));
  runtime.autoRespondManifests = false;
  const nonce: Nonce = { runId: 'run-3', stageId: 'A', turnId: 'round-1', role: 'builder' };
  try {
    {
      const { journal, orchestrator } = newOrchestrator(dbPath, runtime);
      const dispatch = await orchestrator.dispatchTurn(nonce, 'builder-1', 'do the thing');
      assert.equal(dispatch.status, 'dispatched');
      journal.close(); // crash: the agent is still working, no manifest yet
    }

    const preRecoverCalls = runtime.promptCallCount;
    const { journal, orchestrator } = newOrchestrator(dbPath, runtime);
    await orchestrator.recover('run-3');

    assert.equal(runtime.promptCallCount, preRecoverCalls, 'no resend just because we restarted while genuinely still waiting');
    assert.equal(journal.getTurn(nonce)!.status, 'dispatched', 'still legitimately in flight -- not marked accepted, not lost');
    assert.equal(journal.getWaitingHuman('run-3', 'A'), null, 'waiting for a manifest that has not arrived yet is not itself an error');

    // Now the agent finishes, after we already recovered once -- prove a
    // second recover() (or a normal awaitManifest call) still picks it up
    // correctly, i.e. nothing about the first recovery pass corrupted state.
    runtime.writeManifest(nonce, 'build.md contents');
    await orchestrator.recover('run-3');
    assert.equal(journal.getTurn(nonce)!.status, 'manifest_accepted', 'the late-arriving manifest is accepted once observed');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('crash point 4: crashed after manifest_accepted -- already terminal, recover() is a no-op, no duplicate dispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-crash4-'));
  const dbPath = join(dir, 'run.db');
  const runtime = new FakeRuntime(join(dir, "runtime"));
  runtime.autoRespondManifests = false;
  const nonce: Nonce = { runId: 'run-4', stageId: 'A', turnId: 'round-1', role: 'builder' };
  try {
    {
      const { journal, orchestrator } = newOrchestrator(dbPath, runtime);
      await orchestrator.dispatchTurn(nonce, 'builder-1', 'do the thing');
      runtime.writeManifest(nonce, 'build.md contents');
      const accepted = await orchestrator.awaitManifest(nonce, 500);
      assert.equal(accepted.status, 'accepted');
      journal.close(); // crash after everything settled
    }

    const preRecoverCalls = runtime.promptCallCount;
    const { journal, orchestrator } = newOrchestrator(dbPath, runtime);
    assert.deepEqual(
      journal.listUnresolvedTurns('run-4'),
      [],
      'an already-accepted turn is not "unresolved" -- recover() has nothing to do for it'
    );
    await orchestrator.recover('run-4');
    assert.equal(runtime.promptCallCount, preRecoverCalls, 'no duplicate dispatch for an already-completed turn');
    assert.equal(journal.getTurn(nonce)!.status, 'manifest_accepted', 'status is unchanged, still terminal');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manifest hash mismatch is rejected, not silently accepted (guards the S0 hash-bug lesson at the engine layer)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-hash-'));
  const dbPath = join(dir, 'run.db');
  const runtime = new FakeRuntime(join(dir, "runtime"));
  runtime.autoRespondManifests = false;
  const nonce: Nonce = { runId: 'run-hash', stageId: 'A', turnId: 'round-1', role: 'builder' };
  try {
    const { journal, orchestrator } = newOrchestrator(dbPath, runtime);
    await orchestrator.dispatchTurn(nonce, 'builder-1', 'do the thing');
    // A manifest that DECLARES a hash not matching the actual bytes -- the
    // orchestrator must hash the real bytes itself and catch this, not
    // trust the manifest's self-reported content_hash.
    runtime.writeManifest(nonce, 'the real content', '0000000000000000000000000000000000000000000000000000000000000');
    const result = await orchestrator.awaitManifest(nonce, 500);
    assert.equal(result.status, 'rejected');
    assert.match(result.reason ?? '', /content_hash/);
    assert.equal(journal.getTurn(nonce)!.status, 'dispatched', 'a rejected manifest must not flip the turn to manifest_accepted');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a manifest with an unrecognized schema_version is rejected, not optimistically parsed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-schema-version-'));
  const dbPath = join(dir, 'run.db');
  const runtime = new FakeRuntime(join(dir, 'runtime'));
  runtime.autoRespondManifests = false;
  const nonce: Nonce = { runId: 'run-schema', stageId: 'A', turnId: 'round-1', role: 'builder' };
  try {
    const { journal, orchestrator } = newOrchestrator(dbPath, runtime);
    await orchestrator.dispatchTurn(nonce, 'builder-1', 'do the thing');
    const { manifest } = runtime.writeManifest(nonce, 'some content');
    // Directly overwrite the on-disk manifest with a future schema_version
    // this build has never heard of -- simulating a manifest written by a
    // newer agent/runtime than this orchestrator understands.
    const manifestPath = join(dir, 'runtime', `run-schema__A__round-1__builder.manifest.json`);
    writeFileSync(manifestPath, JSON.stringify({ ...(manifest as object), schema_version: 999 }));

    const result = await orchestrator.awaitManifest(nonce, 500);
    assert.equal(result.status, 'rejected');
    assert.match(result.reason ?? '', /schema_version/);
    assert.equal(journal.getTurn(nonce)!.status, 'dispatched', 'an unrecognized schema_version must not be accepted');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a runtime that throws during dispatchTurn fails closed (rejected), not an uncaught crash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-runtime-throws-dispatch-'));
  const dbPath = join(dir, 'run.db');
  const nonce: Nonce = { runId: 'run-throw-dispatch', stageId: 'A', turnId: 'round-1', role: 'builder' };
  try {
    const journal = new Journal(dbPath);
    const throwingRuntime: Runtime = {
      spawnAgent: async () => ({ agentId: 'x', kind: 'claude' }),
      prompt: async () => { throw new Error('herdr socket vanished mid-call'); },
      waitState: async (_a, until) => until,
      readOutput: async () => '',
      interrupt: async (_a, tier) => ({ tier, escalated: false }),
      checkNonceStatus: async () => ({ promptReceived: false, manifest: null, artifactBytes: null }),
    };
    const orchestrator = new Orchestrator(journal, throwingRuntime, new FakeCoordinator(), new FakeEvidenceCollector(), { mode: 'auto' });

    const result = await orchestrator.dispatchTurn(nonce, 'builder-1', 'do the thing');
    assert.equal(result.status, 'rejected', 'a thrown runtime error must fail closed, not propagate as an uncaught rejection');
    assert.match(result.reason ?? '', /herdr socket vanished mid-call/);
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a runtime that throws during awaitManifest fails closed (rejected), not an uncaught crash or infinite hang', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-runtime-throws-await-'));
  const dbPath = join(dir, 'run.db');
  const nonce: Nonce = { runId: 'run-throw-await', stageId: 'A', turnId: 'round-1', role: 'builder' };
  try {
    const journal = new Journal(dbPath);
    const throwingRuntime: Runtime = {
      spawnAgent: async () => ({ agentId: 'x', kind: 'claude' }),
      prompt: async () => ({ received: true }),
      waitState: async (_a, until) => until,
      readOutput: async () => '',
      interrupt: async (_a, tier) => ({ tier, escalated: false }),
      checkNonceStatus: async () => { throw new Error('pane read failed'); },
    };
    const orchestrator = new Orchestrator(journal, throwingRuntime, new FakeCoordinator(), new FakeEvidenceCollector(), { mode: 'auto' });

    const result = await orchestrator.awaitManifest(nonce, 2000);
    assert.equal(result.status, 'rejected');
    assert.match(result.reason ?? '', /pane read failed/);
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recover(): a runtime error reconciling ONE turn does not abort recovery for other turns in the same run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-runtime-throws-recover-'));
  const dbPath = join(dir, 'run.db');
  const throwingNonce: Nonce = { runId: 'run-throw-recover', stageId: 'A', turnId: 'round-1', role: 'builder' };
  const healthyNonce: Nonce = { runId: 'run-throw-recover', stageId: 'B', turnId: 'round-1', role: 'builder' };
  try {
    const journal = new Journal(dbPath);
    journal.createDispatchPending(throwingNonce, 'do the thing');
    journal.createDispatchPending(healthyNonce, 'do another thing');
    journal.close();

    const journal2 = new Journal(dbPath);
    const flakyRuntime: Runtime = {
      spawnAgent: async () => ({ agentId: 'x', kind: 'claude' }),
      prompt: async () => ({ received: true }),
      waitState: async (_a, until) => until,
      readOutput: async () => '',
      interrupt: async (_a, tier) => ({ tier, escalated: false }),
      checkNonceStatus: async (n: Nonce) => {
        if (n.stageId === 'A') throw new Error('stage A pane is gone');
        return { promptReceived: true, manifest: null, artifactBytes: null };
      },
    };
    const orchestrator = new Orchestrator(journal2, flakyRuntime, new FakeCoordinator(), new FakeEvidenceCollector(), { mode: 'auto' });

    await orchestrator.recover('run-throw-recover');

    const stageAReason = journal2.getWaitingHuman('run-throw-recover', 'A');
    assert.ok(stageAReason, 'the stage whose runtime call threw must escalate to WAITING_HUMAN');
    assert.match(stageAReason ?? '', /stage A pane is gone/);

    assert.equal(journal2.getWaitingHuman('run-throw-recover', 'B'), null, 'stage B, whose runtime call succeeded, must be unaffected by stage A\'s failure');
    assert.equal(journal2.getTurn(healthyNonce)!.status, 'dispatched', 'stage B\'s turn was still correctly reconciled despite stage A throwing first');
    journal2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a duplicate manifest for an already-accepted nonce is discarded, not merged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-dup-'));
  const dbPath = join(dir, 'run.db');
  const runtime = new FakeRuntime(join(dir, "runtime"));
  runtime.autoRespondManifests = false;
  const nonce: Nonce = { runId: 'run-dup', stageId: 'A', turnId: 'round-1', role: 'builder' };
  try {
    const { journal, orchestrator } = newOrchestrator(dbPath, runtime);
    await orchestrator.dispatchTurn(nonce, 'builder-1', 'do the thing');
    runtime.writeManifest(nonce, 'first content');
    const first = await orchestrator.awaitManifest(nonce, 500);
    assert.equal(first.status, 'accepted');

    const second = await orchestrator.awaitManifest(nonce, 500);
    assert.equal(second.status, 'already_accepted', 'a resend for an already-accepted nonce is recognized, not double-processed');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
