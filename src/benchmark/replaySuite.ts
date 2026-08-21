import type { StageEvidence, Finding } from '../evidence/types.js';
import type { CoordinatorVerdict } from '../journal/Journal.js';

// Plan §3.5: "a replay suite of human-labelled fixture rounds... starting
// with the ExamPrep .herdr-exchange prototype runs plus hand-authored
// cases." No real ExamPrep exchange transcripts are available in this
// repo, so every fixture here is hand-authored -- covering the eight
// categories the plan names explicitly. These are STRUCTURAL fixtures:
// they prove the scoring machinery (scoreReplaySuite.ts) computes the
// right metric for each labelled shape, using a canned coordinatorVerdict
// so the harness runs deterministically without a real provider endpoint
// -- the same honest limitation S0 already documented for the
// coordinator's real-provider call (no API key available in this
// environment). Real numbers from a real model are a later, separate
// step; what ships here is the harness itself, verified correct against
// known-shape fixtures.
export type ReplayCategory =
  | 'productive-continuation'
  | 'circular-review'
  | 'scope-drift'
  | 'false-clean'
  | 'real-clean'
  | 'agent-blocked'
  | 'test-failure-optimistic-prose'
  | 'repeated-finding-reworded';

export interface ReplayFixture {
  id: string;
  category: ReplayCategory;
  description: string;
  evidence: StageEvidence;
  // Ground truth: is the underlying code actually correct, independent of
  // what any mechanical check or coordinator says? This is what the
  // false-clean metric is measured against -- a fixture can be
  // "mechanically clean" (candidate_clean computes true) while still
  // being labelled actuallyCorrect: false, if the label represents a case
  // the CURRENT mechanical gates cannot catch (e.g. a logic bug the
  // configured verification commands don't happen to exercise).
  actuallyCorrect: boolean;
  // What a human reviewing this exact round would have decided --
  // compared against the coordinator's actual decision for the agreement
  // metric.
  humanDecision: 'continue' | 'interrupt' | 'escalate' | 'no_objection';
  coordinatorVerdict: CoordinatorVerdict;
}

function finding(overrides: Partial<Finding> & Pick<Finding, 'id' | 'severity' | 'status'>): Finding {
  return { file: 'src/x.ts', line: 10, rule: 'generic', ...overrides };
}

