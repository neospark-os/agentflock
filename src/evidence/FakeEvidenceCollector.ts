import type { EvidenceCollector, StageEvidence } from './types.js';

// A queue of canned StageEvidence per (runId, stageId), keyed in call
// order -- mirrors FakeCoordinator's shape so tests read consistently.
export class FakeEvidenceCollector implements EvidenceCollector {
  private queue: StageEvidence[] = [];

  queueEvidence(e: StageEvidence): void {
    this.queue.push(e);
  }

  async collect(_runId: string, _stageId: string): Promise<StageEvidence> {
    const next = this.queue.shift();
    if (!next) throw new Error('FakeEvidenceCollector.collect: queue exhausted, test must queue evidence per call');
    return next;
  }
}
