import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeCoordinator } from '../src/coordinator/FakeCoordinator.js';
import { REPLAY_SUITE } from '../src/benchmark/replaySuite.js';
import { runRealReplayAndPersist } from '../src/benchmark/runRealReplay.js';
import { readBenchmarkRecord } from '../src/benchmark/benchmarkStore.js';
import { assertAutoModeAllowed } from '../src/benchmark/autoModeGate.js';

// REPLAY_SUITE's own fixture order, split by verdict context -- queued
// into a FakeCoordinator so this test drives a REAL call to
// coordinator.round()/cleanAudit() per fixture (never reading the suite's
// own hand-authored coordinatorVerdict field), the exact thing the
// review's "no canned verdicts for promotion metrics" finding requires.
function queuePerfectCoordinator(): FakeCoordinator {
  const c = new FakeCoordinator();
  for (const f of REPLAY_SUITE) {
    if (f.coordinatorVerdict.context === 'round') {
      c.queueRound({ context: 'round', decision: f.humanDecision as 'continue' | 'interrupt' | 'escalate', reasons: ['live'], rubric_scores: {} });
    } else {
      c.queueCleanAudit({ context: 'clean_audit', decision: f.humanDecision as 'no_objection' | 'escalate', reasons: ['live'] });
    }
  }
  return c;
}

test('runRealReplayAndPersist: calls the REAL coordinator per fixture, not the suite\'s own canned verdicts, and persists with full provenance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-realreplay-'));
  const storePath = join(dir, 'benchmarks.json');
  try {
    const coordinator = queuePerfectCoordinator();
    const record = await runRealReplayAndPersist({
      coordinator,
      coordinatorVersion: 'live-test-v1',
      providerModel: 'test-provider/test-model',
      rubricHash: 'r'.repeat(64),
      benchmarkStorePath: storePath,
      minSampleCountRequired: 5,
      agreementRateThreshold: 0.8,
    });

    // A coordinator that agrees with every fixture's human label (including
    // correctly disputing false-clean-01) has zero false-cleans and perfect
    // agreement -- proving the score came from the LIVE calls queued above,
    // not from REPLAY_SUITE's own canned verdicts (which would produce the
    // exact same shape only by coincidence, since the canned verdicts here
    // were deliberately never read).
    assert.equal(record.sampleCount, REPLAY_SUITE.length);
    assert.equal(record.falseCleanCount, 0);
    assert.equal(record.agreementRate, 1);
    assert.equal(record.coordinatorVersion, 'live-test-v1');
    assert.equal(record.providerModel, 'test-provider/test-model');
    assert.ok(record.coordinatorPromptHash);
    assert.ok(record.suiteHash);
    assert.ok(record.generatedAt > 0);

    const readBack = readBenchmarkRecord(storePath, 'live-test-v1');
    assert.deepEqual(readBack, record, 'the record durably persisted is exactly what a caller (GroupRunner) reads back');

    assert.doesNotThrow(() => assertAutoModeAllowed(readBack));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runRealReplayAndPersist: a coordinator that misses the false-clean case produces a record assertAutoModeAllowed still refuses', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-realreplay-miss-'));
  const storePath = join(dir, 'benchmarks.json');
  try {
    // Identical to REPLAY_SUITE's own hand-authored verdicts -- including
    // false-clean-01's genuine miss (no_objection where the human says
    // escalate).
    const coordinator = new FakeCoordinator();
    for (const f of REPLAY_SUITE) {
      if (f.coordinatorVerdict.context === 'round') coordinator.queueRound(f.coordinatorVerdict);
      else coordinator.queueCleanAudit(f.coordinatorVerdict);
    }

    const record = await runRealReplayAndPersist({
      coordinator,
      coordinatorVersion: 'live-test-v2-misses',
      providerModel: 'test-provider/test-model',
      rubricHash: 'r'.repeat(64),
      benchmarkStorePath: storePath,
      minSampleCountRequired: 5,
      agreementRateThreshold: 0.5,
    });

    assert.equal(record.falseCleanCount, 1, 'the false-clean-01 case is a genuine miss for this coordinator');
    assert.throws(() => assertAutoModeAllowed(record), /hard zero/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
