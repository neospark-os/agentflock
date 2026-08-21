import type { CleanAuditVerdict, CoordinatorVerdict, RoundVerdict, VerdictContext } from '../journal/Journal.js';

export type { CleanAuditVerdict, CoordinatorVerdict, RoundVerdict, VerdictContext };

export type FailClosedReason = 'timeout' | 'provider_error' | 'malformed';

export class FailClosed extends Error {
  reason: FailClosedReason;
  detail: unknown;
  constructor(reason: FailClosedReason, detail: unknown) {
    super(`fail-closed: ${reason}`);
    this.reason = reason;
    this.detail = detail;
  }
}

// Plan §3.4: advisory only, by construction -- the coordinator's output
// TYPE structurally cannot express "stage_clean" in either arm. Completion
// is a fact the orchestrator computes (Orchestrator.candidateClean); the
// coordinator can only decline to object or escalate.
export interface Coordinator {
  round(prompt: string): Promise<RoundVerdict>;
  cleanAudit(prompt: string): Promise<CleanAuditVerdict>;
}
