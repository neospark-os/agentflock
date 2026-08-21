import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertAutoModeAllowed, AutoModeRefused, type BenchmarkRecord, type ExpectedProvenance } from '../src/benchmark/autoModeGate.js';
import { computeCoordinatorPromptHash } from '../src/coordinator/promptTemplate.js';

// coordinatorPromptHash is now ALWAYS checked against the live shared
// template (review finding: "auto-mode evidence is not bound to the
// current... prompt... values") -- a fixture using an arbitrary hex
// string here would fail every "should pass" test for the wrong reason,
// so every fixture uses the REAL current template hash.
function validRecord(overrides: Partial<BenchmarkRecord> = {}): BenchmarkRecord {
  return {
    coordinatorVersion: 'test-model-v1',
    sampleCount: 500,
    falseCleanCount: 0,
    agreementRate: 0.95,
    minSampleCountRequired: 300,
    agreementRateThreshold: 0.9,
    providerModel: 'test-provider/test-model',
    coordinatorPromptHash: computeCoordinatorPromptHash(),
    rubricHash: 'b'.repeat(64),
    suiteVersion: '1',
    suiteHash: 'c'.repeat(64),
    generatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function matchingExpected(overrides: Partial<ExpectedProvenance> = {}): ExpectedProvenance {
  return {
    providerModel: 'test-provider/test-model',
    rubricHash: 'b'.repeat(64),
    suiteVersion: '1',
    suiteHash: 'c'.repeat(64),
    ...overrides,
  };
}

test('assertAutoModeAllowed: refuses outright with no benchmark record at all', () => {
  assert.throws(() => assertAutoModeAllowed(null), AutoModeRefused);
  assert.throws(() => assertAutoModeAllowed(undefined), AutoModeRefused);
});

test('assertAutoModeAllowed: refuses when minSampleCountRequired is unpopulated (zero) -- a threshold with no minimum sample count is not a gate', () => {
  assert.throws(() => assertAutoModeAllowed(validRecord({ minSampleCountRequired: 0 })), /minSampleCountRequired is not populated/);
});

test('assertAutoModeAllowed: refuses when agreementRateThreshold is unpopulated', () => {
  assert.throws(() => assertAutoModeAllowed(validRecord({ agreementRateThreshold: 0 })), /agreementRateThreshold is not populated/);
});

test('assertAutoModeAllowed: refuses on ANY false-clean count, even one -- a hard zero bar, not a threshold', () => {
  assert.throws(() => assertAutoModeAllowed(validRecord({ falseCleanCount: 1 })), /false-clean.*hard zero/);
});

test('assertAutoModeAllowed: refuses when sample count is below the required minimum, even with zero false-cleans', () => {
  assert.throws(() => assertAutoModeAllowed(validRecord({ sampleCount: 10, minSampleCountRequired: 300 })), /below the required minimum/);
});

test('assertAutoModeAllowed: refuses when agreement rate is below threshold', () => {
  assert.throws(() => assertAutoModeAllowed(validRecord({ agreementRate: 0.5, agreementRateThreshold: 0.9 })), /below the required threshold/);
});

test('assertAutoModeAllowed: a genuinely populated, zero-false-clean, sufficient-sample, high-agreement record passes', () => {
  assert.doesNotThrow(() => assertAutoModeAllowed(validRecord()));
});

test('assertAutoModeAllowed: refuses when provenance is missing, even with otherwise-passing numbers -- a record with no provenance cannot be trusted as current', () => {
  assert.throws(() => assertAutoModeAllowed(validRecord({ providerModel: '' })), /provenance field "providerModel" is not populated/);
  assert.throws(() => assertAutoModeAllowed(validRecord({ coordinatorPromptHash: '' })), /provenance field "coordinatorPromptHash" is not populated/);
  assert.throws(() => assertAutoModeAllowed(validRecord({ rubricHash: '' })), /provenance field "rubricHash" is not populated/);
  assert.throws(() => assertAutoModeAllowed(validRecord({ suiteVersion: '' })), /provenance field "suiteVersion" is not populated/);
  assert.throws(() => assertAutoModeAllowed(validRecord({ suiteHash: '' })), /provenance field "suiteHash" is not populated/);
  assert.throws(() => assertAutoModeAllowed(validRecord({ generatedAt: 0 })), /generatedAt is not populated/);
});

test('assertAutoModeAllowed: refuses when coordinatorPromptHash does not match the CURRENT live prompt template, even with everything else valid', () => {
  assert.throws(() => assertAutoModeAllowed(validRecord({ coordinatorPromptHash: 'd'.repeat(64) })), /coordinatorPromptHash does not match the CURRENT/);
});

test('assertAutoModeAllowed: with a matching "expected" provenance, a genuinely current record still passes', () => {
  assert.doesNotThrow(() => assertAutoModeAllowed(validRecord(), matchingExpected()));
});

test('assertAutoModeAllowed: refuses when providerModel does not match the group\'s CURRENT coordinator config -- a record for a different model must not unlock this one', () => {
  assert.throws(
    () => assertAutoModeAllowed(validRecord(), matchingExpected({ providerModel: 'openrouter/some-other-model' })),
    /providerModel .* does not match the group's CURRENT coordinator/
  );
});

test('assertAutoModeAllowed: refuses when rubricHash does not match the group\'s CURRENT rubric content -- an edited rubric invalidates the old benchmark', () => {
  assert.throws(() => assertAutoModeAllowed(validRecord(), matchingExpected({ rubricHash: 'z'.repeat(64) })), /rubricHash does not match/);
});

test('assertAutoModeAllowed: refuses when suiteVersion or suiteHash does not match the CURRENT replay suite -- a changed suite invalidates the old benchmark', () => {
  assert.throws(() => assertAutoModeAllowed(validRecord(), matchingExpected({ suiteVersion: '2' })), /suiteVersion .* does not match/);
  assert.throws(() => assertAutoModeAllowed(validRecord(), matchingExpected({ suiteHash: 'z'.repeat(64) })), /suiteHash does not match/);
});

test('assertAutoModeAllowed: with no "expected" argument at all, provenance MATCHING is not checked (only the live prompt-template hash, always checked, and populatedness) -- callers that don\'t know the current config yet still get that baseline', () => {
  assert.doesNotThrow(() => assertAutoModeAllowed(validRecord()));
});
