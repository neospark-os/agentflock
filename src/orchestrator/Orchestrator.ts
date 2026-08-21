import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  Journal,
  MANIFEST_SCHEMA_VERSION,
  type Nonce,
  type Manifest,
  type Role,
  type Cadence,
  type GateKind,
  type PendingApprovalRow,
  type ApprovalRecord,
  type CoordinatorVerdict,
  type VerdictContext,
  type FindingRow,
} from '../journal/Journal.js';
import type { Runtime } from '../runtime/types.js';
import type { Coordinator } from '../coordinator/types.js';
import { FailClosed } from '../coordinator/types.js';
import type { EvidenceCollector, StageEvidence } from '../evidence/types.js';
import { SEVERITY_ORDER } from '../evidence/types.js';
import { composeCoordinatorPrompt as sharedComposeCoordinatorPrompt } from '../coordinator/promptTemplate.js';

export type { Cadence } from '../journal/Journal.js';

export type StageOutcome = 'complete' | 'waiting_human' | 'pending_approval' | 'aborted';

export interface DispatchOutcome {
  status: 'dispatched' | 'rejected';
  reason?: string;
}

export interface AwaitManifestOutcome {
  status: 'accepted' | 'already_accepted' | 'timeout' | 'rejected' | 'aborted';
  reason?: string;
}

export interface ApprovalGate {
  kind: GateKind;
  stageId: string;
  signature: string;
  detail: Record<string, unknown>;
}

export interface RunStageResult {
  outcome: StageOutcome;
  reason?: string;
  rounds: number;
  gate?: ApprovalGate;
}

// Plan §3.5: how much AUTHORITY the coordinator's verdict has -- distinct
// from cadence (how OFTEN a human looks). 'shadow' is the mandatory
// default for a group that has never been promoted: the coordinator is
// still CALLED and its verdict still durably recorded (so a replay/
// benchmark harness has something to score), but the verdict does not
// drive the state machine at all -- the orchestrator instead applies the
// plan's own fallback rule, "always continue until round cap or reviewer
// CLEAN." 'supervised' and 'auto' both let the coordinator's verdict
// drive the decision (the SAME state-machine logic); the difference
// between them is a promotion/tracking distinction (§3.5's benchmark
// gates), not a different runtime branch.
export type CoordinatorMode = 'shadow' | 'supervised' | 'auto';

export interface OrchestratorOptions {
  maxRounds?: number;
  // Review finding ("the exported Orchestrator still defaults to
  // unrestricted auto"): this used to be optional, defaulting to 'auto'
  // -- meaning any caller constructing an Orchestrator directly (not
  // through GroupRunner, the only place that used to enforce the plan's
  // "every group starts in shadow" policy) got full ungated coordinator
  // authority with zero code stating that was intended. Required now --
  // every call site must state its own mode explicitly. There is no
  // default to fall back on; TypeScript refuses to compile a call site
  // that omits it.
  mode: CoordinatorMode;
  // Completion-plan finding ("include [the rubric's] content in
  // coordinator prompts"): the resolved rubric text (src/config/rubric.ts),
  // prepended to every coordinator call this instance makes. Optional --
  // a group with no rubric configured (or GroupRunner's own internal,
  // unused-by-callers Orchestrator, which has nothing rubric-shaped to
  // pass) simply omits it.
  rubricContent?: string;
}

export interface StageSpec {
  stageId: string;
  agents: { builder: string; reviewer: string };
  // Review finding ("agents receive only a nonce and role -- the stage
  // scope/task is never included in their prompts"): plan §3.7's stage
  // manifest `scope` field (a human-authored description of what this
  // stage is actually FOR) used to never reach a dispatched prompt at
  // all -- composeTaskBody only ever included a coordinator steer note,
  // which is empty on every round until a coordinator first interrupts.
  // A builder/reviewer's very FIRST turn, on a brand new stage, got
  // nothing but the bare nonce envelope. Optional so every existing
  // caller/test that doesn't care about this (constructs a StageSpec by
  // hand with no scope text) keeps working unchanged -- `undefined`
  // composes to an empty task body, the exact prior behavior.
  taskDescription?: string;
}

// Is `path` inside one of `allowedPrefixes`, treating each prefix as a
// directory boundary rather than a raw string prefix, and rejecting any
// path that escapes the repo root after normalization?
//
// Plain `path.startsWith(allowed)` (PR1's first pass) had two real holes:
//   1. Prefix collision: allowed=["backend/assessment"] would also match
//      "backend/assessment-extra/evil.ts" -- same string prefix, entirely
//      different, sibling directory. Fixed by requiring a '/' boundary (or
//      an exact match) right after the prefix.
//   2. Traversal: a diff path like "backend/assessment/../../secrets/x"
//      textually starts with "backend/assessment" as a raw string despite
//      actually resolving OUTSIDE it once '..' segments are applied.
//      Fixed by normalizing first and rejecting anything that still
//      escapes upward (starts with "..") or becomes absolute.
//
// Supports the glob suffixes plan §3.7's own config example documents
// (`paths: ["backend/assessment/**"]`) -- the second-pass fix only
// supported bare directory prefixes, so that DOCUMENTED syntax silently
// matched nothing at all (a config author following the plan's own
// example would have every path rejected as out-of-scope). This is
// deliberately NOT a full glob engine (no mid-pattern `*`/`**`, no
// bracket classes) -- just the two documented suffix forms:
//   - a bare prefix, or one ending in "/**": recursive -- matches the
//     directory itself and everything nested under it (identical
//     behavior either way; "/**" is accepted so the plan's own example
//     works, not because it changes the semantics).
//   - a prefix ending in "/*": matches only DIRECT children (exactly one
//     path segment deeper), not further-nested paths.
export function isPathInScope(path: string, allowedPatterns: string[]): boolean {
  const normalized = posix.normalize(path);
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return false; // escapes the repo root -- never in scope regardless of patterns
  }
  return allowedPatterns.some((pattern) => matchesScopePattern(normalized, pattern));
}

function matchesScopePattern(normalizedPath: string, pattern: string): boolean {
  if (pattern === '**') return true;
  if (pattern.endsWith('/**')) {
    return matchesRecursivePrefix(normalizedPath, pattern.slice(0, -3));
  }
  if (pattern.endsWith('/*')) {
    const base = trimTrailingSlash(pattern.slice(0, -2));
    if (!normalizedPath.startsWith(`${base}/`)) return false;
    const rest = normalizedPath.slice(base.length + 1);
    return rest.length > 0 && !rest.includes('/'); // exactly one segment deep
  }
  return matchesRecursivePrefix(normalizedPath, pattern);
}

function matchesRecursivePrefix(normalizedPath: string, prefix: string): boolean {
  const trimmed = trimTrailingSlash(prefix);
  return normalizedPath === trimmed || normalizedPath.startsWith(`${trimmed}/`);
}

