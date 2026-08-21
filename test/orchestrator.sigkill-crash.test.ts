// Requirement: actual SIGKILL child-process tests covering every dispatch
// lifecycle boundary, not graceful `journal.close()`. Each test here
// spawns a REAL child process (test/fixtures/crash-child.ts) that performs
// exactly one lifecycle step against a journal DB file and a file-backed
// runtime directory on disk, confirms the step landed (a ready marker
// file), then sends a real SIGKILL -- no flush, no cleanup, no chance for
// the child to run any shutdown code. The parent then constructs a FRESH
// Orchestrator/Journal/Runtime pointed at the same files (simulating
// agentflockd restarting) and proves recovery not only reconciles the
// journal but drives the stage all the way to actual completion.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Journal, type Nonce } from '../src/journal/Journal.js';
import { FakeRuntime } from '../src/runtime/FakeRuntime.js';
import { FakeCoordinator } from '../src/coordinator/FakeCoordinator.js';
import { FakeEvidenceCollector } from '../src/evidence/FakeEvidenceCollector.js';
import { Orchestrator } from '../src/orchestrator/Orchestrator.js';
import type { StageEvidence } from '../src/evidence/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CHILD_SCRIPT = join(__dirname, 'fixtures', 'crash-child.js');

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

// Spawns the crash-child at a given lifecycle step, waits for it to
// confirm the step landed, then SIGKILLs it. Returns once the OS has
// actually reaped the process (the 'exit' event), so the parent's own
// subsequent reads are guaranteed to see a fully-dead child, not a
// process still mid-signal-delivery.
async function runAndKill(args: {
  dbPath: string;
  runtimeDir: string;
  readyPath: string;
  step: string;
  runId: string;
  stageId: string;
  turnId: string;
  role: string;
  agentId: string;
}): Promise<void> {
  const child = spawn(
    process.execPath,
    [CHILD_SCRIPT, args.dbPath, args.runtimeDir, args.readyPath, args.step, args.runId, args.stageId, args.turnId, args.role, args.agentId],
    { stdio: 'ignore' }
  );

  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const ready = await pollForFile(args.readyPath, 5000);
  assert.ok(ready, `crash-child for step "${args.step}" must confirm it reached the step before we can kill it meaningfully`);

  child.kill('SIGKILL');
  await exited;
}

