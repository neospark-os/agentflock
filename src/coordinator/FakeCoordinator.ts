import type { Coordinator, CleanAuditVerdict, RoundVerdict } from './types.js';

// Deterministic Coordinator double for orchestrator tests -- a queue of
// canned verdicts (or errors) to return, so tests can drive every branch
// of the state machine (continue/interrupt/escalate, no_objection/escalate,
// fail-closed on a thrown error) without any network call.
export class FakeCoordinator implements Coordinator {
  private roundQueue: Array<RoundVerdict | Error> = [];
  private cleanAuditQueue: Array<CleanAuditVerdict | Error> = [];

  queueRound(v: RoundVerdict | Error): void {
    this.roundQueue.push(v);
  }
  queueCleanAudit(v: CleanAuditVerdict | Error): void {
    this.cleanAuditQueue.push(v);
  }

  async round(_prompt: string): Promise<RoundVerdict> {
    const next = this.roundQueue.shift();
    if (!next) throw new Error('FakeCoordinator.round: queue exhausted, test must queue a verdict per call');
    if (next instanceof Error) throw next;
    return next;
  }

  async cleanAudit(_prompt: string): Promise<CleanAuditVerdict> {
    const next = this.cleanAuditQueue.shift();
    if (!next) throw new Error('FakeCoordinator.cleanAudit: queue exhausted, test must queue a verdict per call');
    if (next instanceof Error) throw next;
    return next;
  }
}
