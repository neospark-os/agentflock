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

function setup(mode: 'shadow' | 'supervised' | 'auto') {
  const dir = mkdtempSync(join(tmpdir(), 'af-shadow-'));
  const journal = new Journal(join(dir, 'run.db'));
  const runtime = new FakeRuntime(join(dir, 'runtime'));
  const coordinator = new FakeCoordinator();
  const evidence = new FakeEvidenceCollector();
  const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, { maxRounds: 3, mode });
  return { dir, journal, runtime, coordinator, evidence, orchestrator };
}

test('shadow mode: a coordinator "escalate" verdict in round context is logged but does NOT stop the loop', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup('shadow');
  try {
    assert.equal(orchestrator.getMode(), 'shadow');
    evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
    coordinator.queueRound({ context: 'round', decision: 'escalate', reasons: ['coordinator thinks this looks bad'], rubric_scores: {} });
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['now clean'] });

    const result = await orchestrator.runStage('run-1', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'complete', 'shadow mode ignores the escalate verdict and keeps going until the mechanical predicate passes');
    assert.equal(journal.getWaitingHuman('run-1', 'A'), null);

    const verdict = journal.getVerdictForRound('run-1', 'A', 1);
    assert.ok(verdict, 'the escalate verdict is still durably recorded, even though it was not acted on -- a benchmark harness needs this');
    assert.equal((verdict as any).decision, 'escalate');
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shadow mode: a coordinator "interrupt" verdict in round context is logged but never applies a steer note', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup('shadow');
  try {
    evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
    coordinator.queueRound({ context: 'round', decision: 'interrupt', reasons: ['coordinator wants to steer'], rubric_scores: {} });
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean'] });

    await orchestrator.runStage('run-2', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(journal.getSteerNote('run-2', 'A'), null, 'shadow mode never applies a coordinator steer note -- it is advisory only, logged not acted on');
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shadow mode: a coordinator "escalate" in clean_audit context never blocks completion -- the mechanical predicate already decided', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup('shadow');
  try {
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'escalate', reasons: ['coordinator disputes it, but evidence is mechanically clean'] });

    const result = await orchestrator.runStage('run-3', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'complete', 'shadow mode: even a disputing coordinator cannot block a mechanically clean result');
    assert.equal(journal.isStageComplete('run-3', 'A'), true);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shadow mode: the round cap still escalates -- safety is unaffected by mode (plan §3.2a)', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup('shadow');
  try {
    for (let i = 0; i < 3; i++) {
      evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
      coordinator.queueRound({ context: 'round', decision: 'continue', reasons: ['still working'], rubric_scores: {} });
    }
    const result = await orchestrator.runStage('run-4', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });
    assert.equal(result.outcome, 'waiting_human');
    assert.match(journal.getWaitingHuman('run-4', 'A') ?? '', /round cap/);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auto mode honors the coordinator verdict immediately, with no human gate in between', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup('auto');
  try {
    evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
    coordinator.queueRound({ context: 'round', decision: 'escalate', reasons: ['real problem'], rubric_scores: {} });
    const result = await orchestrator.runStage('run-auto', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });
    assert.equal(result.outcome, 'waiting_human', 'auto mode must actually honor an escalate verdict, with no gate to clear first');
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Review-fix ("supervised mode currently equals auto"): supervised must
// NOT apply a verdict's consequence immediately the way auto does -- it
// requires an explicit human approve() first. This is the behavior the
// pre-fix version of this file's "supervised and auto both honor..." test
// incorrectly asserted did NOT exist.
test('supervised mode gates a verdict on human approval before applying it -- unapproved, it blocks; approved, it applies exactly like auto', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup('supervised');
  try {
    evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
    coordinator.queueRound({ context: 'round', decision: 'escalate', reasons: ['real problem'], rubric_scores: {} });
    const first = await orchestrator.runStage('run-supervised', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });
    assert.equal(first.outcome, 'pending_approval', 'the verdict is durably recorded but not yet applied -- a human must clear this gate');
    assert.equal(first.gate?.kind, 'verdict');
    assert.equal(journal.getWaitingHuman('run-supervised', 'A'), null, 'not escalated yet -- merely awaiting approval, a distinct state');

    orchestrator.approve('run-supervised', first.gate!.signature);
    const second = await orchestrator.resume('run-supervised', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });
    assert.equal(second.outcome, 'waiting_human', 'once approved, the SAME escalate verdict applies exactly as auto mode would have');
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supervised mode: a human rejecting a false-clean clean_audit verdict escalates AND durably demotes the run to shadow going forward', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup('supervised');
  try {
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['looks clean to me'] });
    const first = await orchestrator.runStage('run-falseclean', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });
    assert.equal(first.outcome, 'pending_approval');
    assert.equal(first.gate?.kind, 'verdict');

    orchestrator.rejectVerdict('run-falseclean', first.gate!.signature, 'the diff is actually broken, the coordinator missed it');

    assert.match(journal.getWaitingHuman('run-falseclean', 'A') ?? '', /human rejected coordinator verdict/);
    assert.equal(journal.isStageComplete('run-falseclean', 'A'), false, 'a rejected false-clean must never complete the stage');

    const events = journal.getAuditEvents('run-falseclean');
    assert.ok(events.some((e) => e.eventType === 'false_clean_observed'), 'the rejection is durably recorded as an observed false-clean');
    assert.ok(events.some((e) => e.eventType === 'mode_demoted'), 'the demotion itself is durably audited');
    assert.equal(journal.getModeOverride('run-falseclean'), 'shadow', 'this run is now durably forced into shadow mode going forward');
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Review finding ("the exported Orchestrator still defaults to
// unrestricted auto"): a bare class default of 'auto' meant any CALLER
// bypassing GroupRunner (the only place that used to enforce the plan's
// "every group starts in shadow" policy) got full, ungated coordinator
// authority with zero code to that effect -- a silent default, not a
// deliberate choice each call site had to make. Fixed structurally, not
// by picking a different default value: `mode` on `OrchestratorOptions`
// is now a REQUIRED field (see Orchestrator.ts) -- there is no default at
// all, so every one of this suite's ~30 pre-existing call sites now
// states its own mode explicitly (mechanically updated to `mode: 'auto'`,
// matching the OLD default's actual behavior, since that is what each of
// those tests was written to exercise). This removes the very premise
// the deleted "no mode specified defaults to auto" test used to assert --
// there is no longer a no-mode-specified case; TypeScript refuses to
// compile one, which is the actual enforcement mechanism, not a runtime
// test.
test('Orchestrator: mode is a required constructor option -- GroupRunner.start() is not the only place that must decide it explicitly', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = (() => {
    const d = mkdtempSync(join(tmpdir(), 'af-shadow-default-'));
    const j = new Journal(join(d, 'run.db'));
    const rt = new FakeRuntime(join(d, 'runtime'));
    const c = new FakeCoordinator();
    const e = new FakeEvidenceCollector();
    const o = new Orchestrator(j, rt, c, e, { maxRounds: 3, mode: 'auto' });
    return { dir: d, journal: j, coordinator: c, evidence: e, orchestrator: o };
  })();
  try {
    assert.equal(orchestrator.getMode(), 'auto');
    evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
    coordinator.queueRound({ context: 'round', decision: 'escalate', reasons: ['real problem'], rubric_scores: {} });
    const result = await orchestrator.runStage('run-default', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });
    assert.equal(result.outcome, 'waiting_human');
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