function trimTrailingSlash(s: string): string {
  return s.endsWith('/') ? s.slice(0, -1) : s;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// Standalone form of the plan §3.2 mechanical predicate -- pure function
// of `evidence`, no orchestrator state involved. Exported so PR3's
// benchmark/replay-suite harness (src/benchmark/) can score fixtures
// against the EXACT SAME logic production code uses, without needing to
// construct a full Orchestrator (which requires a Journal/Runtime/
// Coordinator/EvidenceCollector it has no use for). Orchestrator's own
// computeCandidateClean method (below) delegates to this.
export function computeCandidateClean(evidence: StageEvidence): boolean {
  if (evidence.reviewerDecision !== 'CLEAN') return false;
  if (evidence.verificationExitCodes.some((code) => code !== 0)) return false;
  const thresholdRank = SEVERITY_ORDER[evidence.severityThreshold];
  const hasBlockingOpenFinding = evidence.findings.some((f) => f.status === 'open' && SEVERITY_ORDER[f.severity] >= thresholdRank);
  if (hasBlockingOpenFinding) return false;
  const outOfScope = evidence.pathsTouched.some((path) => !isPathInScope(path, evidence.allowedPaths));
  if (outOfScope) return false;
  if (evidence.reviewerMutatedTree) return false;
  return true;
}

// Design correction (review round, 2026-08-20): a human editing a turn
// gate's prompt must not be able to touch the nonce/protocol envelope at
// all -- not "must not be able to move/duplicate/replace it after passing
// a substring check" (the previous `promptEnvelopeIntact` approach), which
// can only ever detect specific tampering shapes someone thought to check
// for, never rule out the whole class. The structural fix: an edit
// operates ONLY on a TASK BODY, a plain opaque string. The envelope is
// generated here, exclusively, and spliced onto the task body at a FIXED
// position every single time a prompt is assembled -- default or edited,
// fresh or replayed after a crash. There is no code path by which edited
// text ever becomes part of the envelope, so there is nothing left to
// validate; the guarantee comes from what the edit is allowed to touch,
// not from inspecting what it produced.
function composeEnvelope(nonce: Nonce, role: Role): string {
  return `nonce: ${JSON.stringify(nonce)}\n[${role} turn]`;
}

// Review finding ("agents receive only a nonce and role -- the stage
// scope/task is never included"): `taskDescription` (from the stage
// manifest's own `scope` field, threaded through via StageSpec) is now
// ALWAYS included when present, not just a coordinator steer note --
// every dispatched turn on a stage carries what that stage is actually
// for, from its very first round, not only once a coordinator happens to
// interrupt.
// Completion-plan finding ("agents receive only a nonce and role -- the
// stage scope/task is never included... replace the empty task body with
// role-specific instructions"): the task body now carries the round
// number, prior OPEN findings still outstanding from an earlier round
// (read from the durable finding registry -- Journal.matchOrCreateFinding,
// PR3 -- so a builder/reviewer actually sees what still needs fixing
// instead of starting each round from nothing), and role-specific
// instructions: the reviewer gets an explicit no-mutation instruction and
// the exact structured-findings JSON contract RealEvidenceCollector's
// parseReviewerArtifact actually expects (so its own output can be
// understood at all -- there was previously no code path telling a real
// reviewer what shape to respond in).
function composeTaskBody(
  taskDescription: string | undefined,
  steerNote: string | null,
  role: Role,
  round: number,
  priorOpenFindings: FindingRow[]
): string {
  const parts: string[] = [];
  if (taskDescription) parts.push(taskDescription);
  parts.push(`Round: ${round}.`);
  if (role === 'reviewer') {
    parts.push(
      'You are the REVIEWER for this round. Inspect the builder\'s changes (e.g. via `git diff` against HEAD) -- do NOT modify any files yourself; this turn is review-only.'
    );
    parts.push(
      'Respond with a JSON object of this exact shape (additional surrounding text is fine, but the object itself must be valid JSON): ' +
        '{"decision":"CLEAN"|"needs_changes","findings":[{"severity":"low"|"medium"|"high"|"critical","file":"<path>","line":<integer>,"rule":"<short-id>","message":"<optional>","status":"open"|"resolved"}]}.'
    );
  }
  if (priorOpenFindings.length > 0) {
    const lines = priorOpenFindings.map((f) => `- [${f.severity}] ${f.file}:${f.line} (${f.rule})`);
    parts.push(`Findings from a previous round still OPEN:\n${lines.join('\n')}`);
  }
  if (steerNote) parts.push(steerNote);
  return parts.join('\n\n');
}

function assemblePrompt(envelope: string, taskBody: string): string {
  return taskBody ? `${taskBody}\n${envelope}` : envelope;
}

// The deterministic state machine from plan §3.2/§2, driving:
// IDLE -> BUILDER_TURN -> AWAIT_BUILD_MANIFEST -> REVIEWER_TURN
//      -> AWAIT_REVIEW_MANIFEST -> EVIDENCE_COLLECT
//      -> (candidate_clean=false) COORDINATOR_ADVISE -> continue/interrupt/escalate
//      -> (candidate_clean=true)  COORDINATOR_AUDIT  -> no_objection/escalate
//
// State is DERIVED from the journal's turns/verdicts/waiting_human/
// stage_complete/steer_notes tables (Orchestrator holds no separate
// "current phase" field) -- a second source of truth for the same fact is
// exactly the kind of thing that drifts and lies. That's also what makes
// resume() possible: everything
// needed to keep driving a crashed stage forward is reconstructible from
// the journal plus live runtime state, not from in-memory fields that die
// with the process.
export class Orchestrator {
  private maxRounds: number;
  private mode: CoordinatorMode;
  private rubricContent: string | undefined;

  constructor(
    private journal: Journal,
    private runtime: Runtime,
    private coordinator: Coordinator,
    private evidence: EvidenceCollector,
    opts: OrchestratorOptions
  ) {
    this.maxRounds = opts.maxRounds ?? 5;
    // No default -- opts.mode is required (see OrchestratorOptions's own
    // doc for why). GroupRunner's own product policy ("every group starts
    // in shadow mode," plan §3.5) still lives one layer out, in
    // GroupRunner.start() -- this constructor just no longer has an
    // implicit fallback for a caller that skips the question entirely.
    this.mode = opts.mode;
    this.rubricContent = opts.rubricContent;
  }

  getMode(): CoordinatorMode {
    return this.mode;
  }

  // The mode actually in effect for THIS run right now -- the instance's
  // own configured mode, UNLESS a durable per-run demotion
  // (Journal.setModeOverride) has since overridden it. Review-fix ("real
  // supervised approval and automatic demotion to shadow on any observed
  // false-clean"): a human rejecting a supervised clean_audit verdict
  // (rejectVerdict, below) records this override, and it must survive a
  // restart -- an in-memory-only field on this instance could not. getMode()
  // deliberately still reports the STATIC configured mode (unchanged,
  // backward compatible with every existing caller) -- this is a separate,
  // internal query used only where driveStage actually needs to know what
  // governs the NEXT decision.
  private getEffectiveMode(runId: string): CoordinatorMode {
    return this.journal.getModeOverride(runId) ?? this.mode;
  }

  // Control cadence (human feedback, 2026-08-20): how OFTEN a human is
  // asked to intervene -- deliberately independent of coordinator.mode
  // (shadow|supervised|auto), which governs how much AUTHORITY the
  // coordinator has. Only ever called on the human's behalf (the web UI in
  // PR4, or a human-driven CLI/test in the meantime); builder, reviewer,
  // and coordinator code paths have no access to this method, which is
  // what makes "only the human can change cadence" true structurally.
  // `revertAtStageId`, when given, makes this a TEMPORARY escalation:
  // once that stage completes, cadence automatically reverts to
  // 'milestone' (see maybeRevertCadence, called from driveMilestones).
  setCadence(runId: string, cadence: Cadence, revertAtStageId: string | null = null): void {
    const before = this.journal.getCadence(runId);
    // Atomic (review-round fix): the cadence write and its audit event
    // must land together, not as two independent calls a failure could
    // land between.
    this.journal.setCadenceWithAudit(runId, cadence, revertAtStageId, {
      fromCadence: before.cadence,
      toCadence: cadence,
      revertAtStageId,
    });
  }

  getCadence(runId: string) {
    return this.journal.getCadence(runId);
  }

  // Review finding ("the UI lacks... steer-both"): a human can now inject
  // a steer note DIRECTLY, not only ever as a side effect of a
  // coordinator 'interrupt' verdict (driveStage's own round-context
  // branch). Durable (Journal.setSteerNote is the same upsert either
  // path uses) and applied the identical way: prepended to BOTH agents'
  // next dispatched prompts, cleared automatically once baked into a
  // round (see driveStage). Meaningful at any point a stage is not
  // already complete -- including while a round is still in flight (it
  // will be picked up on the round's NEXT turn, not retroactively).
  setSteerNote(runId: string, stageId: string, note: string): void {
    this.journal.setSteerNote(runId, stageId, note);
  }

  // Approves a gate. The caller MUST pass the signature of the gate it
  // actually reviewed (from getPendingApproval()/the `gate` field on a
  // pending_approval RunStageResult) -- approve() verifies it still
  // matches what's CURRENTLY pending before recording anything. Without
  // this check, a stale approve() call (issued against a gate the human
  // saw a moment ago, but which the system has since moved past -- e.g.
  // after a crash+resume+cadence-relaxation cleared it and a different
  // gate became current) could silently authorize a DIFFERENT gate the
  // human never actually reviewed.
  //
  // `editedTaskBody`, only meaningful for a 'turn' gate, is a plain task
  // body -- never a full prompt, so there is no envelope for it to touch
  // (see composeEnvelope/assemblePrompt's own note). The FULL prompt this
  // approval authorizes (envelope + whichever task body applies) is
  // hashed and stored as `approvedPromptHash` -- a distinct, permanent
  // fact from `reviewedTaskBodyHash` (what was shown at review time):
  // review and approval-of-dispatch are two different moments, and now
  // two different durable records.
  //
  // Approving + its audit event are ATOMIC (Journal.recordApprovalDecision)
  // and durable/permanent (the approvals table is append-only) -- neither
  // resumes execution by itself; the caller must still invoke
  // resume()/resumeMilestones(). This split is what makes "a restart
  // preserves cadence and any pending approval" true even for an approval
  // that was granted but never acted on before a crash.
  approve(runId: string, signature: string, editedTaskBody: string | null = null): void {
    const current = this.journal.getPendingApproval(runId);
    if (!current || current.signature !== signature) {
      throw new Error(
        `approve: the pending approval for run ${runId} is no longer "${signature}" ` +
          `(${current ? `it is now "${current.signature}"` : 'nothing is currently pending'}) -- ` +
          `re-fetch the current gate before approving; do not approve a gate you have not just observed`
      );
    }

    let reviewedTaskBodyHash: string | null = null;
    let approvedPromptHash: string | null = null;
    if (current.gateKind === 'turn') {
      const reviewedTaskBody = current.detail.taskBody as string;
      reviewedTaskBodyHash = sha256(reviewedTaskBody);
      const nonce: Nonce = {
        runId,
        stageId: current.stageId,
        turnId: current.detail.turnId as string,
        role: current.detail.role as Role,
      };
      const finalTaskBody = editedTaskBody ?? reviewedTaskBody;
      approvedPromptHash = sha256(assemblePrompt(composeEnvelope(nonce, nonce.role), finalTaskBody));
    } else if (editedTaskBody !== null) {
      throw new Error(`approve: editedTaskBody is only meaningful for a 'turn' gate (this is a '${current.gateKind}' gate)`);
    }

    const result = this.journal.recordApprovalDecision(
      runId,
      signature,
      current.gateKind,
      current.stageId,
      editedTaskBody,
      reviewedTaskBodyHash,
      approvedPromptHash,
      { signature, gateKind: current.gateKind, stageId: current.stageId, edited: editedTaskBody !== null, reviewedTaskBodyHash, approvedPromptHash }
    );
    void result; // { inserted: false } on an identical retry -- still a success, just not a NEW audit event (see recordApprovalDecision)
  }

  getPendingApproval(runId: string): PendingApprovalRow | null {
    return this.journal.getPendingApproval(runId);
  }

  getApprovalHistory(runId: string): ApprovalRecord[] {
    return this.journal.getApprovalHistory(runId);
  }

  getAuditEvents(runId: string) {
    return this.journal.getAuditEvents(runId);
  }

  // Lets a human override a 'turn' gate's TASK BODY before approving it
  // ("inspect/edit the prompt, approve" -- the turn-cadence bullet in the
  // feedback). Must reference the currently-pending signature, same
  // staleness guard as approve(). The override is recorded at approval
  // time (recordApprovalDecision's editedTaskBody), not stored as separate
  // mutable state -- there is nothing to lose in a crash between "edit"
  // and "approve" because there is no durable fact yet until approve() is
  // called; this method is purely a convenience that lets a caller
  // inspect/prepare an edit before deciding to approve.
  editAndApprove(runId: string, signature: string, editedTaskBody: string): void {
    this.approve(runId, signature, editedTaskBody);
  }

  // Shared signature-matching guard used by every gate check: an existing
  // pending_approval row for a DIFFERENT signature is stale -- either it
  // was already approved and simply hasn't been overwritten yet (approving
  // a gate does not eagerly clear the cache row; see the schema v4 note),
  // or it's a leftover from a run whose invariant ("blocked on at most one
  // thing") should mean this never happens in practice. Either way, an
  // approved-and-stale row must never be read as "something else is
  // blocking this run" -- only a genuinely UNAPPROVED different-signature
  // row is worth surfacing that way, and even that should not normally
  // occur.
  private async describeUnrelatedBlock(runId: string, existing: PendingApprovalRow): Promise<ApprovalGate | null> {
    if (this.journal.getApproval(runId, existing.signature)) {
      this.journal.clearPendingApproval(runId); // stale + already approved -- safe to discard
      return null;
    }
    return { kind: existing.gateKind, stageId: existing.stageId, signature: existing.signature, detail: existing.detail };
  }

  // 'turn' cadence: pause before EVERY builder/reviewer dispatch, with the
  // prompt that would be sent included in the gate's detail (`prompt`) so
  // a human/UI can actually inspect it, per the feedback ("inspect/edit
  // the prompt, approve, steer, skip, or escalate") -- P1 fix: the
  // previous version only stored {turnId, role}, which cannot support
  // reviewing or editing what's about to be dispatched. Returns either a
  // blocking gate, or the prompt text to actually use (the human's edited
  // version if one was recorded, otherwise the default). Never re-gates a
  // turn that's already been dispatched (journaled) -- a cadence change
  // mid-flight must not silently terminate or duplicate an in-progress
  // turn, only affect the NEXT one.
  private async checkTurnGate(
    runId: string,
    stageId: string,
    nonce: Nonce,
    role: Role,
    envelope: string,
    defaultTaskBody: string
  ): Promise<{ blocked: ApprovalGate } | { promptOverride: string | null }> {
    if (this.journal.getTurn(nonce)) return { promptOverride: null }; // already dispatched or further along -- never re-gate
    const signature = `turn:${stageId}:${nonce.turnId}:${role}`;
    const makeDetail = (taskBody: string) => ({ turnId: nonce.turnId, role, taskBody, prompt: assemblePrompt(envelope, taskBody) });

    const existing = this.journal.getPendingApproval(runId);
    if (existing && existing.signature !== signature) {
      const unrelated = await this.describeUnrelatedBlock(runId, existing);
      if (unrelated) return { blocked: unrelated };
      // fall through -- the stale row was cleared, re-evaluate fresh below
    }

    const approval = this.journal.getApproval(runId, signature);
    if (approval) {
      // P1 fix: `reviewedTaskBodyHash` is the hash of the BASE task body
      // the human was looking at when they reviewed this gate -- whether
      // they approved it as-is or edited it. Either way, the review
      // happened in the context of THAT base content. This check used to
      // only run when editedTaskBody was null, on the theory that an edit
      // "overrides" the base and so a changed base no longer matters --
      // but that's wrong: an edit is written relative to what the human
      // was looking at (e.g. "keep this steer note's focus, but also do
      // X"), and if the base has since changed to something else entirely
      // (a new steer note superseding the one the edit was reacting to),
      // the edit no longer reflects the current situation any more than
      // an un-edited approval would. A null hash means this approval
      // predates hash-tracking (a v3-migrated row) and is trusted as-is,
      // since there is no earlier reviewed text to compare against;
      // otherwise a mismatch -- edited or not -- means the base has
      // genuinely changed since review, and the old approval must NOT be
      // silently reused for different content -- a fresh gate (with the
      // new task body) is created instead.
      if (approval.reviewedTaskBodyHash !== null && approval.reviewedTaskBodyHash !== sha256(defaultTaskBody)) {
        const detail = makeDetail(defaultTaskBody);
        this.journal.createPendingApproval(runId, { kind: 'turn', stageId, signature, detail });
        return { blocked: { kind: 'turn', stageId, signature, detail } };
      }
      const finalTaskBody = approval.editedTaskBody ?? defaultTaskBody;
      const finalPrompt = assemblePrompt(envelope, finalTaskBody);
      // Defense in depth, not a real user-facing case: the envelope is
      // deterministic from (nonce, role), which never change for a fixed
      // turn, and the task body is either exactly what was reviewed (hash
      // just verified) or exactly the human's own edit -- so this should
      // always hold by construction. If it ever doesn't, that is an
      // internal bug worth failing closed on rather than silently
      // dispatching something the recorded approval doesn't actually
      // cover.
      if (approval.approvedPromptHash !== null && sha256(finalPrompt) !== approval.approvedPromptHash) {
        const detail = makeDetail(defaultTaskBody);
        return { blocked: { kind: 'turn', stageId, signature: `${signature}:integrity-mismatch`, detail } };
      }
      this.clearOwnPendingApproval(runId, signature);
      return { promptOverride: finalPrompt };
    }

    const cadence = this.journal.getCadence(runId).cadence;
    if (cadence !== 'turn') {
      this.recordGateRelaxedIfWasPending(runId, signature, 'turn', stageId, cadence);
      return { promptOverride: null };
    }

    const detail = makeDetail(defaultTaskBody);
    this.journal.createPendingApproval(runId, { kind: 'turn', stageId, signature, detail });
    return { blocked: { kind: 'turn', stageId, signature, detail } };
  }

  // Shared by all three gate kinds: clears OUR OWN cache row (only if it's
  // the one currently sitting there) once we've decided to proceed, so the
  // VERY NEXT gate check (e.g. the reviewer's, right after the builder's)
  // never mistakes a resolved row for something still blocking. This is
  // what closed the bug where relaxing cadence mid-round let the builder
  // through but then made the reviewer's own gate check see the builder's
  // stale row and misreport it as an unrelated block.
  private clearOwnPendingApproval(runId: string, signature: string): void {
    if (this.journal.getPendingApproval(runId)?.signature === signature) {
      this.journal.clearPendingApproval(runId);
    }
  }

  // Records a 'gate_relaxed' audit event ONLY if a gate for this exact
  // signature had actually been created and was still unapproved -- i.e.
  // a human would have seen it as blocking, and cadence changing is what
  // let it through instead of an explicit approval. Also performs the
  // same cache cleanup as the approval path.
  private recordGateRelaxedIfWasPending(runId: string, signature: string, kind: GateKind, stageId: string, cadenceNow: Cadence): void {
    const existing = this.journal.getPendingApproval(runId);
    if (existing?.signature === signature) {
      // Atomic (review-round fix): the cleanup and its audit event must
      // land together.
      this.journal.relaxGateWithAudit(
        runId,
        `cadence changed to '${cadenceNow}', which no longer requires this gate`,
        { signature, gateKind: kind, stageId }
      );
    }
  }

  // 'round' cadence: pause after a complete builder->reviewer->evidence->
  // coordinator cycle, before starting the next round. Relaxes (proceeds
  // without an explicit approval) whenever cadence is anything OTHER than
  // 'round' at check time -- including a TIGHTENING to 'turn', which
  // sounds backwards but isn't: 'turn' cadence gates every single
  // dispatch, so the very next call (round+1's builder turn-gate) will
  // immediately re-block anyway. Letting the round-gate itself relax in
  // that case costs nothing and avoids two gates fighting over the same
  // moment.
  private async checkRoundGate(runId: string, stageId: string, round: number): Promise<ApprovalGate | null> {
    const signature = `round:${stageId}:${round}`;
    const existing = this.journal.getPendingApproval(runId);
    if (existing && existing.signature !== signature) {
      const unrelated = await this.describeUnrelatedBlock(runId, existing);
      if (unrelated) return unrelated;
    }
    const approval = this.journal.getApproval(runId, signature);
    if (approval) {
      this.clearOwnPendingApproval(runId, signature);
      return null;
    }
    const cadence = this.journal.getCadence(runId).cadence;
    if (cadence !== 'round') {
      // 'round' is the only cadence that CREATES this gate kind, so any
      // OTHER cadence (including 'turn', which is stricter) means it's no
      // longer this specific gate's job to hold things up.
      this.recordGateRelaxedIfWasPending(runId, signature, 'round', stageId, cadence);
      return null;
    }
    const detail = { round };
    this.journal.createPendingApproval(runId, { kind: 'round', stageId, signature, detail });
    return { kind: 'round', stageId, signature, detail };
  }

  // Review-fix ("supervised mode currently equals auto"): a coordinator
  // verdict computed while this run's effective mode is 'supervised' does
  // NOT drive the state machine on its own -- unlike 'auto', which applies
  // it immediately. This gate must be cleared by an explicit human
  // approve() (or disputed via rejectVerdict) before the SAME verdict is
  // applied exactly as 'auto' would apply it (driveStage falls through to
  // the shared apply-the-verdict block once this returns { approved:
  // true }). Independent of cadence (turn/round/milestone) entirely --
  // this is authority over the COORDINATOR's decision, not how often a
  // human looks; a run at 'milestone' cadence in 'supervised' mode still
  // gates every single verdict.
  private async checkVerdictGate(
    runId: string,
    stageId: string,
    round: number,
    verdict: CoordinatorVerdict
  ): Promise<{ blocked: ApprovalGate } | { approved: true }> {
    const signature = `verdict:${stageId}:round-${round}`;
    const existing = this.journal.getPendingApproval(runId);
    if (existing && existing.signature !== signature) {
      const unrelated = await this.describeUnrelatedBlock(runId, existing);
      if (unrelated) return { blocked: unrelated };
    }
    if (this.journal.getApproval(runId, signature)) {
      this.clearOwnPendingApproval(runId, signature);
      return { approved: true };
    }
    const detail = { round, context: verdict.context, decision: verdict.decision, reasons: verdict.reasons };
    this.journal.createPendingApproval(runId, { kind: 'verdict', stageId, signature, detail });
    return { blocked: { kind: 'verdict', stageId, signature, detail } };
  }

  // Review-fix ("automatic demotion to shadow on any observed
  // false-clean"): the counterpart to approving a supervised 'verdict'
  // gate -- a human explicitly DISPUTES it instead. This is meaningful for
  // any verdict, but only a disputed clean_audit no_objection is a genuine
  // false-clean: the mechanical predicate AND the coordinator had both
  // already accepted the stage as clean, and a human caught what both
  // missed. That specific case durably demotes this run to 'shadow' (via
  // Journal.setModeOverride) -- every LATER round in this run is
  // coordinator-advisory-only until a human explicitly reconfigures it,
  // the same "err toward less autonomy after a real miss" policy plan
  // §3.5 describes. Either way, the stage does not complete here -- it
  // escalates to WAITING_HUMAN, exactly like a coordinator 'escalate'
  // would, so nothing is silently accepted out from under the rejection.
  rejectVerdict(runId: string, signature: string, reason: string): void {
    const current = this.journal.getPendingApproval(runId);
    if (!current || current.signature !== signature || current.gateKind !== 'verdict') {
      throw new Error(
        `rejectVerdict: the pending approval for run ${runId} is no longer a verdict gate with signature "${signature}" ` +
          `(${current ? `it is now "${current.signature}" (${current.gateKind})` : 'nothing is currently pending'})`
      );
    }
    const detail = current.detail as { round: number; context: VerdictContext; decision: string; reasons: string[] };
    this.journal.clearPendingApproval(runId);
    if (detail.context === 'clean_audit' && detail.decision === 'no_objection') {
      this.journal.recordAuditEvent(runId, {
        type: 'false_clean_observed',
        actor: 'human',
        reason,
        detail: { signature, stageId: current.stageId, round: detail.round },
      });
      this.journal.setModeOverride(
        runId,
        'shadow',
        `a human rejected a supervised clean_audit verdict at round ${detail.round} of stage "${current.stageId}" (signature "${signature}"): ${reason}`
      );
    }
    this.escalate(runId, current.stageId, `human rejected coordinator verdict: ${reason}`, detail.round);
  }

  // Milestone (stage) boundary: ALWAYS gates, independent of cadence --
  // this is the one checkpoint every cadence level shares ("milestone" is
  // the default specifically because it's the coarsest level that still
  // gates here). Never applies before the very first stage of a run.
  private async checkMilestoneGate(runId: string, nextStageId: string): Promise<ApprovalGate | null> {
    const signature = `milestone:${nextStageId}`;
    const existing = this.journal.getPendingApproval(runId);
    if (existing && existing.signature !== signature) {
      const unrelated = await this.describeUnrelatedBlock(runId, existing);
      if (unrelated) return unrelated;
    }
    if (this.journal.getApproval(runId, signature)) {
      // only an explicit approval clears a milestone gate -- same cache
      // cleanup as the other two gate kinds, same reason.
      this.clearOwnPendingApproval(runId, signature);
      return null;
    }
    const detail = { nextStageId };
    this.journal.createPendingApproval(runId, { kind: 'milestone', stageId: nextStageId, signature, detail });
    return { kind: 'milestone', stageId: nextStageId, signature, detail };
  }

  // P1 FIX: this used to be a one-shot side effect the driver called
  // immediately after resume() returned 'complete' for a stage --
  // `maybeRevertCadence(runId, stage.stageId)`, invoked once, in the same
  // driveMilestones() call that completed the stage. A crash between the
  // stage's own markStageComplete (already durable, inside driveStage)
  // and this line meant the reversion NEVER happened: on restart,
  // resumeMilestones() computes startIdx by skipping stages that are
  // ALREADY complete and begins the loop at the NEXT one -- the
  // just-completed stage's post-completion hook is never revisited, so a
  // temporary 'turn' escalation would silently persist forever instead of
  // reverting.
  //
  // Fixed by making reversion a PURE, IDEMPOTENT function of durable state
  // (cadence.revertAtStageId + isStageComplete), re-derived fresh on every
  // call rather than depended on as a one-time side effect -- called at
  // the top of every driveMilestones() iteration (both a fresh run and
  // every resume), so it self-heals regardless of exactly when a crash
  // landed relative to the stage completing.
  private reconcileCadenceReversion(runId: string): void {
    const state = this.journal.getCadence(runId);
    if (state.revertAtStageId && this.journal.isStageComplete(runId, state.revertAtStageId)) {
      // Atomic (review-round fix): the reversion and its audit event must
      // land together, or a crash between them would leave a cadence
      // change with no record of why it happened.
      this.journal.revertCadenceWithAudit(
        runId,
        `temporary '${state.cadence}' escalation ended: stage "${state.revertAtStageId}" completed`,
        { fromCadence: state.cadence, toCadence: 'milestone', revertAtStageId: state.revertAtStageId }
      );
    }
  }

  // Runs an ordered stage_manifest end to end, gating at every milestone
  // boundary (see checkMilestoneGate) and delegating each individual
  // stage to resume() (safe to call on a stage that hasn't started yet --
  // it's a no-op recover() plus driveStage from round 1), so a fresh run
  // and a restart-mid-run go through the exact same code path.
  async runMilestones(runId: string, stages: StageSpec[]): Promise<RunStageResult> {
    this.journal.admitRun(runId);
    return this.driveMilestones(runId, stages, 0);
  }

  async resumeMilestones(runId: string, stages: StageSpec[]): Promise<RunStageResult> {
    this.journal.admitRun(runId);
    let startIdx = 0;
    while (startIdx < stages.length && this.journal.isStageComplete(runId, stages[startIdx]!.stageId)) {
      startIdx += 1;
    }
    return this.driveMilestones(runId, stages, startIdx);
  }

  private async driveMilestones(runId: string, stages: StageSpec[], startIdx: number): Promise<RunStageResult> {
    let lastRounds = 0;
    for (let i = startIdx; i < stages.length; i++) {
      if (this.journal.isRunAbortRequested(runId)) {
        return { outcome: 'aborted', reason: 'durable run abort requested', rounds: lastRounds };
      }
      // Checked on EVERY iteration, not just right after completing a
      // stage -- see reconcileCadenceReversion's own note for why that
      // distinction is exactly the P1 crash-safety fix.
      this.reconcileCadenceReversion(runId);
      const stage = stages[i]!;
      if (i > 0) {
        const gate = await this.checkMilestoneGate(runId, stage.stageId);
        if (gate) return { outcome: 'pending_approval', rounds: lastRounds, gate };
      }
      const result = await this.resume(runId, stage.stageId, stage.agents, stage.taskDescription);
      lastRounds = result.rounds;
      if (result.outcome !== 'complete') return result;
    }
    this.reconcileCadenceReversion(runId); // the LAST stage's own reversion, if it's the revert target
    return { outcome: 'complete', rounds: lastRounds };
  }

  // Plan §2, steps 1-2: journal dispatch_pending BEFORE sending, journal
  // dispatched only once the runtime confirms the prompt was accepted.
  // There is always a real window between those two steps where the
  // process could crash -- recover()/resume() is what resolves that window
  // on restart, not this method (this method only ever sees the
  // synchronous outcome of one uninterrupted call).
  async dispatchTurn(nonce: Nonce, agentId: string, promptText: string): Promise<DispatchOutcome> {
    this.journal.createDispatchPending(nonce, promptText);
    let result;
    try {
      result = await this.runtime.prompt(agentId, promptText, nonce);
    } catch (err) {
      // A thrown runtime error is exactly as fail-closed-worthy as the
      // coordinator's FailClosed errors -- letting it propagate uncaught
      // would crash the whole orchestrator process instead of parking
      // this one turn in WAITING_HUMAN. The turn stays journaled at
      // dispatch_pending; recover() will reconcile it against live
      // runtime state on the next resume, exactly as it does for any
      // other dispatch_pending turn.
      return { status: 'rejected', reason: `runtime.prompt threw: ${this.describeFailure(err)}` };
    }
    if (!result.received) {
      // The runtime explicitly told us the prompt was NOT accepted -- this
      // is a known fact, not an ambiguity, so it's safe to say so plainly
      // rather than parking it in WAITING_HUMAN as if we didn't know.
      return { status: 'rejected', reason: 'runtime declined to accept the prompt' };
    }
    this.journal.markDispatched(nonce);
    return { status: 'dispatched' };
  }

  // Idempotent wrapper around dispatchTurn+awaitManifest: if the turn is
  // already journaled (from before a crash, or from an earlier call in
  // this same process), it does NOT dispatch again -- it only ever awaits
  // the outcome. This is what makes driveStage's per-round logic safe to
  // re-enter after resume() without re-deriving "have we already done
  // this" by hand at every call site.
  private async ensureTurnComplete(
    nonce: Nonce,
    agentId: string,
    promptText: string
  ): Promise<DispatchOutcome | AwaitManifestOutcome> {
    const existing = this.journal.getTurn(nonce);
    if (!existing) {
      const dispatch = await this.dispatchTurn(nonce, agentId, promptText);
      if (dispatch.status !== 'dispatched') return dispatch;
    } else if (existing.status === 'manifest_accepted') {
      return { status: 'already_accepted' };
    }
    return this.awaitManifest(nonce);
  }

  // Plan §2: the orchestrator only accepts a turn as complete when it
  // observes the manifest WITH THE EXACT NONCE it issued, and only after
  // independently hashing the actual artifact bytes -- never trusting a
  // manifest's self-reported content_hash on its own; the regression suite
  // proves a mismatched independently-computed hash is rejected.
  async awaitManifest(nonce: Nonce, timeoutMs = 10_000, pollIntervalMs = 20): Promise<AwaitManifestOutcome> {
    const deadline = Date.now() + timeoutMs;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (this.journal.isRunAbortRequested(nonce.runId)) {
        return { status: 'aborted', reason: 'durable run abort requested while awaiting the turn manifest' };
      }
      let status;
      try {
        status = await this.runtime.checkNonceStatus(nonce);
      } catch (err) {
        // Same fail-closed discipline as dispatchTurn: a runtime that
        // throws while we're polling must not crash the process or hang
        // silently -- it escalates the turn, exactly like a timeout would.
        return { status: 'rejected', reason: `runtime.checkNonceStatus threw: ${this.describeFailure(err)}` };
      }
      if (status.manifest && status.artifactBytes) {
        return this.acceptObservedManifest(nonce, status.manifest, status.artifactBytes);
      }
      if (Date.now() >= deadline) {
        return { status: 'timeout', reason: `no manifest observed within ${timeoutMs}ms` };
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }

  private acceptObservedManifest(nonce: Nonce, manifest: Manifest, artifactBytes: Buffer): AwaitManifestOutcome {
    const nonceMatches =
      manifest.run_id === nonce.runId &&
      manifest.stage_id === nonce.stageId &&
      manifest.turn_id === nonce.turnId &&
      manifest.role === nonce.role;
    if (!nonceMatches) {
      return { status: 'rejected', reason: 'observed manifest nonce does not match the issued nonce' };
    }
    if (manifest.schema_version !== MANIFEST_SCHEMA_VERSION) {
      // An unrecognized schema_version means this build cannot safely
      // assume what the manifest's other fields mean -- reject rather
      // than optimistically parse a shape that might not match what we
      // expect (a future manifest version could, for instance, redefine
      // what content_hash covers).
      return {
        status: 'rejected',
        reason: `manifest schema_version ${manifest.schema_version} is not supported (expected ${MANIFEST_SCHEMA_VERSION})`,
      };
    }
    const actualHash = createHash('sha256').update(artifactBytes).digest('hex');
    if (manifest.content_hash !== actualHash) {
      return { status: 'rejected', reason: 'manifest content_hash does not match the actual artifact bytes' };
    }
    const result = this.journal.acceptManifest(nonce, manifest, actualHash);
    return { status: result.alreadyAccepted ? 'already_accepted' : 'accepted' };
  }

  // Plan §2, point 4-5: on restart, walk turns that never reached
  // manifest_accepted and reconcile each against LIVE runtime state --
  // never guess, and never auto-resend a turn the orchestrator isn't sure
  // was received. This is the RECONCILIATION half of crash recovery --
  // it catches the journal up to reality but does not, on its own, keep
  // driving the stage forward. resume() (below) is what does that; it
  // calls this first, then continues the state machine.
  async recover(runId: string): Promise<void> {
    for (const turn of this.journal.listUnresolvedTurns(runId)) {
      const nonce: Nonce = { runId: turn.runId, stageId: turn.stageId, turnId: turn.turnId, role: turn.role };
      let status;
      try {
        status = await this.runtime.checkNonceStatus(nonce);
      } catch (err) {
        // A runtime error reconciling ONE turn must not abort recovery for
        // every OTHER turn in this run -- park just this turn's stage in
        // WAITING_HUMAN and keep walking the rest of the list.
        this.journal.setWaitingHuman(
          turn.runId,
          turn.stageId,
          `turn ${turn.turnId}/${turn.role} recovery failed closed: runtime.checkNonceStatus threw: ${this.describeFailure(err)}`
        );
        continue;
      }

      if (turn.status === 'dispatch_pending') {
        if (!status.promptReceived) {
          // Genuinely ambiguous: we don't know whether the prompt was
          // sent before the crash. The orchestrator never auto-resends a
          // turn it isn't sure was received -- duplicate dispatch is
          // worse than pausing for a human to look once.
          this.journal.setWaitingHuman(
            turn.runId,
            turn.stageId,
            `turn ${turn.turnId}/${turn.role} crashed at dispatch_pending with no runtime confirmation -- cannot tell if the prompt was actually sent`
          );
          continue;
        }
        // The runtime confirms it WAS received; the crash happened after
        // sending but before the 'dispatched' journal write landed. Catch
        // the journal up to reality, then fall through to check for a
        // manifest exactly as the 'dispatched' branch below does.
        this.journal.markDispatched(nonce);
      }

      // turn.status is now effectively 'dispatched' (either originally, or
      // just caught up above) -- check whether a manifest already landed
      // while we were down.
      if (status.manifest && status.artifactBytes) {
        const outcome = this.acceptObservedManifest(nonce, status.manifest, status.artifactBytes);
        if (outcome.status === 'rejected') {
          this.journal.setWaitingHuman(
            turn.runId,
            turn.stageId,
            `turn ${turn.turnId}/${turn.role} recovery found a manifest that failed validation: ${outcome.reason}`
          );
        }
        // 'accepted' / 'already_accepted': resolved, nothing further to do.
        continue;
      }
      // No manifest yet -- still legitimately in flight. Resume waiting;
      // do not resend, do not escalate. driveStage's ensureTurnComplete
      // will pick this nonce back up via awaitManifest.
    }
  }

  // The actual "recovered stage proceeds to completion" entry point: call
  // this after a restart instead of runStage(). It reconciles the journal
  // against live runtime state (recover()), then -- unless that left the
  // stage in WAITING_HUMAN or it was already complete -- keeps driving the
  // SAME state machine runStage uses, resuming from wherever the crash
  // left off rather than starting the stage over or stopping at
  // reconciled-rows-and-nothing-more.
  async resume(
    runId: string,
    stageId: string,
    agents: { builder: string; reviewer: string },
    taskDescription?: string
  ): Promise<RunStageResult> {
    this.journal.admitRun(runId);
    // Consistency fix (review round, 2026-08-20): reconcileCadenceReversion
    // used to run only inside driveMilestones -- a caller using resume()
    // (or the fresh-start runStage() below, via driveStage) directly,
    // never going through runMilestones/resumeMilestones at all, could
    // complete the exact stage a temporary escalation was meant to revert
    // at and never have that reversion applied. Since this check is pure
    // and idempotent (re-derived from durable state, not a one-time side
    // effect), it's safe -- and now required -- to also run it here and at
    // the point of completion inside driveStage, so EVERY public entry
    // point enforces the same invariant, not just the milestone driver.
    this.reconcileCadenceReversion(runId);
    await this.recover(runId);

    if (this.journal.isRunAbortRequested(runId)) {
      return { outcome: 'aborted', reason: 'durable run abort requested', rounds: this.journal.highestRoundForStage(runId, stageId) };
    }

    const alreadyWaiting = this.journal.getWaitingHuman(runId, stageId);
    if (alreadyWaiting) {
      return { outcome: 'waiting_human', reason: alreadyWaiting, rounds: this.journal.highestRoundForStage(runId, stageId) };
    }
    if (this.journal.isStageComplete(runId, stageId)) {
      return { outcome: 'complete', rounds: this.journal.highestRoundForStage(runId, stageId) };
    }

    // Always resume AT the highest round with any journaled turn, never
    // highestRound + 1 -- see the P1 fix note below for why guessing
    // "ahead" is exactly the bug this used to have.
    const highestRound = this.journal.highestRoundForStage(runId, stageId);
    const startRound = highestRound === 0 ? 1 : highestRound;
    return this.driveStage(runId, stageId, agents, startRound, taskDescription);
  }

  // Plan §3.2's mechanical predicate -- pure orchestrator arithmetic, no
  // LLM judgement involved. This is what makes "advisory only" true: the
  // coordinator never gets to assert completion, only decline to object to
  // a fact this method already computed. Delegates to the standalone
  // computeCandidateClean() below (PR3: the benchmark/replay-suite harness
  // needs this exact logic without constructing a full Orchestrator, which
  // needs a Journal/Runtime/Coordinator/EvidenceCollector it has no use
  // for) -- kept as an instance method too so every existing call site
  // (`orchestrator.computeCandidateClean(...)`) stays valid.
  computeCandidateClean(evidence: StageEvidence): boolean {
    return computeCandidateClean(evidence);
  }

  // Drives one stage to completion or WAITING_HUMAN, per the state machine
  // in plan §3.2. Builder/reviewer prompt text is deliberately minimal
  // here -- real prompt templating (nonce embedding, anti-drift fences) is
  // PR2 scope once a real Runtime exists to send them to.
  async runStage(
    runId: string,
    stageId: string,
    agents: { builder: string; reviewer: string },
    taskDescription?: string
  ): Promise<RunStageResult> {
    this.journal.admitRun(runId);
    return this.driveStage(runId, stageId, agents, 1, taskDescription);
  }

  // The single implementation both a fresh runStage() and a resume() after
  // a crash funnel through -- `startRound` is the only control-flow input
  // that differs between "starting clean" and "picking back up." Durable
  // steer targeting is read independently for each role/turn.
  // Every step inside the loop is itself idempotent (ensureTurnComplete
  // never re-dispatches an already-journaled turn; a round with an
  // already-recorded verdict skips straight to applying its decision), so
  // driveStage never needs to know WHY it's starting where it's starting.
  // `taskDescription` (new, review finding: "the stage scope/task is
  // never included in prompts") is constant for the whole stage -- it
  // comes from the stage manifest's own `scope` field via StageSpec, not
  // from anything that changes round to round the way a steer note does.
  private async driveStage(
    runId: string,
    stageId: string,
    agents: { builder: string; reviewer: string },
    startRound: number,
    taskDescription?: string
  ): Promise<RunStageResult> {
    let round = startRound - 1;

    while (round < this.maxRounds) {
      if (this.journal.isRunAbortRequested(runId)) {
        return { outcome: 'aborted', reason: 'durable run abort requested', rounds: Math.max(0, round) };
      }
      round += 1;
      const builderNonce: Nonce = { runId, stageId, turnId: `round-${round}`, role: 'builder' };
      const reviewerNonce: Nonce = { runId, stageId, turnId: `round-${round}`, role: 'reviewer' };

      // Prior rounds' still-open findings -- read fresh each round (not
      // cached across the loop) since a reviewer may resolve some of them
      // between rounds.
      const priorOpenFindings = this.journal.listFindingsForStage(runId, stageId).filter((f) => f.status === 'open');

      const builderEnvelope = composeEnvelope(builderNonce, 'builder');
      const builderTaskBody = composeTaskBody(
        taskDescription,
        this.journal.steerNoteForTurn(runId, stageId, builderNonce.turnId, 'builder'),
        'builder',
        round,
        priorOpenFindings
      );
      const builderGate = await this.checkTurnGate(runId, stageId, builderNonce, 'builder', builderEnvelope, builderTaskBody);
      if ('blocked' in builderGate) return { outcome: 'pending_approval', rounds: round, gate: builderGate.blocked };

      const builderOutcome = await this.ensureTurnComplete(
        builderNonce,
        agents.builder,
        builderGate.promptOverride ?? assemblePrompt(builderEnvelope, builderTaskBody)
      );
      if (builderOutcome.status === 'aborted') {
        return { outcome: 'aborted', reason: builderOutcome.reason ?? 'durable run abort requested', rounds: round };
      }
      if (!this.turnResolved(builderOutcome)) {
        return this.escalate(runId, stageId, `builder turn ${this.describeUnresolved(builderOutcome)}`, round);
      }

      // PR3: gives a real evidence collector a snapshot point to measure
      // the REVIEWER's own tree mutations against, distinct from the
      // builder's (expected) changes -- called unconditionally, even when
      // this round's builder turn was already resolved from a prior crash
      // (ensureTurnComplete's idempotence means this snapshot call is the
      // one thing here that always re-runs; a collector implementing it
      // must itself be safe to call more than once per round).
      await this.evidence.snapshotBeforeReviewer?.(runId, stageId);

      const reviewerEnvelope = composeEnvelope(reviewerNonce, 'reviewer');
      const reviewerTaskBody = composeTaskBody(
        taskDescription,
        this.journal.steerNoteForTurn(runId, stageId, reviewerNonce.turnId, 'reviewer'),
        'reviewer',
        round,
        priorOpenFindings
      );
      const reviewerGate = await this.checkTurnGate(runId, stageId, reviewerNonce, 'reviewer', reviewerEnvelope, reviewerTaskBody);
      if ('blocked' in reviewerGate) return { outcome: 'pending_approval', rounds: round, gate: reviewerGate.blocked };

      const reviewerOutcome = await this.ensureTurnComplete(
        reviewerNonce,
        agents.reviewer,
        reviewerGate.promptOverride ?? assemblePrompt(reviewerEnvelope, reviewerTaskBody)
      );
      if (reviewerOutcome.status === 'aborted') {
        return { outcome: 'aborted', reason: reviewerOutcome.reason ?? 'durable run abort requested', rounds: round };
      }
      if (!this.turnResolved(reviewerOutcome)) {
        return this.escalate(runId, stageId, `reviewer turn ${this.describeUnresolved(reviewerOutcome)}`, round);
      }

      // Clear only when the durable per-role TARGET turns are both
      // accepted. They may be different rounds when a human steers
      // mid-flight (e.g. reviewer gets it now, builder next round), and
      // replaying an older completed round must never consume the note.
      if (this.journal.isSteerNoteDelivered(runId, stageId)) {
        this.journal.clearSteerNote(runId, stageId);
      }

      // P1 FIX: resume() used to compute startRound as "highestRound + 1
      // whenever a verdict already exists for it," treating a recorded
      // verdict as proof its CONSEQUENCE was already applied too. It
      // wasn't the same fact. A crash between recordVerdict(...) and the
      // few lines that act on it (setSteerNote for 'interrupt',
      // markStageComplete for 'no_objection') left the verdict durably
      // recorded but its consequence never applied -- and the old
      // resume() would skip straight past this round to round+1 without
      // ever re-entering it, so a stage that was mechanically already
      // complete could end up dispatching a whole EXTRA round instead of
      // completing, and an interrupt's steer note could be silently lost.
      // Fixed by always resuming AT the round (never past it) and letting
      // this exact block -- which runs identically whether `verdict` was
      // just fetched from a prior crash or just computed fresh -- reapply
      // the decision every time. Every consequence below is naturally
      // idempotent: setSteerNote is an upsert, markStageComplete is
      // INSERT-OR-IGNORE, clearWaitingHuman is a DELETE -- so replaying
      // an already-applied consequence is a harmless no-op, while
      // replaying a NEVER-applied one is exactly the fix.
      let verdict = this.journal.getVerdictForRound(runId, stageId, round);
      if (!verdict) {
        const evidence = await this.evidence.collect(runId, stageId);
        const candidateClean = this.computeCandidateClean(evidence);
        try {
          verdict = candidateClean
            ? await this.coordinator.cleanAudit(this.composeCoordinatorPrompt('clean_audit', evidence))
            : await this.coordinator.round(this.composeCoordinatorPrompt('round', evidence));
        } catch (err) {
          const kind = candidateClean ? 'clean_audit' : 'round';
          return this.escalate(runId, stageId, `coordinator ${kind} call failed closed: ${this.describeFailure(err)}`, round);
        }
        this.journal.recordVerdict(runId, stageId, round, verdict);
      }

      // Plan §3.5: in shadow mode the verdict above was still computed and
      // durably recorded (a replay/benchmark harness scores it against
      // what actually happened -- see src/benchmark/), but it does NOT
      // drive the state machine. The orchestrator instead applies the
      // plan's own explicit fallback: "always continue until round cap or
      // reviewer CLEAN." A round-context verdict never escalates or
      // steers in shadow mode; a clean_audit verdict's 'escalate' never
      // blocks completion -- the mechanical candidate_clean predicate
      // already decided that, same as it always does, and shadow mode
      // only ever affects whether the COORDINATOR's opinion on top of
      // that is binding.
      const effectiveMode = this.getEffectiveMode(runId);

      if (effectiveMode === 'shadow') {
        if (verdict.context === 'round') {
          const roundGate = await this.checkRoundGate(runId, stageId, round);
          if (roundGate) return { outcome: 'pending_approval', rounds: round, gate: roundGate };
          continue;
        }
        this.journal.markStageComplete(runId, stageId);
        this.journal.clearWaitingHuman(runId, stageId);
        this.reconcileCadenceReversion(runId);
        return { outcome: 'complete', rounds: round };
      }

      // Review-fix ("supervised mode currently equals auto"): unlike
      // 'auto', a 'supervised' verdict does not drive the state machine
      // until a human explicitly clears this gate (approve()) or disputes
      // it (rejectVerdict()) -- checked AFTER the verdict is durably
      // recorded above (so a benchmark/replay harness and a human
      // reviewing the pending gate see the exact same verdict), and
      // BEFORE any of its consequences (continue/interrupt/escalate/
      // complete) are applied. Once approved, execution falls straight
      // through to the SAME apply-the-verdict logic 'auto' already uses
      // below -- supervised and auto differ only in whether a human's
      // approval gates getting there, never in what "applying the
      // verdict" actually means.
      if (effectiveMode === 'supervised') {
        const gate = await this.checkVerdictGate(runId, stageId, round, verdict);
        if ('blocked' in gate) return { outcome: 'pending_approval', rounds: round, gate: gate.blocked };
      }

      if (verdict.context === 'round') {
        if (verdict.decision === 'escalate') {
          return this.escalate(runId, stageId, `coordinator escalated: ${verdict.reasons.join('; ')}`, round);
        }
        if (verdict.decision === 'interrupt') {
          // Plan §3.2: steer is pure journal state, prepended to BOTH
          // agents' next prompts -- no herdr operation at all. Durable:
          // written to the journal BEFORE the loop continues, so a crash
          // between deciding to interrupt and dispatching the next round's
          // turns does not lose it (resume() reads it back via
          // journal.getSteerNote).
          const note = `[coordinator steer] ${verdict.reasons.join('; ')}`;
          this.journal.setSteerNote(runId, stageId, note);
        }
        // 'round' cadence: pause here, after the full cycle, before the
        // next round starts. Checked AFTER the interrupt's steer note is
        // already durably written, so an approval granted later resumes
        // straight into a round that already has its steer note ready.
        const roundGate = await this.checkRoundGate(runId, stageId, round);
        if (roundGate) return { outcome: 'pending_approval', rounds: round, gate: roundGate };
        // 'continue' or 'interrupt' both loop to the next round.
        continue;
      }

      // clean_audit
      if (verdict.decision === 'escalate') {
        return this.escalate(runId, stageId, `coordinator disputed the mechanical clean result: ${verdict.reasons.join('; ')}`, round);
      }
      // no_objection: a veto-decline, never an independent grant -- the
      // orchestrator's own predicate already decided this, the coordinator
      // just didn't find a reason to dispute it.
      this.journal.markStageComplete(runId, stageId);
      this.journal.clearWaitingHuman(runId, stageId);
      // Consistency fix: enforced HERE, at the exact moment a stage
      // completes, regardless of whether this call originated from
      // runStage(), resume(), or the milestone driver -- see the note on
      // resume() for why every public entry point needs this, not just
      // driveMilestones.
      this.reconcileCadenceReversion(runId);
      return { outcome: 'complete', rounds: round };
    }

    // Round cap reached -- WAITING_HUMAN, not a silent stop (plan §3.2).
    return this.escalate(runId, stageId, `round cap (${this.maxRounds}) reached without a clean result`, round);
  }

  private turnResolved(outcome: DispatchOutcome | AwaitManifestOutcome): boolean {
    return outcome.status === 'dispatched' || outcome.status === 'accepted' || outcome.status === 'already_accepted';
  }

  private describeUnresolved(outcome: DispatchOutcome | AwaitManifestOutcome): string {
    return `${outcome.status}${outcome.reason ? `: ${outcome.reason}` : ''}`;
  }

  private escalate(runId: string, stageId: string, reason: string, rounds: number): RunStageResult {
    this.journal.setWaitingHuman(runId, stageId, reason);
    return { outcome: 'waiting_human', reason, rounds };
  }

  private describeFailure(err: unknown): string {
    if (err instanceof FailClosed) return `${err.reason}: ${String(err.detail)}`;
    return err instanceof Error ? err.message : String(err);
  }

  // Delegates to the shared template (src/coordinator/promptTemplate.ts)
  // -- kept as an instance method so the call sites above stay
  // unchanged, but the actual prompt text is defined in exactly ONE
  // place, the same one src/benchmark/runRealReplay.ts hashes for
  // BenchmarkRecord's `coordinatorPromptHash` provenance field.
  // Completion-plan finding ("resolve and load the configured rubric.
  // Include its content in coordinator prompts"): the rubric text (when
  // configured -- see OrchestratorOptions.rubricContent) is prepended
  // OUTSIDE the shared, hashed template (sharedComposeCoordinatorPrompt)
  // deliberately -- `coordinatorPromptHash` (BenchmarkRecord's own
  // provenance field) is meant to prove the PROMPT STRUCTURE hasn't
  // changed, not that the rubric's CONTENT hasn't (that is what
  // `rubricHash`, hashed separately over the exact same content, already
  // covers -- see src/config/rubric.ts and assertAutoModeAllowed's
  // `expected` check).
  private composeCoordinatorPrompt(context: 'round' | 'clean_audit', evidence: StageEvidence): string {
    const base = sharedComposeCoordinatorPrompt(context, evidence);
    return this.rubricContent ? `Rubric:\n${this.rubricContent}\n\n${base}` : base;
  }
}
