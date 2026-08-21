import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateVerdict } from '../src/coordinator/validate.js';
import { FailClosed } from '../src/coordinator/types.js';

function expectFailClosed(fn: () => unknown, label: string) {
  assert.throws(
    fn,
    (err: unknown) => err instanceof FailClosed && err.reason === 'malformed',
    label
  );
}

test('validateVerdict: accepts a well-formed round verdict', () => {
  const v = validateVerdict({ context: 'round', decision: 'continue', reasons: ['ok'], rubric_scores: { convergence: 1 } }, 'round');
  assert.equal(v.decision, 'continue');
});

test('validateVerdict: accepts a well-formed clean_audit verdict', () => {
  const v = validateVerdict({ context: 'clean_audit', decision: 'no_objection', reasons: [] }, 'clean_audit');
  assert.equal(v.decision, 'no_objection');
});

test('validateVerdict: stage_clean is never legal, even as a clean_audit decision', () => {
  expectFailClosed(
    () => validateVerdict({ context: 'clean_audit', decision: 'stage_clean', reasons: ['looks done'] }, 'clean_audit'),
    'stage_clean must be rejected -- this is the rev1 authority bug, must never regress'
  );
});

test('validateVerdict: round verdict missing rubric_scores is rejected', () => {
  expectFailClosed(
    () => validateVerdict({ context: 'round', decision: 'continue', reasons: ['ok'] }, 'round'),
    'missing rubric_scores'
  );
});

test('validateVerdict: round verdict with wrong-typed rubric_scores is rejected', () => {
  expectFailClosed(
    () => validateVerdict({ context: 'round', decision: 'continue', reasons: ['ok'], rubric_scores: 'nope' }, 'round'),
    'wrong-typed rubric_scores'
  );
});

test('validateVerdict: clean_audit missing reasons is rejected', () => {
  expectFailClosed(
    () => validateVerdict({ context: 'clean_audit', decision: 'no_objection' }, 'clean_audit'),
    'missing reasons'
  );
});

test('validateVerdict: a non-string element inside reasons[] is rejected', () => {
  expectFailClosed(
    () => validateVerdict({ context: 'round', decision: 'continue', reasons: ['ok', 42], rubric_scores: {} }, 'round'),
    'non-string reasons element'
  );
});

test('validateVerdict: an unexpected top-level field is rejected', () => {
  expectFailClosed(
    () =>
      validateVerdict(
        { context: 'round', decision: 'continue', reasons: ['ok'], rubric_scores: {}, extra_field: 'sneaky' },
        'round'
      ),
    'unexpected top-level field'
  );
});

test('validateVerdict: an illegal round decision is rejected', () => {
  expectFailClosed(
    () => validateVerdict({ context: 'round', decision: 'do_whatever', reasons: [], rubric_scores: {} }, 'round'),
    'illegal round decision'
  );
});

test('validateVerdict: context mismatch is rejected', () => {
  expectFailClosed(
    () => validateVerdict({ context: 'clean_audit', decision: 'no_objection', reasons: [] }, 'round'),
    'context mismatch between what was requested and what was returned'
  );
});