test('SIGKILL at "dispatch_pending": genuinely ambiguous, escalates to WAITING_HUMAN rather than guessing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-sigkill-a-'));
  try {
    const dbPath = join(dir, 'run.db');
    const runtimeDir = join(dir, 'runtime');
    const runId = 'run-sigkill-a';

    await runAndKill({
      dbPath, runtimeDir, readyPath: join(dir, 'ready'), step: 'dispatch_pending',
      runId, stageId: 'A', turnId: 'round-1', role: 'builder', agentId: 'builder-1',
    });

    const journal = new Journal(dbPath);
    const runtime = new FakeRuntime(runtimeDir);
    const orchestrator = new Orchestrator(journal, runtime, new FakeCoordinator(), new FakeEvidenceCollector(), { mode: 'auto' });

    const result = await orchestrator.resume(runId, 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'waiting_human');
    assert.match(result.reason ?? '', /cannot tell if the prompt was actually sent/);
    assert.equal(runtime.promptCallCount, 0, 'a genuinely ambiguous dispatch must never be auto-resent, even across a real SIGKILL');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SIGKILL at "dispatched" (no manifest anywhere): resumes waiting, then proceeds to full stage completion once the manifest appears', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-sigkill-b-'));
  try {
    const dbPath = join(dir, 'run.db');
    const runtimeDir = join(dir, 'runtime');
    const runId = 'run-sigkill-b';

    await runAndKill({
      dbPath, runtimeDir, readyPath: join(dir, 'ready'), step: 'dispatched',
      runId, stageId: 'A', turnId: 'round-1', role: 'builder', agentId: 'builder-1',
    });

    const journal = new Journal(dbPath);
    const runtime = new FakeRuntime(runtimeDir);
    const coordinator = new FakeCoordinator();
    const evidence = new FakeEvidenceCollector();
    const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, { mode: 'auto' });

    const preResumePromptCalls = runtime.promptCallCount;
    assert.equal(preResumePromptCalls, 1, 'sanity: the child made exactly one real prompt() call before being killed');

    await orchestrator.recover(runId);
    assert.equal(journal.getTurn({ runId, stageId: 'A', turnId: 'round-1', role: 'builder' })!.status, 'dispatched');
    assert.equal(journal.getWaitingHuman(runId, 'A'), null, 'still legitimately waiting for a manifest, not an error');
    assert.equal(runtime.promptCallCount, preResumePromptCalls, 'recovery alone must not re-dispatch the builder');

    // The "agent" finishes while nobody is watching -- simulating real
    // work continuing on a herdr pane that outlived the daemon crash.
    runtime.writeManifest(
      { runId, stageId: 'A', turnId: 'round-1', role: 'builder' },
      'the builder actually finished this after the crash'
    );

    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });

    const result = await orchestrator.resume(runId, 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'complete', 'resume() drove the ENTIRE remaining stage to completion, not just reconciled the builder row');
    assert.equal(result.rounds, 1);
    assert.equal(
      runtime.promptCallCount,
      preResumePromptCalls + 1,
      'exactly ONE additional prompt call -- the reviewer\'s fresh dispatch -- with no duplicate dispatch of the builder'
    );
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SIGKILL at "manifest_on_disk" (manifest fully written by the child, journal not yet caught up): resume() alone reaches full completion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-sigkill-c-'));
  try {
    const dbPath = join(dir, 'run.db');
    const runtimeDir = join(dir, 'runtime');
    const runId = 'run-sigkill-c';

    await runAndKill({
      dbPath, runtimeDir, readyPath: join(dir, 'ready'), step: 'manifest_on_disk',
      runId, stageId: 'A', turnId: 'round-1', role: 'builder', agentId: 'builder-1',
    });

    const journal = new Journal(dbPath);
    const runtime = new FakeRuntime(runtimeDir);
    const coordinator = new FakeCoordinator();
    const evidence = new FakeEvidenceCollector();
    const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, { mode: 'auto' });

    const preResumePromptCalls = runtime.promptCallCount;
    assert.equal(journal.getTurn({ runId, stageId: 'A', turnId: 'round-1', role: 'builder' })!.status, 'dispatched', 'sanity: the journal genuinely has not caught up to the manifest yet');

    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });

    const result = await orchestrator.resume(runId, 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'complete', 'a manifest that landed on disk before the crash is picked up and the WHOLE stage completes, not just that one turn');
    assert.equal(result.rounds, 1);
    assert.equal(
      journal.getTurn({ runId, stageId: 'A', turnId: 'round-1', role: 'builder' })!.status,
      'manifest_accepted',
      'the journal is now caught up to what was really on disk all along'
    );
    assert.equal(
      runtime.promptCallCount,
      preResumePromptCalls + 1,
      'exactly one more prompt call (the reviewer) -- the builder, already fully resolved, is never re-dispatched'
    );
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SIGKILL at "prompt_sent" (runtime confirms receipt, journal write of "dispatched" never landed): recovery catches the journal up without a resend', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-sigkill-d-'));
  try {
    const dbPath = join(dir, 'run.db');
    const runtimeDir = join(dir, 'runtime');
    const runId = 'run-sigkill-d';

    await runAndKill({
      dbPath, runtimeDir, readyPath: join(dir, 'ready'), step: 'prompt_sent',
      runId, stageId: 'A', turnId: 'round-1', role: 'builder', agentId: 'builder-1',
    });

    const journal = new Journal(dbPath);
    const runtime = new FakeRuntime(runtimeDir);
    const orchestrator = new Orchestrator(journal, runtime, new FakeCoordinator(), new FakeEvidenceCollector(), { mode: 'auto' });

    const preRecoverCalls = runtime.promptCallCount;
    assert.equal(journal.getTurn({ runId, stageId: 'A', turnId: 'round-1', role: 'builder' })!.status, 'dispatch_pending', 'sanity: the "dispatched" journal write never landed before the kill');

    await orchestrator.recover(runId);

    assert.equal(runtime.promptCallCount, preRecoverCalls, 'recovery never calls prompt() again -- it only reads the runtime\'s existing record');
    assert.equal(journal.getTurn({ runId, stageId: 'A', turnId: 'round-1', role: 'builder' })!.status, 'dispatched', 'the journal is caught up to what the runtime had already confirmed before the SIGKILL');
    assert.equal(journal.getWaitingHuman(runId, 'A'), null, 'a confirmed receipt, even recovered post-SIGKILL, is not ambiguous');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
