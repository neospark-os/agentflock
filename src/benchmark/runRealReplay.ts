import { createHash } from 'node:crypto';
import type { Coordinator } from '../coordinator/types.js';
import { composeCoordinatorPrompt, computeCoordinatorPromptHash } from '../coordinator/promptTemplate.js';
import { REPLAY_SUITE, type ReplayFixture } from './replaySuite.js';
import { scoreReplaySuite } from './scoreReplaySuite.js';
import { writeBenchmarkRecord } from './benchmarkStore.js';
import type { BenchmarkRecord } from './autoModeGate.js';

export interface RunRealReplayOptions {
  coordinator: Coordinator;
  coordinatorVersion: string;
  providerModel: string;
  rubricHash: string;
  benchmarkStorePath: string;
  minSampleCountRequired: number;
  agreementRateThreshold: number;
  composePrompt?: (fixture: ReplayFixture) => string;
}

export const SUITE_VERSION = '1';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// The DEFAULT (production) prompt composer delegates to the SAME shared
// template Orchestrator.ts's real driveStage() calls -- this is what lets
// the "default path" case below hash the template itself
// (computeCoordinatorPromptHash()) rather than this wrapper's own source,
// so a generated record's `coordinatorPromptHash` genuinely reflects
// "the real production prompt template," not a copy that could drift.
function defaultComposePrompt(fixture: ReplayFixture): string {
  return composeCoordinatorPrompt(fixture.coordinatorVerdict.context, fixture.evidence);
}

// Hashes only what defines a fixture's CASE (its evidence + labels), never
// its own hand-authored coordinatorVerdict field -- a real run below never
// reads that field at all (see runRealReplayAndPersist), so it must not
// silently influence what "the same suite version" means either.
export function suiteHash(fixtures: ReplayFixture[]): string {
  return sha256(
    JSON.stringify(
      fixtures.map((f) => ({ id: f.id, category: f.category, evidence: f.evidence, actuallyCorrect: f.actuallyCorrect, humanDecision: f.humanDecision }))
    )
  );
}

// Review finding ("no canned verdicts for promotion metrics"): the
// hand-authored `coordinatorVerdict` field on each REPLAY_SUITE fixture
// exists so scoreReplaySuite's own arithmetic can be proven correct
// against a KNOWN shape (test/benchmark.scoreReplaySuite.test.ts) without
// a live provider in CI -- it must never be what actually promotes a real
// coordinator to auto mode. This function is the one and only path that
// does that for real: it calls the ACTUAL Coordinator (round()/
// cleanAudit(), per fixture.evidence, matching whichever verdict context
// the fixture's case represents) for every fixture, scores THOSE live
// responses (never the suite's own canned ones), and persists the result
// with full provenance via writeBenchmarkRecord -- the ONLY function that
// writes to the benchmark store GroupRunner reads from (see
// benchmarkStore.ts's own doc for why a caller cannot inject numbers any
// other way).
export async function runRealReplayAndPersist(opts: RunRealReplayOptions): Promise<BenchmarkRecord> {
  const composePrompt = opts.composePrompt ?? defaultComposePrompt;
  const liveFixtures: ReplayFixture[] = [];
  for (const fixture of REPLAY_SUITE) {
    const prompt = composePrompt(fixture);
    const liveVerdict =
      fixture.coordinatorVerdict.context === 'clean_audit' ? await opts.coordinator.cleanAudit(prompt) : await opts.coordinator.round(prompt);
    liveFixtures.push({ ...fixture, coordinatorVerdict: liveVerdict });
  }

  const score = scoreReplaySuite(liveFixtures);

  const record: BenchmarkRecord = {
    coordinatorVersion: opts.coordinatorVersion,
    sampleCount: score.totalFixtures,
    falseCleanCount: score.falseCleanCount,
    agreementRate: score.agreementRate,
    minSampleCountRequired: opts.minSampleCountRequired,
    agreementRateThreshold: opts.agreementRateThreshold,
    providerModel: opts.providerModel,
    // The default path hashes the REAL shared template (matching what
    // assertAutoModeAllowed's own live check computes) -- a custom
    // composePrompt (test-only) still hashes its own source, since there
    // is no "real template" to bind to in that case.
    coordinatorPromptHash: opts.composePrompt ? sha256(opts.composePrompt.toString()) : computeCoordinatorPromptHash(),
    rubricHash: opts.rubricHash,
    suiteVersion: SUITE_VERSION,
    suiteHash: suiteHash(REPLAY_SUITE),
    generatedAt: Date.now(),
  };

  writeBenchmarkRecord(opts.benchmarkStorePath, record);
  return record;
}
