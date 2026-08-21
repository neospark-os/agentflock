export type Severity = 'low' | 'medium' | 'high' | 'critical';

export const SEVERITY_ORDER: Record<Severity, number> = { low: 0, medium: 1, high: 2, critical: 3 };

export interface Finding {
  id: string;
  severity: Severity;
  status: 'open' | 'resolved';
  // PR3: the reviewer's structured findings sidecar (plan §3.3) proposes
  // file/line/rule; the orchestrator (Journal.matchOrCreateFinding) is
  // what actually assigns `id` from those, fuzzy-matching against prior
  // rounds. Optional so PR1's hand-built fixture findings (severity+status
  // only) remain valid -- these fields are populated by
  // RealEvidenceCollector, never required of a caller constructing
  // StageEvidence by hand for a test.
  file?: string;
  line?: number;
  rule?: string;
  message?: string;
}

// One changed file's diff, or an exclusion note in place of its actual
// content (plan §3.3: "excluded files removed before payload
// construction" -- egress exclusion happens HERE, before the evidence
// bundle a coordinator prompt is built from even exists, not just via
// HttpCoordinator's own redaction pass downstream).
export interface FileDiff {
  path: string;
  diff: string;
  excluded: boolean;
}

export interface VerificationResult {
  command: string;
  args: string[];
  exitCode: number;
  output: string;
}

// Plan §3.3: gathered by the orchestrator itself, independent of what
// either agent reports -- real collection (git diff, orchestrator-run
// verification commands, the reviewer's structured findings sidecar) is
// PR2/PR3 scope. PR1 tests exclusively against FakeEvidenceCollector,
// exercising the mechanical candidateClean predicate (Orchestrator.ts)
// against every branch it needs to cover.
export interface StageEvidence {
  reviewerDecision: 'CLEAN' | 'needs_changes';
  verificationExitCodes: number[];
  findings: Finding[];
  severityThreshold: Severity;
  pathsTouched: string[];
  allowedPaths: string[]; // simple prefix-match globs for PR1; real glob matching is PR2/PR3 scope
  reviewerMutatedTree: boolean;
  // PR3 additions -- optional so FakeEvidenceCollector and every existing
  // hand-built test fixture remain valid without changes.
  fileDiffs?: FileDiff[];
  verificationResults?: VerificationResult[];
}

export interface EvidenceCollector {
  collect(runId: string, stageId: string): Promise<StageEvidence>;
  // PR3: called by the orchestrator between the builder's turn resolving
  // and the reviewer's turn being dispatched (Orchestrator.driveStage) --
  // gives a real collector a snapshot point to measure "did the
  // REVIEWER'S OWN turn introduce tree mutations" against, distinct from
  // the builder's (expected) changes. Optional: FakeEvidenceCollector and
  // any collector that doesn't need this distinction can omit it.
  snapshotBeforeReviewer?(runId: string, stageId: string): Promise<void>;
}
