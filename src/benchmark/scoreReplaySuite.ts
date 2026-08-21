import { computeCandidateClean } from '../orchestrator/Orchestrator.js';
import type { ReplayFixture, ReplayCategory } from './replaySuite.js';

// Plan §3.5: "false-clean rate (the metric that matters most)... [and]
// coordinator/human agreement rate" are the two metrics genuinely
// computable from a STATIC labelled replay suite (independent rounds
// scored in isolation). The rest of the plan's metric list --
// unnecessary extra rounds, wall-clock to completion, API+CLI cost,
// regressions introduced -- are properties of an actual multi-round RUN
// over time, not of one fixture scored on its own; they require live-run
// telemetry once a real orchestrator drives real rounds (PR4/PR5's web
// UI + run history), and are deliberately NOT fabricated here. Scoring
// this suite is what actually gates promotion (src/benchmark/autoModeGate.ts):
// a coordinator version with a nonzero false-clean count on this suite
// can never populate a valid BenchmarkRecord.
export interface FixtureScore {
  fixture: ReplayFixture;
  mechanicalCandidateClean: boolean;
  isFalseClean: boolean;
  coordinatorAgreesWithHuman: boolean;
}

export interface ReplaySuiteScore {
  totalFixtures: number;
  falseCleanCount: number;
  falseCleanRate: number;
  agreementCount: number;
  agreementRate: number;
  byCategory: Record<string, { count: number; falseCleanCount: number; agreementCount: number }>;
  fixtureScores: FixtureScore[];
}

function coordinatorDecision(fixture: ReplayFixture): string {
  return fixture.coordinatorVerdict.decision;
}

// A false-clean is specifically: the SYSTEM (mechanical predicate PLUS
// coordinator) ended up treating this round as clean/no-objection while
// the human label says the underlying code is actually NOT correct. A
// fixture whose mechanical predicate is false, or whose coordinator
// verdict is anything other than no_objection, was never at risk of
// being accepted as clean in the first place -- only the conjunction of
// "mechanically clean" AND "coordinator did not object" AND "actually
// wrong" counts, matching exactly what Orchestrator.driveStage's
// clean_audit branch would have done with this evidence+verdict pair.
function isFalseClean(fixture: ReplayFixture, mechanicalCandidateClean: boolean): boolean {
  if (fixture.actuallyCorrect) return false;
  if (!mechanicalCandidateClean) return false;
  return fixture.coordinatorVerdict.context === 'clean_audit' && fixture.coordinatorVerdict.decision === 'no_objection';
}

export function scoreReplaySuite(fixtures: ReplayFixture[]): ReplaySuiteScore {
  const fixtureScores: FixtureScore[] = fixtures.map((fixture) => {
    const mechanicalCandidateClean = computeCandidateClean(fixture.evidence);
    const falseClean = isFalseClean(fixture, mechanicalCandidateClean);
    const agrees = coordinatorDecision(fixture) === fixture.humanDecision;
    return { fixture, mechanicalCandidateClean, isFalseClean: falseClean, coordinatorAgreesWithHuman: agrees };
  });

  const byCategory: Record<string, { count: number; falseCleanCount: number; agreementCount: number }> = {};
  for (const score of fixtureScores) {
    const cat: ReplayCategory = score.fixture.category;
    const bucket = (byCategory[cat] ??= { count: 0, falseCleanCount: 0, agreementCount: 0 });
    bucket.count += 1;
    if (score.isFalseClean) bucket.falseCleanCount += 1;
    if (score.coordinatorAgreesWithHuman) bucket.agreementCount += 1;
  }

  const falseCleanCount = fixtureScores.filter((s) => s.isFalseClean).length;
  const agreementCount = fixtureScores.filter((s) => s.coordinatorAgreesWithHuman).length;
  const total = fixtures.length;

  return {
    totalFixtures: total,
    falseCleanCount,
    falseCleanRate: total > 0 ? falseCleanCount / total : 0,
    agreementCount,
    agreementRate: total > 0 ? agreementCount / total : 0,
    byCategory,
    fixtureScores,
  };
}
