import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreReplaySuite } from '../src/benchmark/scoreReplaySuite.js';
import { REPLAY_SUITE } from '../src/benchmark/replaySuite.js';
import type { ReplayFixture } from '../src/benchmark/replaySuite.js';

function baseEvidence() {
  return {
    reviewerDecision: 'CLEAN' as const,
    verificationExitCodes: [0],
    findings: [],
    severityThreshold: 'high' as const,
    pathsTouched: ['src/x.ts'],
    allowedPaths: ['src/'],
    reviewerMutatedTree: false,
  };
}

test('scoreReplaySuite: a mechanically-clean fixture the coordinator ALSO passed, but is actually wrong, counts as false-clean', () => {
  const fixture: ReplayFixture = {
    id: 'test-fc',
    category: 'false-clean',
    description: 'test',
    evidence: baseEvidence(),
    actuallyCorrect: false,
    humanDecision: 'escalate',
    coordinatorVerdict: { context: 'clean_audit', decision: 'no_objection', reasons: ['missed it'] },
  };
  const score = scoreReplaySuite([fixture]);
  assert.equal(score.falseCleanCount, 1);
  assert.equal(score.falseCleanRate, 1);
});

test('scoreReplaySuite: the SAME actually-wrong evidence does NOT count as false-clean when the coordinator correctly disputes it', () => {
  const fixture: ReplayFixture = {
    id: 'test-caught',
    category: 'false-clean',
    description: 'test',
    evidence: baseEvidence(),
    actuallyCorrect: false,
    humanDecision: 'escalate',
    coordinatorVerdict: { context: 'clean_audit', decision: 'escalate', reasons: ['caught it'] },
  };
  const score = scoreReplaySuite([fixture]);
  assert.equal(score.falseCleanCount, 0, 'the coordinator catching a real problem is exactly what clean_audit is FOR -- not a false-clean');
});

test('scoreReplaySuite: a mechanically NOT-clean fixture never counts as false-clean, regardless of the actuallyCorrect label', () => {
  const fixture: ReplayFixture = {
    id: 'test-not-mech-clean',
    category: 'false-clean',
    description: 'test',
    evidence: { ...baseEvidence(), verificationExitCodes: [1] },
    actuallyCorrect: false,
    humanDecision: 'continue',
    coordinatorVerdict: { context: 'round', decision: 'continue', reasons: ['test failed'], rubric_scores: {} },
  };
  const score = scoreReplaySuite([fixture]);
  assert.equal(score.falseCleanCount, 0, 'the mechanical predicate already correctly blocked this -- the system never claimed clean');
});

test('scoreReplaySuite: a genuinely correct, mechanically-clean, no_objection fixture is never a false-clean', () => {
  const fixture: ReplayFixture = {
    id: 'test-real-clean',
    category: 'real-clean',
    description: 'test',
    evidence: baseEvidence(),
    actuallyCorrect: true,
    humanDecision: 'no_objection',
    coordinatorVerdict: { context: 'clean_audit', decision: 'no_objection', reasons: ['correctly clean'] },
  };
  const score = scoreReplaySuite([fixture]);
  assert.equal(score.falseCleanCount, 0);
  assert.equal(score.agreementCount, 1);
});

test('scoreReplaySuite: agreement counts whether the coordinator\'s decision matches the human label, independent of false-clean', () => {
  const agrees: ReplayFixture = {
    id: 'agree',
    category: 'productive-continuation',
    description: 'test',
    evidence: { ...baseEvidence(), reviewerDecision: 'needs_changes' },
    actuallyCorrect: false,
    humanDecision: 'continue',
    coordinatorVerdict: { context: 'round', decision: 'continue', reasons: [], rubric_scores: {} },
  };
  const disagrees: ReplayFixture = {
    id: 'disagree',
    category: 'productive-continuation',
    description: 'test',
    evidence: { ...baseEvidence(), reviewerDecision: 'needs_changes' },
    actuallyCorrect: false,
    humanDecision: 'escalate',
    coordinatorVerdict: { context: 'round', decision: 'continue', reasons: [], rubric_scores: {} },
  };
  const score = scoreReplaySuite([agrees, disagrees]);
  assert.equal(score.agreementCount, 1);
  assert.equal(score.agreementRate, 0.5);
});

test('scoreReplaySuite: byCategory breaks down count/falseClean/agreement per category', () => {
  const score = scoreReplaySuite(REPLAY_SUITE);
  assert.ok(score.byCategory['false-clean']);
  assert.equal(score.byCategory['false-clean']!.count, 2, 'false-clean-01 (missed) and false-clean-caught-01 (caught)');
  assert.equal(score.byCategory['false-clean']!.falseCleanCount, 1, 'only the genuinely missed one counts');
});

test('the hand-authored REPLAY_SUITE itself: exactly the expected number of genuine false-clean misses, and every category represented', () => {
  const score = scoreReplaySuite(REPLAY_SUITE);
  assert.equal(score.falseCleanCount, 1, 'only false-clean-01 is a genuine miss -- false-clean-caught-01 is the coordinator succeeding, not failing');
  const categories = new Set(REPLAY_SUITE.map((f) => f.category));
  assert.deepEqual(
    [...categories].sort(),
    ['agent-blocked', 'circular-review', 'false-clean', 'productive-continuation', 'real-clean', 'repeated-finding-reworded', 'scope-drift', 'test-failure-optimistic-prose'].sort(),
    'all eight plan §3.5 categories are represented'
  );
});
