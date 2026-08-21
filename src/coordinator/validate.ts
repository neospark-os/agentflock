import { FailClosed } from './types.js';
import type { CleanAuditVerdict, RoundVerdict, VerdictContext } from '../journal/Journal.js';

// Ported from s0-spike/coordinator-client.mjs's validateVerdict, verified
// there against a mock server (15/15 checks, including the negative cases
// that catch a model asserting the illegal `stage_clean` value). This is
// the schema gate every coordinator response -- real provider or mock --
// must pass before its verdict is trusted.
const ROUND_DECISIONS = new Set(['continue', 'interrupt', 'escalate']);
const AUDIT_DECISIONS = new Set(['no_objection', 'escalate']);

const ALLOWED_KEYS: Record<VerdictContext, Set<string>> = {
  round: new Set(['context', 'decision', 'reasons', 'rubric_scores']),
  clean_audit: new Set(['context', 'decision', 'reasons']),
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

export function validateVerdict(parsed: unknown, context: 'round'): RoundVerdict;
export function validateVerdict(parsed: unknown, context: 'clean_audit'): CleanAuditVerdict;
export function validateVerdict(parsed: unknown, context: VerdictContext): RoundVerdict | CleanAuditVerdict {
  if (!isPlainObject(parsed)) {
    throw new FailClosed('malformed', 'not an object');
  }
  if (parsed.context !== context) {
    throw new FailClosed('malformed', `context mismatch: expected ${context}, got ${String(parsed.context)}`);
  }

  const allowed = ALLOWED_KEYS[context];
  const unexpected = Object.keys(parsed).filter((k) => !allowed.has(k));
  if (unexpected.length) {
    throw new FailClosed('malformed', `unexpected field(s) for ${context}: ${unexpected.join(', ')}`);
  }

  if (!isStringArray(parsed.reasons)) {
    throw new FailClosed('malformed', `${context} verdict missing or invalid reasons (must be string[])`);
  }

  if (context === 'round') {
    if (!ROUND_DECISIONS.has(parsed.decision as string)) {
      throw new FailClosed('malformed', `illegal round decision: ${String(parsed.decision)}`);
    }
    if (!isPlainObject(parsed.rubric_scores)) {
      throw new FailClosed('malformed', 'round verdict missing or invalid rubric_scores (must be an object)');
    }
    for (const [k, v] of Object.entries(parsed.rubric_scores)) {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new FailClosed('malformed', `rubric_scores.${k} is not a finite number`);
      }
    }
    return {
      context: 'round',
      decision: parsed.decision as RoundVerdict['decision'],
      reasons: parsed.reasons,
      rubric_scores: parsed.rubric_scores as Record<string, number>,
    };
  }

  // clean_audit
  if (!AUDIT_DECISIONS.has(parsed.decision as string)) {
    throw new FailClosed('malformed', `illegal clean_audit decision: ${String(parsed.decision)}`);
  }
  // stage_clean must never be a legal value in EITHER arm -- assert the
  // negative case directly, not just "did it match the allowed set."
  if (parsed.decision === 'stage_clean') {
    throw new FailClosed('malformed', 'stage_clean is not a legal coordinator output');
  }
  return {
    context: 'clean_audit',
    decision: parsed.decision as CleanAuditVerdict['decision'],
    reasons: parsed.reasons,
  };
}