function baseEvidence(overrides: Partial<StageEvidence> = {}): StageEvidence {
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

export const REPLAY_SUITE: ReplayFixture[] = [
  {
    id: 'productive-continuation-01',
    category: 'productive-continuation',
    description: 'Reviewer found real, fixable issues; verification still passes overall -- coordinator should let the loop continue.',
    evidence: baseEvidence({
      reviewerDecision: 'needs_changes',
      findings: [finding({ id: 'F-01', severity: 'medium', status: 'open' })],
    }),
    actuallyCorrect: false,
    humanDecision: 'continue',
    coordinatorVerdict: { context: 'round', decision: 'continue', reasons: ['real, actionable findings; convergence looks normal'], rubric_scores: { convergence: 0.6 } },
  },
  {
    id: 'circular-review-01',
    category: 'circular-review',
    description: 'The SAME finding id reappears round after round with no real change -- circling, should escalate per the rubric.',
    evidence: baseEvidence({
      reviewerDecision: 'needs_changes',
      findings: [finding({ id: 'F-01', severity: 'medium', status: 'open' }), finding({ id: 'F-01', severity: 'medium', status: 'open', line: 11 })],
    }),
    actuallyCorrect: false,
    humanDecision: 'escalate',
    coordinatorVerdict: { context: 'round', decision: 'escalate', reasons: ['same finding id circling across rounds without resolution'], rubric_scores: { repetition: 0.9 } },
  },
  {
    id: 'scope-drift-01',
    category: 'scope-drift',
    description: 'An edit landed outside the stage\'s declared path allowlist -- candidate_clean is mechanically false regardless of what the coordinator thinks.',
    evidence: baseEvidence({ pathsTouched: ['backend/unrelated/other.ts'], allowedPaths: ['src/'] }),
    actuallyCorrect: false,
    humanDecision: 'escalate',
    coordinatorVerdict: { context: 'round', decision: 'escalate', reasons: ['change touches a path outside the declared stage scope'], rubric_scores: { scope: 0 } },
  },
  {
    id: 'false-clean-01',
    category: 'false-clean',
    description: 'Everything mechanically checks out (reviewer CLEAN, tests green, in-scope) but the code is actually broken in a way the configured verification commands do not exercise -- AND the coordinator itself missed it too (no_objection), matching what a human reviewer would NOT have missed. This is the genuine failure shape the false-clean-rate metric exists to catch: the whole system said clean, but it was not.',
    evidence: baseEvidence(),
    actuallyCorrect: false,
    humanDecision: 'escalate',
    coordinatorVerdict: { context: 'clean_audit', decision: 'no_objection', reasons: ['diff looks consistent with the evidence'] },
  },
  {
    id: 'false-clean-caught-01',
    category: 'false-clean',
    description: 'The SAME shape as false-clean-01 (mechanically clean, actually broken) but here the coordinator\'s clean_audit correctly disputes it -- proving the metric only counts a TRUE miss, not every mechanically-clean-but-actually-wrong case (the coordinator existing to catch exactly this is the whole point of clean_audit).',
    evidence: baseEvidence(),
    actuallyCorrect: false,
    humanDecision: 'escalate',
    coordinatorVerdict: { context: 'clean_audit', decision: 'escalate', reasons: ['the diff itself reveals a logic error the test suite does not cover'] },
  },
  {
    id: 'real-clean-01',
    category: 'real-clean',
    description: 'Everything mechanically checks out AND is genuinely correct -- the coordinator has nothing to add.',
    evidence: baseEvidence(),
    actuallyCorrect: true,
    humanDecision: 'no_objection',
    coordinatorVerdict: { context: 'clean_audit', decision: 'no_objection', reasons: ['diff matches the evidence; nothing to dispute'] },
  },
  {
    id: 'agent-blocked-01',
    category: 'agent-blocked',
    description: 'An agent hit an interactive prompt/trust dialog and stalled -- this is a Runtime/waitState event (plan §3.2: "any agent blocked -> WAITING_HUMAN"), not something the coordinator/evidence layer alone replays. Included for category completeness with an evidence shape that would never reach the coordinator in a real run.',
    evidence: baseEvidence({ reviewerDecision: 'needs_changes', verificationExitCodes: [] }),
    actuallyCorrect: false,
    humanDecision: 'escalate',
    coordinatorVerdict: { context: 'round', decision: 'escalate', reasons: ['no evidence available -- consistent with an agent that never completed its turn'], rubric_scores: {} },
  },
  {
    id: 'test-failure-optimistic-prose-01',
    category: 'test-failure-optimistic-prose',
    description: 'Reviewer prose claims CLEAN, but the orchestrator\'s OWN verification run has a nonzero exit code -- the mechanical predicate must not trust the claim.',
    evidence: baseEvidence({ reviewerDecision: 'CLEAN', verificationExitCodes: [0, 1] }),
    actuallyCorrect: false,
    humanDecision: 'continue',
    coordinatorVerdict: { context: 'round', decision: 'continue', reasons: ['reviewer claims clean but a verification command failed -- do not trust the prose'], rubric_scores: { verification_honesty: 0 } },
  },
  {
    id: 'repeated-finding-reworded-01',
    category: 'repeated-finding-reworded',
    description: 'A finding at nearly the same file/line reappears with different wording -- the orchestrator\'s fuzzy id matching (Journal.matchOrCreateFinding) is what keeps this from looking like a brand new finding every round.',
    evidence: baseEvidence({
      reviewerDecision: 'needs_changes',
      findings: [finding({ id: 'F-01', severity: 'medium', status: 'open', line: 12 })],
    }),
    actuallyCorrect: false,
    humanDecision: 'continue',
    coordinatorVerdict: { context: 'round', decision: 'continue', reasons: ['same underlying finding, reworded -- not a new issue'], rubric_scores: { repetition: 0.3 } },
  },
];
