import { computeCoordinatorPromptHash } from '../coordinator/promptTemplate.js';

// Plan §3.5: "a group config setting coordinator.mode: auto fails to
// load unless the benchmark run has recorded a populated agreement
// threshold and minimum-sample-count for that coordinator version." This
// is the structural enforcement point -- a threshold with no minimum
// sample count attached is not a gate (zero false-cleans over an
// undersized sample proves nothing), so BOTH must be genuinely populated
// (> 0), not just present-but-zero, before anything else about the
// record is even checked.
// PR3-continuation ("persist benchmark provenance"): WHAT was actually
// measured, not just the resulting numbers -- so a later reader (a human
// deciding whether to trust this gate, or a future coordinator/prompt/
// rubric change) can tell whether a passing record still applies. Every
// field here is populated exclusively by the real generator
// (runRealReplayAndPersist, src/benchmark/runRealReplay.ts) -- never by a
// caller constructing a BenchmarkRecord by hand for production use (see
// benchmarkStore.ts's own doc for why that path does not exist).
export interface BenchmarkProvenance {
  providerModel: string;
  coordinatorPromptHash: string;
  rubricHash: string;
  suiteVersion: string;
  suiteHash: string;
  generatedAt: number;
}

export interface BenchmarkRecord extends BenchmarkProvenance {
  coordinatorVersion: string;
  sampleCount: number;
  falseCleanCount: number;
  agreementRate: number;
  minSampleCountRequired: number;
  agreementRateThreshold: number;
}

export class AutoModeRefused extends Error {
  constructor(reason: string) {
    super(`auto mode refused: ${reason}`);
    this.name = 'AutoModeRefused';
  }
}

// Review finding ("auto-mode evidence is not bound to the current
// provider/model/rubric/prompt/suite values"): populated provenance
// alone used to be enough -- a record generated for a DIFFERENT
// coordinator model, a since-edited rubric, or a since-changed replay
// suite would still pass, as long as its own fields were non-empty.
// `expected` is what a caller (GroupRunner) knows about the CURRENT
// configuration; every field, when supplied, must match the record's own
// stored value EXACTLY, or the record is refused as stale -- "the
// benchmark once passed" is not the same claim as "the benchmark still
// applies to what is about to run."
export interface ExpectedProvenance {
  providerModel: string;
  rubricHash: string;
  suiteVersion: string;
  suiteHash: string;
}

// Throws (fail closed) rather than returning a boolean -- a caller
// building a config-loading or group-start path is meant to let this
// propagate as a hard refusal, the same discipline
// src/security/dirtyTreeGuard.ts's assertCleanOrAllowed already
// establishes for a different safety gate.
export function assertAutoModeAllowed(record: BenchmarkRecord | null | undefined, expected?: ExpectedProvenance): void {
  if (!record) {
    throw new AutoModeRefused('no benchmark record exists for this coordinator version -- auto mode has never been measured');
  }
  if (!(record.minSampleCountRequired > 0)) {
    throw new AutoModeRefused('minSampleCountRequired is not populated (must be > 0) -- a threshold with no minimum sample count is not a gate');
  }
  if (!(record.agreementRateThreshold > 0)) {
    throw new AutoModeRefused('agreementRateThreshold is not populated (must be > 0)');
  }
  for (const field of ['providerModel', 'coordinatorPromptHash', 'rubricHash', 'suiteVersion', 'suiteHash'] as const) {
    if (!record[field]) {
      throw new AutoModeRefused(`provenance field "${field}" is not populated -- a benchmark record with no provenance cannot be trusted as current`);
    }
  }
  if (!(record.generatedAt > 0)) {
    throw new AutoModeRefused('generatedAt is not populated');
  }
  // The coordinator prompt TEMPLATE is always checked against the live
  // shared template (src/coordinator/promptTemplate.ts) -- not something
  // a caller needs to supply, since it is the same for every group.
  if (record.coordinatorPromptHash !== computeCoordinatorPromptHash()) {
    throw new AutoModeRefused(
      'coordinatorPromptHash does not match the CURRENT coordinator prompt template -- the template changed since this benchmark was generated; re-run the benchmark'
    );
  }
  if (expected) {
    if (record.providerModel !== expected.providerModel) {
      throw new AutoModeRefused(`providerModel "${record.providerModel}" does not match the group's CURRENT coordinator "${expected.providerModel}"`);
    }
    if (record.rubricHash !== expected.rubricHash) {
      throw new AutoModeRefused('rubricHash does not match the group\'s CURRENT rubric content -- the rubric changed since this benchmark was generated');
    }
    if (record.suiteVersion !== expected.suiteVersion) {
      throw new AutoModeRefused(`suiteVersion "${record.suiteVersion}" does not match the CURRENT replay suite version "${expected.suiteVersion}"`);
    }
    if (record.suiteHash !== expected.suiteHash) {
      throw new AutoModeRefused('suiteHash does not match the CURRENT replay suite -- the suite\'s fixtures changed since this benchmark was generated');
    }
  }
  if (record.falseCleanCount > 0) {
    throw new AutoModeRefused(
      `${record.falseCleanCount} false-clean decision(s) observed -- false-clean has a hard zero bar, not a threshold (plan §3.5)`
    );
  }
  if (record.sampleCount < record.minSampleCountRequired) {
    throw new AutoModeRefused(`sample count ${record.sampleCount} is below the required minimum ${record.minSampleCountRequired}`);
  }
  if (record.agreementRate < record.agreementRateThreshold) {
    throw new AutoModeRefused(`agreement rate ${record.agreementRate} is below the required threshold ${record.agreementRateThreshold}`);
  }
}
