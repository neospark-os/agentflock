// Review finding ("agents receive only a nonce and role -- the stage
// scope/task is never included in their prompts"): a builder/reviewer's
// very first turn on a brand-new stage used to carry nothing but the bare
// nonce envelope -- composeTaskBody only ever included a coordinator
// steer note, which starts empty on every round. This proves the actual
// DISPATCHED prompt (read back from the journal's own durable `prompt`
// column, not just the return value of a compose function) contains the
// stage's task description from round 1, and that a later steer note
// APPENDS to it rather than replacing it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/journal/Journal.js';
import { FakeRuntime } from '../src/runtime/FakeRuntime.js';
import { FakeCoordinator } from '../src/coordinator/FakeCoordinator.js';
import { FakeEvidenceCollector } from '../src/evidence/FakeEvidenceCollector.js';
import { Orchestrator, type StageSpec } from '../src/orchestrator/Orchestrator.js';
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

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'af-taskdesc-'));
  const journal = new Journal(join(dir, 'run.db'));
  const runtime = new FakeRuntime(join(dir, 'runtime'));
  const coordinator = new FakeCoordinator();
  const evidence = new FakeEvidenceCollector();
  const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, { mode: 'auto' });
  return { dir, journal, runtime, coordinator, evidence, orchestrator };
}

test('runStage: the stage task description reaches the ACTUAL dispatched prompt for both builder and reviewer, from round 1', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup();
  try {
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });

    await orchestrator.runStage('run-1', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' }, 'Implement the criterion_mark_events append-only ledger.');

    const builderTurn = journal.getTurn({ runId: 'run-1', stageId: 'A', turnId: 'round-1', role: 'builder' });
    const reviewerTurn = journal.getTurn({ runId: 'run-1', stageId: 'A', turnId: 'round-1', role: 'reviewer' });
    assert.match(builderTurn!.prompt, /Implement the criterion_mark_events append-only ledger\./);
    assert.match(reviewerTurn!.prompt, /Implement the criterion_mark_events append-only ledger\./);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runMilestones: each StageSpec\'s own taskDescription reaches that stage\'s prompts -- different text per stage, not one global value', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup();
  try {
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });

    const stages: StageSpec[] = [
      { stageId: 'A', agents: { builder: 'builder-1', reviewer: 'reviewer-1' }, taskDescription: 'Stage A: build the ledger.' },
      { stageId: 'B', agents: { builder: 'builder-1', reviewer: 'reviewer-1' }, taskDescription: 'Stage B: build the dashboard.' },
    ];
    const first = await orchestrator.runMilestones('run-2', stages);
    assert.equal(first.outcome, 'pending_approval', 'the default milestone cadence gates between stage A and stage B');
    orchestrator.approve('run-2', first.gate!.signature);
    const result = await orchestrator.resumeMilestones('run-2', stages);
    assert.equal(result.outcome, 'complete');

    const stageATurn = journal.getTurn({ runId: 'run-2', stageId: 'A', turnId: 'round-1', role: 'builder' });
    const stageBTurn = journal.getTurn({ runId: 'run-2', stageId: 'B', turnId: 'round-1', role: 'builder' });
    assert.match(stageATurn!.prompt, /Stage A: build the ledger\./);
    assert.doesNotMatch(stageATurn!.prompt, /Stage B/);
    assert.match(stageBTurn!.prompt, /Stage B: build the dashboard\./);
    assert.doesNotMatch(stageBTurn!.prompt, /Stage A/);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a coordinator steer note APPENDS to the stage task description in later rounds, rather than replacing it', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup();
  try {
    evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
    coordinator.queueRound({ context: 'round', decision: 'interrupt', reasons: ['focus on the edge case'], rubric_scores: {} });
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });

    await orchestrator.runStage('run-3', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' }, 'Stage A: build the ledger.');

    const round2Turn = journal.getTurn({ runId: 'run-3', stageId: 'A', turnId: 'round-2', role: 'builder' });
    assert.match(round2Turn!.prompt, /Stage A: build the ledger\./, 'the task description is still present in round 2');
    assert.match(round2Turn!.prompt, /focus on the edge case/, 'the steer note is ALSO present, appended, not substituted');
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Completion-plan finding ("reviewer receives... a no-mutation
// instruction, the structured findings contract, and the artifact
// contract" / "current round"): proves the ACTUAL dispatched prompts
// carry role-specific content, not identical text for both roles.
test('the reviewer\'s prompt carries a no-mutation instruction and the structured-findings JSON contract; the builder\'s does not; both carry the round number', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup();
  try {
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });

    await orchestrator.runStage('run-4', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' }, 'Stage A: build the ledger.');

    const builderTurn = journal.getTurn({ runId: 'run-4', stageId: 'A', turnId: 'round-1', role: 'builder' });
    const reviewerTurn = journal.getTurn({ runId: 'run-4', stageId: 'A', turnId: 'round-1', role: 'reviewer' });

    assert.match(builderTurn!.prompt, /Round: 1\./);
    assert.match(reviewerTurn!.prompt, /Round: 1\./);

    assert.doesNotMatch(builderTurn!.prompt, /do NOT modify any files/i, 'the no-mutation instruction is reviewer-only');
    assert.match(reviewerTurn!.prompt, /do NOT modify any files/i);

    assert.match(reviewerTurn!.prompt, /"decision":"CLEAN"\|"needs_changes"/, 'the reviewer is told the exact structured-findings JSON shape to respond in');
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Completion-plan finding ("builder receives... prior review
// findings/steer note"): a finding recorded in round 1 (via
// matchOrCreateFinding, the durable orchestrator-owned registry) that is
// still OPEN reaches round 2's prompts for BOTH roles.
test('a still-open finding from a previous round reaches the next round\'s prompts for both roles', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup();
  try {
    journal.matchOrCreateFinding('run-5', 'A', 1, { file: 'src/x.ts', line: 42, rule: 'unhandled-error', severity: 'high', status: 'open' });

    evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
    coordinator.queueRound({ context: 'round', decision: 'continue', reasons: ['keep going'], rubric_scores: {} });
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });

    await orchestrator.runStage('run-5', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' }, 'Stage A: build the ledger.');

    const round2Builder = journal.getTurn({ runId: 'run-5', stageId: 'A', turnId: 'round-2', role: 'builder' });
    const round2Reviewer = journal.getTurn({ runId: 'run-5', stageId: 'A', turnId: 'round-2', role: 'reviewer' });
    assert.match(round2Builder!.prompt, /src\/x\.ts:42/);
    assert.match(round2Builder!.prompt, /unhandled-error/);
    assert.match(round2Reviewer!.prompt, /src\/x\.ts:42/);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
