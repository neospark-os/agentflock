import { createHash } from 'node:crypto';
import type { StageEvidence } from '../evidence/types.js';

// The ONE canonical coordinator-prompt template -- shared by
// Orchestrator.ts's real driveStage() calls AND
// src/benchmark/runRealReplay.ts's benchmark-generation calls, so
// "coordinatorPromptHash" in a BenchmarkRecord (src/benchmark/
// autoModeGate.ts) is a hash of the ACTUAL template production code
// uses, not a separately-typed stand-in that could silently drift from
// it. Extracted here specifically so both call sites import the SAME
// function object rather than each defining their own copy.
export function composeCoordinatorPrompt(context: 'round' | 'clean_audit', evidence: StageEvidence): string {
  return `context=${context} evidence=${JSON.stringify(evidence)}`;
}

// Review finding ("auto-mode evidence is not bound to the current
// provider/model/rubric/prompt/suite values"): a BenchmarkRecord's
// `coordinatorPromptHash` used to only be checked for being NON-EMPTY,
// never compared against anything -- a record generated against an OLD
// prompt template would still pass, silently, after the template
// changed. This is the live value `assertAutoModeAllowed` compares a
// stored record against: the hash of the template FUNCTION'S OWN SOURCE
// right now, in this build.
export function computeCoordinatorPromptHash(): string {
  return createHash('sha256').update(composeCoordinatorPrompt.toString(), 'utf8').digest('hex');
}
