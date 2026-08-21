// Child process for real SIGKILL crash tests
// (test/orchestrator.sigkill-crash.test.ts). This is not a simulation --
// it performs exactly one real dispatch-lifecycle step against a shared
// journal DB file and a shared file-backed runtime directory, writes a
// "ready" marker so the parent knows the step actually landed, then blocks
// forever so the parent can send a real SIGKILL at a controlled moment.
// This is what distinguishes these tests from graceful `journal.close()`
// tests: the process dies mid-air, with no chance to flush, finalize, or
// clean up -- the durability guarantee under test is SQLite's own (WAL
// commit is durable the instant the statement returns) and the
// filesystem's own (a completed rename is durable), not anything this
// process does on the way out.
import { Journal, type Nonce, type Role } from '../../src/journal/Journal.js';
import { FakeRuntime } from '../../src/runtime/FakeRuntime.js';
import { writeFileSync } from 'node:fs';

type Step = 'dispatch_pending' | 'prompt_sent' | 'dispatched' | 'manifest_on_disk';

async function main() {
  const [, , dbPath, runtimeDir, readyPath, step, runId, stageId, turnId, role, agentId] = process.argv;
  if (!dbPath || !runtimeDir || !readyPath || !step || !runId || !stageId || !turnId || !role || !agentId) {
    throw new Error('crash-child: missing required argv');
  }

  const journal = new Journal(dbPath);
  const runtime = new FakeRuntime(runtimeDir);
  runtime.autoRespondManifests = false; // this test controls manifest timing explicitly

  const nonce: Nonce = { runId, stageId, turnId, role: role as Role };
  const prompt = `nonce: ${JSON.stringify(nonce)}\n[${role} turn]`;

  const s = step as Step;
  if (s === 'dispatch_pending' || s === 'prompt_sent' || s === 'dispatched' || s === 'manifest_on_disk') {
    journal.createDispatchPending(nonce, prompt);
  }
  if (s === 'prompt_sent' || s === 'dispatched' || s === 'manifest_on_disk') {
    await runtime.prompt(agentId, prompt, nonce);
  }
  if (s === 'dispatched' || s === 'manifest_on_disk') {
    journal.markDispatched(nonce);
  }
  if (s === 'manifest_on_disk') {
    runtime.writeManifest(nonce, `real artifact content for ${turnId}/${role}, written by the child before it was killed`);
  }

  // Deliberately do NOT call journal.close() -- a clean close is exactly
  // what these tests are proving is NOT required for durability. The
  // parent sends SIGKILL, which gives this process no chance to run any
  // shutdown code at all.
  writeFileSync(readyPath, 'ready');
  await new Promise(() => {
    /* block forever -- the parent kills us, we never exit on our own */
  });
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
