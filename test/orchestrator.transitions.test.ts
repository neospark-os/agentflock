import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/journal/Journal.js';
import { FakeRuntime } from '../src/runtime/FakeRuntime.js';
import { FakeCoordinator } from '../src/coordinator/FakeCoordinator.js';
import { FakeEvidenceCollector } from '../src/evidence/FakeEvidenceCollector.js';
import { Orchestrator, isPathInScope } from '../src/orchestrator/Orchestrator.js';
import type { StageEvidence } from '../src/evidence/types.js';
import { FailClosed } from '../src/coordinator/types.js';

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
  const dir = mkdtempSync(join(tmpdir(), 'af-orch-'));
  const journal = new Journal(join(dir, 'run.db'));
  const runtime = new FakeRuntime(join(dir, 'runtime'));
  const coordinator = new FakeCoordinator();
  const evidence = new FakeEvidenceCollector();
  const orchestrator = new Orchestrator(journal, runtime, coordinator, evidence, {  maxRounds: 3, mode: 'auto' });
  return { dir, journal, runtime, coordinator, evidence, orchestrator };
}

test('runStage: candidate_clean=true + coordinator no_objection completes the stage in one round', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup();
  try {
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['matches evidence'] });

    const result = await orchestrator.runStage('run-1', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'complete');
    assert.equal(result.rounds, 1);
    assert.equal(journal.isStageComplete('run-1', 'A'), true);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runStage: candidate_clean=false + continue loops to a second round, then completes', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup();
  try {
    evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
    coordinator.queueRound({ context: 'round', decision: 'continue', reasons: ['still work to do'], rubric_scores: { convergence: 0.4 } });
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['now clean'] });

    const result = await orchestrator.runStage('run-2', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'complete');
    assert.equal(result.rounds, 2);
    assert.equal(journal.countRounds('run-2', 'A'), 1, 'only the "round" context call was logged as a round verdict');
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runStage: coordinator escalate in round context routes to WAITING_HUMAN', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup();
  try {
    evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
    coordinator.queueRound({ context: 'round', decision: 'escalate', reasons: ['circular, same finding twice'], rubric_scores: {} });

    const result = await orchestrator.runStage('run-3', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'waiting_human');
    assert.match(result.reason ?? '', /circular, same finding twice/);
    assert.equal(journal.getWaitingHuman('run-3', 'A') !== null, true);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runStage: coordinator escalate in clean_audit context disputes a mechanically-clean result -> WAITING_HUMAN, not complete', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup();
  try {
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'escalate', reasons: ['scope looks suspicious'] });

    const result = await orchestrator.runStage('run-4', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'waiting_human');
    assert.equal(journal.isStageComplete('run-4', 'A'), false, 'the coordinator disputing it means it must NOT be marked complete');
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runStage: interrupt applies a steer note and the loop continues to completion', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup();
  try {
    evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
    coordinator.queueRound({ context: 'round', decision: 'interrupt', reasons: ['nudge: focus on the ledger, not naming'], rubric_scores: {} });
    evidence.queueEvidence(cleanEvidence());
    coordinator.queueCleanAudit({ context: 'clean_audit', decision: 'no_objection', reasons: ['clean after the steer'] });

    const result = await orchestrator.runStage('run-5', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'complete');
    assert.equal(result.rounds, 2);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runStage: round cap reached without a clean result -> WAITING_HUMAN, not a silent stop', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup();
  try {
    for (let i = 0; i < 3; i++) {
      evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
      coordinator.queueRound({ context: 'round', decision: 'continue', reasons: [`round ${i}`], rubric_scores: {} });
    }

    const result = await orchestrator.runStage('run-6', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'waiting_human');
    assert.equal(result.rounds, 3);
    assert.match(result.reason ?? '', /round cap/);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runStage: a coordinator call that throws FailClosed routes to WAITING_HUMAN, never treated as permissive', async () => {
  const { dir, journal, coordinator, evidence, orchestrator } = setup();
  try {
    evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
    coordinator.queueRound(new FailClosed('timeout', 'no response within 5000ms'));

    const result = await orchestrator.runStage('run-7', 'A', { builder: 'builder-1', reviewer: 'reviewer-1' });

    assert.equal(result.outcome, 'waiting_human');
    assert.match(result.reason ?? '', /failed closed/);
    assert.match(result.reason ?? '', /timeout/);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeCandidateClean: each mechanical gate independently forces false', () => {
  const { dir, journal, orchestrator } = setup();
  try {
    assert.equal(orchestrator.computeCandidateClean(cleanEvidence()), true, 'sanity: the baseline fixture is clean');
    assert.equal(
      orchestrator.computeCandidateClean(cleanEvidence({ reviewerDecision: 'needs_changes' })),
      false,
      'reviewer decision gates it'
    );
    assert.equal(
      orchestrator.computeCandidateClean(cleanEvidence({ verificationExitCodes: [0, 1] })),
      false,
      'any non-zero verification exit code gates it'
    );
    assert.equal(
      orchestrator.computeCandidateClean(
        cleanEvidence({ findings: [{ id: 'F-01', severity: 'high', status: 'open' }] })
      ),
      false,
      'an open finding at or above the severity threshold gates it'
    );
    assert.equal(
      orchestrator.computeCandidateClean(
        cleanEvidence({ findings: [{ id: 'F-01', severity: 'low', status: 'open' }] })
      ),
      true,
      'an open finding BELOW the severity threshold does not gate it'
    );
    assert.equal(
      orchestrator.computeCandidateClean(
        cleanEvidence({ findings: [{ id: 'F-01', severity: 'critical', status: 'resolved' }] })
      ),
      true,
      'a resolved finding, even a severe one, does not gate it'
    );
    assert.equal(
      orchestrator.computeCandidateClean(cleanEvidence({ pathsTouched: ['backend/other/x.ts'] })),
      false,
      'a diff path outside the stage manifest\'s allowed paths gates it'
    );
    assert.equal(
      orchestrator.computeCandidateClean(cleanEvidence({ reviewerMutatedTree: true })),
      false,
      'a reviewer that edited files instead of only reporting on them gates it'
    );
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isPathInScope: a sibling directory sharing a string prefix is NOT in scope (prefix-collision guard)', () => {
  assert.equal(
    isPathInScope('backend/assessment-extra/evil.ts', ['backend/assessment']),
    false,
    '"backend/assessment-extra" is a different directory from "backend/assessment", despite sharing the raw string prefix'
  );
  assert.equal(
    isPathInScope('backend/assessment/ledger.ts', ['backend/assessment']),
    true,
    'a genuine child of the allowed directory is still in scope'
  );
  assert.equal(
    isPathInScope('backend/assessment', ['backend/assessment']),
    true,
    'an exact match of the allowed path itself is in scope'
  );
});

test('isPathInScope: traversal segments that escape an allowed prefix are rejected even though the raw string starts with it', () => {
  assert.equal(
    isPathInScope('backend/assessment/../../secrets/x.ts', ['backend/assessment']),
    false,
    'normalizing collapses the ".." segments to "backend/secrets/x.ts", outside the allowed prefix'
  );
  assert.equal(
    isPathInScope('backend/assessment/../../../etc/passwd', ['backend/assessment']),
    false,
    'a path that escapes above the repo root entirely must never be treated as in scope'
  );
  assert.equal(
    isPathInScope('../outside/x.ts', ['backend/assessment']),
    false,
    'an already-escaping path (no traversal needed) is rejected the same way'
  );
  assert.equal(
    isPathInScope('/etc/passwd', ['backend/assessment']),
    false,
    'an absolute path is never in scope regardless of prefix text'
  );
  assert.equal(
    isPathInScope('backend/assessment/sub/../ledger.ts', ['backend/assessment']),
    true,
    'traversal that stays WITHIN the allowed prefix after normalization is legitimately in scope'
  );
});

test('isPathInScope: the documented "/**" suffix (plan §3.7\'s own config example) actually matches, recursively', () => {
  assert.equal(
    isPathInScope('backend/assessment/ledger.ts', ['backend/assessment/**']),
    true,
    'a direct child under a "/**" pattern must match -- this is the plan\'s OWN documented example'
  );
  assert.equal(
    isPathInScope('backend/assessment/deep/nested/file.ts', ['backend/assessment/**']),
    true,
    '"/**" is recursive, not just one level deep'
  );
  assert.equal(
    isPathInScope('backend/assessment', ['backend/assessment/**']),
    true,
    'the directory itself (no trailing segment) still matches its own "/**" pattern'
  );
  assert.equal(
    isPathInScope('backend/assessment-extra/evil.ts', ['backend/assessment/**']),
    false,
    'the "/**" suffix must not weaken the prefix-collision guard'
  );
  assert.equal(
    isPathInScope('backend/assessment/../../secrets/x.ts', ['backend/assessment/**']),
    false,
    'nor the traversal guard'
  );
});

test('isPathInScope: root "**" matches every repo-relative path, including a top-level file', () => {
  assert.equal(isPathInScope('ready.flag', ['**']), true);
  assert.equal(isPathInScope('src/nested/file.ts', ['**']), true);
  assert.equal(isPathInScope('../escaped.txt', ['**']), false, 'wildcard never overrides traversal protection');
});

test('isPathInScope: a "/*" suffix matches only direct children, not nested paths', () => {
  assert.equal(isPathInScope('backend/assessment/ledger.ts', ['backend/assessment/*']), true, 'a direct child matches');
  assert.equal(
    isPathInScope('backend/assessment/deep/nested/file.ts', ['backend/assessment/*']),
    false,
    'a nested path does NOT match a single "/*" -- that is the documented difference from "/**"'
  );
  assert.equal(
    isPathInScope('backend/assessment', ['backend/assessment/*']),
    false,
    'the directory itself has no child segment, so it does not match "/*" (unlike "/**")'
  );
});

test('computeCandidateClean: a scope-collision path (sibling dir, same string prefix) correctly gates candidate_clean', () => {
  const { dir, journal, orchestrator } = setup();
  try {
    assert.equal(
      orchestrator.computeCandidateClean(
        cleanEvidence({ pathsTouched: ['backend/assessment-extra/evil.ts'], allowedPaths: ['backend/assessment'] })
      ),
      false,
      'the mechanical predicate itself, not just the isPathInScope unit, must catch a prefix-collision escape'
    );
    assert.equal(
      orchestrator.computeCandidateClean(
        cleanEvidence({ pathsTouched: ['backend/assessment/../../secrets/x.ts'], allowedPaths: ['backend/assessment'] })
      ),
      false,
      'the mechanical predicate must catch a traversal escape too, not just a unit test of the helper'
    );
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
