import { DatabaseSync } from 'node:sqlite';
import { migrate } from './schema.js';

export type Role = 'builder' | 'reviewer';
export type TurnStatus = 'dispatch_pending' | 'dispatched' | 'manifest_accepted';

export interface Nonce {
  runId: string;
  stageId: string;
  turnId: string;
  role: Role;
}

export interface TurnRow {
  id: number;
  runId: string;
  stageId: string;
  turnId: string;
  role: Role;
  status: TurnStatus;
  prompt: string;
  manifest: unknown | null;
  contentHash: string | null;
  createdAt: number;
  updatedAt: number;
}

// The only manifest schema_version this build understands. A manifest
// declaring anything else is rejected rather than trusted -- an older or
// newer agent/runtime speaking a different manifest shape must not be
// silently accepted as if its fields meant what THIS build expects them
// to mean.
export const MANIFEST_SCHEMA_VERSION = 1;

export interface Manifest {
  run_id: string;
  stage_id: string;
  turn_id: string;
  role: Role;
  content_hash: string;
  schema_version: number;
}

// Control cadence (human feedback, 2026-08-20): how often a human is asked
// to intervene, kept STRICTLY separate from coordinator.mode
// (shadow|supervised|auto, which governs how much authority the AI
// coordinator has -- see src/coordinator/). Overloading one field with
// both meanings was explicitly rejected.
export type Cadence = 'milestone' | 'round' | 'turn';
export const CADENCE_VALUES: readonly Cadence[] = ['milestone', 'round', 'turn'];
export const DEFAULT_CADENCE: Cadence = 'milestone';

export interface CadenceState {
  cadence: Cadence;
  // Set when a human asks to temporarily micromanage "until this milestone
  // ends" -- the stage_id whose completion should auto-revert cadence back
  // to 'milestone'. null for a durable (non-temporary) cadence choice.
  revertAtStageId: string | null;
}

// 'verdict': PR3-continuation addition (plan §3.5's real supervised mode)
// -- gates applying a coordinator's verdict (continue/interrupt/escalate/
// no_objection) to the state machine, distinct from 'turn'/'round'/
// 'milestone' which gate dispatching work. See Orchestrator's
// checkVerdictGate.
export type GateKind = 'turn' | 'round' | 'milestone' | 'verdict';
export type ApprovalStatus = 'pending' | 'approved';

export interface PendingApprovalRow {
  runId: string;
  gateKind: GateKind;
  stageId: string;
  signature: string;
  status: ApprovalStatus;
  detail: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

// The authoritative, append-only record of a granted approval -- see
// schema v4 / Journal.recordApprovalDecision for why this exists as a
// separate, never-deleted table rather than a mutable flag on
// pending_approval.
export interface ApprovalRecord {
  runId: string;
  signature: string;
  gateKind: GateKind;
  stageId: string;
  // Only ever a TASK BODY (schema v6) -- never a full prompt. The
  // nonce/protocol envelope is generated exclusively by AgentFlock and is
  // never part of what a human edits, so there is no field here for it to
  // corrupt. null for round/milestone gates (no task body) and for a
  // turn-gate approval that didn't edit anything.
  editedTaskBody: string | null;
  // Hash of the TASK BODY that was current when this was reviewed -- null
  // only for round/milestone gates (no task body) or a v3-migrated row
  // that predates hash tracking. See Orchestrator.checkTurnGate for how
  // this binds an approval to what was actually reviewed.
  reviewedTaskBodyHash: string | null;
  // Hash of the FULL prompt (envelope + whichever task body was actually
  // authorized) at the moment of approval -- the permanent record of what
  // was authorized to be dispatched, distinct from what was reviewed.
  approvedPromptHash: string | null;
  approvedAt: number;
}

export type AuditEventType =
  | 'approval_granted'
  | 'cadence_changed'
  | 'cadence_reverted'
  | 'gate_relaxed'
  // schema v7: a pre-v6 edited approval that could not be safely
  // reinterpreted as a task body (it may embed its own legacy envelope)
  // was deleted during migration to force a fresh human review.
  | 'approval_invalidated'
  // PR3-continuation: a human, reviewing a supervised-mode 'verdict' gate,
  // explicitly disputed a clean_audit no_objection that the mechanical
  // predicate and the coordinator had both already accepted -- a live
  // false-clean catch, not a routine escalation.
  | 'false_clean_observed'
  // Recorded atomically with the mode_state write this triggers -- see
  // Journal.setModeOverride.
  | 'mode_demoted';
export type AuditActor = 'human' | 'system';

export interface AuditEvent {
  id: number;
  runId: string;
  eventType: AuditEventType;
  actor: AuditActor;
  reason: string | null;
  detail: Record<string, unknown>;
  createdAt: number;
}

export type RunStatus =
  | 'accepted'
  | 'running'
  | 'pending_approval'
  | 'waiting_human'
  | 'unknown_outcome'
  | 'completed'
  | 'failed'
  | 'aborted';

export type RunAttemptStatus = 'running' | 'completed' | 'failed' | 'unknown_outcome' | 'aborted';

export interface RunState {
  runId: string;
  status: RunStatus;
  abortRequested: boolean;
  currentStageId: string | null;
  terminalReason: string | null;
  createdAt: number;
  updatedAt: number;
  settledAt: number | null;
}

export interface RunAttempt {
  id: number;
  runId: string;
  attemptIndex: number;
  status: RunAttemptStatus;
  reason: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface SteerNoteState {
  note: string;
  builderTargetTurnId: string;
  reviewerTargetTurnId: string;
}

export type LifecycleEventType =
  | 'run_accepted'
  | 'attempt_started'
  | 'gate_opened'
  | 'waiting_human'
  | 'unknown_outcome'
  | 'abort_requested'
  | 'run_settled'
  | 'stage_started'
  | 'turn_dispatch_pending'
  | 'turn_dispatched'
  | 'turn_manifest_accepted'
  | 'verification_finished'
  | 'coordinator_verdict_recorded'
  | 'stage_completed';

export interface LifecycleEvent {
  id: number;
  runId: string;
  stageId: string | null;
  turnId: string | null;
  attemptIndex: number | null;
  eventType: LifecycleEventType;
  actor: 'human' | 'system';
  detail: Record<string, unknown>;
  createdAt: number;
}

export type VerdictContext = 'round' | 'clean_audit';

export interface RoundVerdict {
  context: 'round';
  decision: 'continue' | 'interrupt' | 'escalate';
  reasons: string[];
  rubric_scores: Record<string, number>;
}
export interface CleanAuditVerdict {
  context: 'clean_audit';
  decision: 'no_objection' | 'escalate';
  reasons: string[];
}
export type CoordinatorVerdict = RoundVerdict | CleanAuditVerdict;

function toVerdict(row: any): CoordinatorVerdict {
  if (row.context === 'round') {
    return {
      context: 'round',
      decision: row.decision,
      reasons: JSON.parse(row.reasons_json),
      rubric_scores: JSON.parse(row.rubric_json ?? '{}'),
    };
  }
  return {
    context: 'clean_audit',
    decision: row.decision,
    reasons: JSON.parse(row.reasons_json),
  };
}

export interface AgentRow {
  agentId: string;
  kind: string;
  role: string | null;
  paneId: string;
  workspaceId: string;
  real: boolean;
  createdAt: number;
}

function toAgentRow(r: any): AgentRow {
  return {
    agentId: r.agent_id as string,
    kind: r.kind as string,
    role: (r.role as string | null) ?? null,
    paneId: r.pane_id as string,
    workspaceId: r.workspace_id as string,
    real: !!r.real,
    createdAt: r.created_at as number,
  };
}

export interface FindingRow {
  findingId: string;
  runId: string;
  stageId: string;
  file: string;
  line: number;
  rule: string;
  severity: string;
  status: 'open' | 'resolved';
  firstRound: number;
  lastRound: number;
}

function toFindingRow(r: any): FindingRow {
  return {
    findingId: r.finding_id as string,
    runId: r.run_id as string,
    stageId: r.stage_id as string,
    file: r.file as string,
    line: r.line as number,
    rule: r.rule as string,
    severity: r.severity as string,
    status: r.status as 'open' | 'resolved',
    firstRound: r.first_round as number,
    lastRound: r.last_round as number,
  };
}

function toTurnRow(r: any): TurnRow {
  return {
    id: r.id as number,
    runId: r.run_id as string,
    stageId: r.stage_id as string,
    turnId: r.turn_id as string,
    role: r.role as Role,
    status: r.status as TurnStatus,
    prompt: r.prompt as string,
    manifest: r.manifest_json ? JSON.parse(r.manifest_json as string) : null,
    contentHash: (r.content_hash as string | null) ?? null,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

// A duplicate acceptance attempt for an already-accepted nonce is
// discarded, not merged (plan §2 point 3) -- reported back so a caller can
// tell "already done, fine" apart from "genuinely new."
export interface AcceptManifestResult {
  accepted: boolean;
  alreadyAccepted: boolean;
}

// Exported separately (mirroring schema.ts's applyMigrations) so the
// rollback guarantee itself can be tested directly against a throwing
// callback, without needing to sabotage a real Journal method to prove
// it. Every Journal method that must commit two-or-more writes as one
// fact (a decision plus its audit event, a cadence change plus its audit
// event) is built on this, never on two independent `.run()` calls.
export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
}

export class Journal {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode=WAL;');
    migrate(this.db);
  }

  close(): void {
    this.db.close();
  }

  private insertLifecycleEvent(
    runId: string,
    event: {
      type: LifecycleEventType;
      actor: 'human' | 'system';
      stageId?: string | null;
      turnId?: string | null;
      attemptIndex?: number | null;
      detail?: Record<string, unknown>;
    }
  ): void {
    this.db
      .prepare(
        `INSERT INTO lifecycle_events
           (run_id, stage_id, turn_id, attempt_index, event_type, actor, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        runId,
        event.stageId ?? null,
        event.turnId ?? null,
        event.attemptIndex ?? null,
        event.type,
        event.actor,
        JSON.stringify(event.detail ?? {}),
        Date.now()
      );
  }

  // Admission is idempotent. A caller retrying after an ambiguous IPC
  // response gets the same run, not a second submission or event.
  admitRun(runId: string): RunState {
    if (!runId) throw new Error('admitRun: runId must be non-empty');
    runInTransaction(this.db, () => {
      const now = Date.now();
      const result = this.db
        .prepare(
          `INSERT INTO runs (run_id, status, abort_requested, created_at, updated_at)
           VALUES (?, 'accepted', 0, ?, ?)
           ON CONFLICT(run_id) DO NOTHING`
        )
        .run(runId, now, now);
      if (result.changes > 0) {
        this.insertLifecycleEvent(runId, { type: 'run_accepted', actor: 'system' });
      }
    });
    return this.getRunState(runId)!;
  }

  getRunState(runId: string): RunState | null {
    const row = this.db.prepare(`SELECT * FROM runs WHERE run_id = ?`).get(runId) as any;
    if (!row) return null;
    return {
      runId: row.run_id,
      status: row.status,
      abortRequested: !!row.abort_requested,
      currentStageId: row.current_stage_id ?? null,
      terminalReason: row.terminal_reason ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      settledAt: row.settled_at ?? null,
    };
  }

  listNonTerminalRunIds(): string[] {
    const rows = this.db
      .prepare(`SELECT run_id FROM runs WHERE status NOT IN ('completed', 'failed', 'aborted') ORDER BY created_at, run_id`)
      .all() as Array<{ run_id: string }>;
    return rows.map((row) => row.run_id);
  }

  listAutoResumableRunIds(): string[] {
    const rows = this.db
      .prepare(`SELECT run_id FROM runs WHERE status IN ('accepted', 'running') ORDER BY created_at, run_id`)
      .all() as Array<{ run_id: string }>;
    return rows.map((row) => row.run_id);
  }

  beginRunAttempt(runId: string): RunAttempt {
    this.admitRun(runId);
    return runInTransaction(this.db, () => {
      const state = this.getRunState(runId)!;
      if (state.abortRequested) throw new Error(`run "${runId}" has a durable abort request`);
      if (state.status === 'completed' || state.status === 'failed' || state.status === 'aborted') {
        throw new Error(`run "${runId}" is already terminal (${state.status})`);
      }
      const active = this.db.prepare(`SELECT id FROM run_attempts WHERE run_id = ? AND status = 'running' LIMIT 1`).get(runId);
      if (active) throw new Error(`run "${runId}" already has an active drive attempt`);
      const indexRow = this.db
        .prepare(`SELECT COALESCE(MAX(attempt_index), 0) + 1 AS next_index FROM run_attempts WHERE run_id = ?`)
        .get(runId) as { next_index: number };
      const now = Date.now();
      const inserted = this.db
        .prepare(
          `INSERT INTO run_attempts (run_id, attempt_index, status, started_at)
           VALUES (?, ?, 'running', ?)`
        )
        .run(runId, indexRow.next_index, now);
      this.db.prepare(`UPDATE runs SET status = 'running', terminal_reason = NULL, updated_at = ? WHERE run_id = ?`).run(now, runId);
      this.insertLifecycleEvent(runId, {
        type: 'attempt_started',
        actor: 'system',
        attemptIndex: indexRow.next_index,
      });
      return {
        id: Number(inserted.lastInsertRowid),
        runId,
        attemptIndex: indexRow.next_index,
        status: 'running',
        reason: null,
        startedAt: now,
        finishedAt: null,
      };
    });
  }

  // Called once by a newly owning supervisor, after exclusive group
  // ownership is established. It must NOT run inside beginRunAttempt:
  // doing that would let a concurrent caller misclassify a genuinely
  // live attempt as a crash. Ownership/startup is the independent fact
  // proving the old process is gone.
  reconcileInterruptedAttempts(): number {
    return runInTransaction(this.db, () => {
      const rows = this.db.prepare(`SELECT run_id, COUNT(*) AS count FROM run_attempts WHERE status = 'running' GROUP BY run_id`).all() as Array<{
        run_id: string;
        count: number;
      }>;
      const now = Date.now();
      let total = 0;
      for (const row of rows) {
        const result = this.db
          .prepare(
            `UPDATE run_attempts
             SET status = 'unknown_outcome', reason = 'controller restarted before this attempt durably settled', finished_at = ?
             WHERE run_id = ? AND status = 'running'`
          )
          .run(now, row.run_id);
        if (result.changes === 0) continue;
        total += Number(result.changes);
        this.insertLifecycleEvent(row.run_id, {
          type: 'unknown_outcome',
          actor: 'system',
          detail: { reason: 'controller restarted before the previous attempt durably settled', staleAttemptCount: result.changes },
        });
      }
      return total;
    });
  }

  finishRunAttempt(
    runId: string,
    attemptId: number,
    status: Exclude<RunStatus, 'accepted' | 'running'>,
    options: { stageId?: string | null; reason?: string | null } = {}
  ): void {
    runInTransaction(this.db, () => {
      const now = Date.now();
      const state = this.getRunState(runId);
      if (!state) throw new Error(`finishRunAttempt: unknown run "${runId}"`);
      const terminal = status === 'completed' || status === 'failed' || status === 'aborted';
      const effectiveStatus: RunStatus =
        state.status === 'completed' || state.status === 'failed' || state.status === 'aborted' ? state.status : status;
      const attemptStatus: RunAttemptStatus =
        effectiveStatus === 'failed'
          ? 'failed'
          : effectiveStatus === 'aborted'
            ? 'aborted'
            : effectiveStatus === 'unknown_outcome'
              ? 'unknown_outcome'
              : 'completed';
      const attemptUpdate = this.db
        .prepare(`UPDATE run_attempts SET status = ?, reason = ?, finished_at = ? WHERE id = ? AND run_id = ? AND status = 'running'`)
        .run(attemptStatus, options.reason ?? null, now, attemptId, runId);
      if (attemptUpdate.changes === 0) return;

      if (effectiveStatus === status) {
        this.db
          .prepare(
            `UPDATE runs SET status = ?, current_stage_id = ?, terminal_reason = ?, updated_at = ?, settled_at = ? WHERE run_id = ?`
          )
          .run(status, options.stageId ?? null, terminal ? options.reason ?? null : null, now, terminal ? now : null, runId);
      }

      if (effectiveStatus === 'pending_approval') {
        this.insertLifecycleEvent(runId, {
          type: 'gate_opened',
          actor: 'system',
          ...(options.stageId !== undefined ? { stageId: options.stageId } : {}),
          detail: { status: effectiveStatus },
        });
      } else if (effectiveStatus === 'waiting_human') {
        this.insertLifecycleEvent(runId, {
          type: 'waiting_human',
          actor: 'system',
          ...(options.stageId !== undefined ? { stageId: options.stageId } : {}),
          detail: { reason: options.reason ?? null },
        });
      } else if (effectiveStatus === 'unknown_outcome') {
        this.insertLifecycleEvent(runId, {
          type: 'unknown_outcome',
          actor: 'system',
          ...(options.stageId !== undefined ? { stageId: options.stageId } : {}),
          detail: { reason: options.reason ?? null },
        });
      } else if (terminal && effectiveStatus === status) {
        this.insertLifecycleEvent(runId, {
          type: 'run_settled',
          actor: 'system',
          ...(options.stageId !== undefined ? { stageId: options.stageId } : {}),
          detail: { outcome: status, reason: options.reason ?? null },
        });
      }
    });
  }

  requestRunAbort(runId: string, reason: string): void {
    runInTransaction(this.db, () => {
      const state = this.getRunState(runId);
      if (!state) throw new Error(`cannot abort unknown run "${runId}"`);
      if (state.status === 'completed' || state.status === 'failed' || state.status === 'aborted') {
        throw new Error(`cannot abort terminal run "${runId}" (${state.status})`);
      }
      if (state.abortRequested) return;
      const now = Date.now();
      this.db.prepare(`UPDATE runs SET abort_requested = 1, updated_at = ? WHERE run_id = ?`).run(now, runId);
      this.insertLifecycleEvent(runId, {
        type: 'abort_requested',
        actor: 'human',
        detail: { reason },
      });
    });
  }

  settleRunAborted(runId: string, reason: string): void {
    runInTransaction(this.db, () => {
      const state = this.getRunState(runId);
      if (!state) throw new Error(`settleRunAborted: unknown run "${runId}"`);
      if (state.status === 'aborted') return;
      if (state.status === 'completed' || state.status === 'failed') {
        throw new Error(`cannot settle terminal run "${runId}" as aborted (${state.status})`);
      }
      const now = Date.now();
      this.db
        .prepare(`UPDATE run_attempts SET status = 'aborted', reason = ?, finished_at = ? WHERE run_id = ? AND status = 'running'`)
        .run(reason, now, runId);
      this.db
        .prepare(
          `UPDATE runs SET status = 'aborted', abort_requested = 1, terminal_reason = ?, updated_at = ?, settled_at = ? WHERE run_id = ?`
        )
        .run(reason, now, now, runId);
      this.insertLifecycleEvent(runId, {
        type: 'run_settled',
        actor: 'system',
        detail: { outcome: 'aborted', reason },
      });
    });
  }

  isRunAbortRequested(runId: string): boolean {
    return this.getRunState(runId)?.abortRequested ?? false;
  }

  listRunAttempts(runId: string): RunAttempt[] {
    const rows = this.db.prepare(`SELECT * FROM run_attempts WHERE run_id = ? ORDER BY attempt_index`).all(runId) as any[];
    return rows.map((row) => ({
      id: row.id,
      runId: row.run_id,
      attemptIndex: row.attempt_index,
      status: row.status,
      reason: row.reason ?? null,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? null,
    }));
  }

  getLifecycleEvents(runId: string): LifecycleEvent[] {
    const rows = this.db.prepare(`SELECT * FROM lifecycle_events WHERE run_id = ? ORDER BY id`).all(runId) as any[];
    return rows.map((row) => ({
      id: row.id,
      runId: row.run_id,
      stageId: row.stage_id ?? null,
      turnId: row.turn_id ?? null,
      attemptIndex: row.attempt_index ?? null,
      eventType: row.event_type,
      actor: row.actor,
      detail: JSON.parse(row.detail_json),
      createdAt: row.created_at,
    }));
  }

  createDispatchPending(nonce: Nonce, prompt: string): void {
    runInTransaction(this.db, () => {
      const now = Date.now();
      const stageAlreadyStarted = !!this.db
        .prepare(`SELECT 1 FROM turns WHERE run_id = ? AND stage_id = ? LIMIT 1`)
        .get(nonce.runId, nonce.stageId);
      this.db
        .prepare(
          `INSERT INTO turns (run_id, stage_id, turn_id, role, status, prompt, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'dispatch_pending', ?, ?, ?)`
        )
        .run(nonce.runId, nonce.stageId, nonce.turnId, nonce.role, prompt, now, now);
      if (!stageAlreadyStarted) {
        this.insertLifecycleEvent(nonce.runId, {
          type: 'stage_started',
          actor: 'system',
          stageId: nonce.stageId,
        });
      }
      this.insertLifecycleEvent(nonce.runId, {
        type: 'turn_dispatch_pending',
        actor: 'system',
        stageId: nonce.stageId,
        turnId: nonce.turnId,
        detail: { role: nonce.role },
      });
    });
  }

  markDispatched(nonce: Nonce): void {
    runInTransaction(this.db, () => {
      const now = Date.now();
      const result = this.db
        .prepare(
          `UPDATE turns SET status = 'dispatched', updated_at = ?
           WHERE run_id = ? AND stage_id = ? AND turn_id = ? AND role = ? AND status = 'dispatch_pending'`
        )
        .run(now, nonce.runId, nonce.stageId, nonce.turnId, nonce.role);
      if (result.changes === 0) {
        throw new Error(
          `markDispatched: no dispatch_pending turn found for ${JSON.stringify(nonce)} (already dispatched, or never created)`
        );
      }
      this.insertLifecycleEvent(nonce.runId, {
        type: 'turn_dispatched',
        actor: 'system',
        stageId: nonce.stageId,
        turnId: nonce.turnId,
        detail: { role: nonce.role },
      });
    });
  }

  // Idempotent: a manifest for a nonce that's already manifest_accepted is
  // discarded, not merged (plan §2 point 3) -- the caller finds out via
  // alreadyAccepted rather than silently double-processing.
  acceptManifest(nonce: Nonce, manifest: Manifest, contentHash: string): AcceptManifestResult {
    return runInTransaction(this.db, () => {
      const existing = this.getTurn(nonce);
      if (!existing) {
        throw new Error(`acceptManifest: no turn journaled for ${JSON.stringify(nonce)}`);
      }
      if (existing.status === 'manifest_accepted') {
        return { accepted: false, alreadyAccepted: true };
      }
      const now = Date.now();
      const result = this.db
        .prepare(
          `UPDATE turns SET status = 'manifest_accepted', manifest_json = ?, content_hash = ?, updated_at = ?
           WHERE run_id = ? AND stage_id = ? AND turn_id = ? AND role = ? AND status != 'manifest_accepted'`
        )
        .run(JSON.stringify(manifest), contentHash, now, nonce.runId, nonce.stageId, nonce.turnId, nonce.role);
      if (result.changes === 0) {
        return { accepted: false, alreadyAccepted: true };
      }
      this.insertLifecycleEvent(nonce.runId, {
        type: 'turn_manifest_accepted',
        actor: 'system',
        stageId: nonce.stageId,
        turnId: nonce.turnId,
        detail: { role: nonce.role, contentHash },
      });
      return { accepted: true, alreadyAccepted: false };
    });
  }

  getTurn(nonce: Nonce): TurnRow | null {
    const row = this.db
      .prepare(`SELECT * FROM turns WHERE run_id = ? AND stage_id = ? AND turn_id = ? AND role = ?`)
      .get(nonce.runId, nonce.stageId, nonce.turnId, nonce.role);
    return row ? toTurnRow(row) : null;
  }

  // Turns that never reached manifest_accepted -- what recovery must walk.
  listUnresolvedTurns(runId: string): TurnRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM turns WHERE run_id = ? AND status != 'manifest_accepted' ORDER BY id ASC`)
      .all(runId);
    return rows.map(toTurnRow);
  }

  listTurnsForStage(runId: string, stageId: string): TurnRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM turns WHERE run_id = ? AND stage_id = ? ORDER BY id ASC`)
      .all(runId, stageId);
    return rows.map(toTurnRow);
  }

  // Schema v13 gives runs their own admitted identity, including the
  // interval before a first turn exists and after terminal settlement.
  listRunIds(): string[] {
    const rows = this.db.prepare(`SELECT run_id FROM runs ORDER BY created_at ASC, run_id ASC`).all() as Array<{ run_id: string }>;
    return rows.map((r) => r.run_id);
  }

  // Every stage the run has durably touched. A milestone gate for the
  // NEXT stage exists before that stage has a turn, so turns alone would
  // hide the very approval the UI needs to render.
  listStageIdsForRun(runId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT stage_id FROM (
           SELECT stage_id FROM turns WHERE run_id = ?
           UNION ALL SELECT stage_id FROM stage_complete WHERE run_id = ?
           UNION ALL SELECT stage_id FROM pending_approval WHERE run_id = ?
         ) ORDER BY stage_id ASC`
      )
      .all(runId, runId, runId) as Array<{ stage_id: string }>;
    return rows.map((r) => r.stage_id);
  }

  recordVerdict(runId: string, stageId: string, roundIndex: number, verdict: CoordinatorVerdict): void {
    runInTransaction(this.db, () => {
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO verdicts (run_id, stage_id, round_index, context, decision, reasons_json, rubric_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          runId,
          stageId,
          roundIndex,
          verdict.context,
          verdict.decision,
          JSON.stringify(verdict.reasons),
          verdict.context === 'round' ? JSON.stringify(verdict.rubric_scores) : null,
          now
        );
      this.insertLifecycleEvent(runId, {
        type: 'coordinator_verdict_recorded',
        actor: 'system',
        stageId,
        detail: { roundIndex, context: verdict.context, decision: verdict.decision },
      });
    });
  }

  recordVerificationFinished(runId: string, stageId: string, roundIndex: number, exitCodes: number[]): void {
    this.insertLifecycleEvent(runId, {
      type: 'verification_finished',
      actor: 'system',
      stageId,
      detail: { roundIndex, exitCodes, passed: exitCodes.every((code) => code === 0) },
    });
  }

  getLatestVerdict(runId: string, stageId: string): CoordinatorVerdict | null {
    const row = this.db
      .prepare(
        `SELECT * FROM verdicts WHERE run_id = ? AND stage_id = ? ORDER BY id DESC LIMIT 1`
      )
      .get(runId, stageId) as any;
    return row ? toVerdict(row) : null;
  }

  // Resume support: was a verdict already durably recorded for THIS round
  // before a crash, so re-driving the round can reuse it instead of
  // calling the coordinator (or re-collecting evidence) a second time for
  // work that already completed. The state machine only ever records one
  // verdict per round_index (a round branches into either
  // COORDINATOR_ADVISE or COORDINATOR_AUDIT, never both), so this is
  // unambiguous.
  getVerdictForRound(runId: string, stageId: string, roundIndex: number): CoordinatorVerdict | null {
    const row = this.db
      .prepare(
        `SELECT * FROM verdicts WHERE run_id = ? AND stage_id = ? AND round_index = ? ORDER BY id DESC LIMIT 1`
      )
      .get(runId, stageId, roundIndex) as any;
    return row ? toVerdict(row) : null;
  }

  // Highest round_index that has any journaled turn for this stage, or 0
  // if the stage hasn't started. Resume uses this to figure out where a
  // crashed run left off without needing a separate "current phase" field.
  highestRoundForStage(runId: string, stageId: string): number {
    const rows = this.listTurnsForStage(runId, stageId);
    let max = 0;
    for (const t of rows) {
      const m = /^round-(\d+)$/.exec(t.turnId);
      if (m) max = Math.max(max, parseInt(m[1]!, 10));
    }
    return max;
  }

  countRounds(runId: string, stageId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as c FROM verdicts WHERE run_id = ? AND stage_id = ? AND context = 'round'`)
      .get(runId, stageId) as any;
    return row.c as number;
  }

  setWaitingHuman(runId: string, stageId: string, reason: string): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO waiting_human (run_id, stage_id, reason, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(run_id, stage_id) DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at`
      )
      .run(runId, stageId, reason, now);
  }

  clearWaitingHuman(runId: string, stageId: string): void {
    this.db.prepare(`DELETE FROM waiting_human WHERE run_id = ? AND stage_id = ?`).run(runId, stageId);
  }

  getWaitingHuman(runId: string, stageId: string): string | null {
    const row = this.db
      .prepare(`SELECT reason FROM waiting_human WHERE run_id = ? AND stage_id = ?`)
      .get(runId, stageId) as any;
    return row ? (row.reason as string) : null;
  }

  markStageComplete(runId: string, stageId: string): void {
    runInTransaction(this.db, () => {
      const now = Date.now();
      const result = this.db
        .prepare(
          `INSERT INTO stage_complete (run_id, stage_id, completed_at) VALUES (?, ?, ?)
           ON CONFLICT(run_id, stage_id) DO NOTHING`
        )
        .run(runId, stageId, now);
      if (result.changes > 0) {
        this.insertLifecycleEvent(runId, {
          type: 'stage_completed',
          actor: 'system',
          stageId,
        });
      }
    });
  }

  isStageComplete(runId: string, stageId: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 FROM stage_complete WHERE run_id = ? AND stage_id = ?`)
      .get(runId, stageId);
    return !!row;
  }

  // Durable steer state (plan §3.2): set the instant an 'interrupt' verdict
  // is recorded, cleared only once the note has been baked into BOTH
  // agents' next dispatched prompts (Orchestrator.driveStage). A crash in
  // between leaves the row in place, so resume() picks the exact same note
  // back up rather than losing it or re-deriving something different.
  setSteerNote(runId: string, stageId: string, note: string): void {
    const now = Date.now();
    const highest = this.highestRoundForStage(runId, stageId);
    const currentRound = Math.max(1, highest);
    const targetFor = (role: Role): string => {
      const currentTurnId = `round-${currentRound}`;
      const current = this.getTurn({ runId, stageId, turnId: currentTurnId, role });
      return current ? `round-${currentRound + 1}` : currentTurnId;
    };
    const builderTarget = targetFor('builder');
    const reviewerTarget = targetFor('reviewer');
    this.db
      .prepare(
        `INSERT INTO steer_notes
           (run_id, stage_id, note, created_at, builder_target_turn_id, reviewer_target_turn_id)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, stage_id) DO UPDATE SET
           note = excluded.note, created_at = excluded.created_at,
           builder_target_turn_id = excluded.builder_target_turn_id,
           reviewer_target_turn_id = excluded.reviewer_target_turn_id`
      )
      .run(runId, stageId, note, now, builderTarget, reviewerTarget);
  }

  getSteerNote(runId: string, stageId: string): string | null {
    return this.getSteerNoteState(runId, stageId)?.note ?? null;
  }

  getSteerNoteState(runId: string, stageId: string): SteerNoteState | null {
    const row = this.db
      .prepare(`SELECT note, builder_target_turn_id, reviewer_target_turn_id FROM steer_notes WHERE run_id = ? AND stage_id = ?`)
      .get(runId, stageId) as any;
    if (!row) return null;
    // Legacy rows migrated from pre-v14 have no target fields. Derive
    // them once using the same rule as a newly-entered steer, then read
    // back the now-current row. This is fail-safe: the note remains
    // pending until concrete target turns are accepted.
    if (!row.builder_target_turn_id || !row.reviewer_target_turn_id) {
      this.setSteerNote(runId, stageId, row.note as string);
      return this.getSteerNoteState(runId, stageId);
    }
    return {
      note: row.note as string,
      builderTargetTurnId: row.builder_target_turn_id as string,
      reviewerTargetTurnId: row.reviewer_target_turn_id as string,
    };
  }

  steerNoteForTurn(runId: string, stageId: string, turnId: string, role: Role): string | null {
    const state = this.getSteerNoteState(runId, stageId);
    if (!state) return null;
    const target = role === 'builder' ? state.builderTargetTurnId : state.reviewerTargetTurnId;
    return target === turnId ? state.note : null;
  }

  isSteerNoteDelivered(runId: string, stageId: string): boolean {
    const state = this.getSteerNoteState(runId, stageId);
    if (!state) return true;
    const builder = this.getTurn({ runId, stageId, turnId: state.builderTargetTurnId, role: 'builder' });
    const reviewer = this.getTurn({ runId, stageId, turnId: state.reviewerTargetTurnId, role: 'reviewer' });
    return builder?.status === 'manifest_accepted' && reviewer?.status === 'manifest_accepted';
  }

  clearSteerNote(runId: string, stageId: string): void {
    this.db.prepare(`DELETE FROM steer_notes WHERE run_id = ? AND stage_id = ?`).run(runId, stageId);
  }

  // Control cadence (human feedback, 2026-08-20). Durable so a restart
  // preserves it -- and NEVER touched by builder/reviewer/coordinator code
  // paths (only Orchestrator's public setCadence, called on the human's
  // behalf, ever writes here) -- "only the human can change cadence;
  // agents cannot increase their own autonomy" is enforced structurally by
  // which code is allowed to call this, not by a runtime permission check.
  setCadence(runId: string, cadence: Cadence, revertAtStageId: string | null = null): void {
    if (!CADENCE_VALUES.includes(cadence)) {
      throw new Error(`invalid cadence: ${String(cadence)} (must be one of ${CADENCE_VALUES.join(', ')})`);
    }
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO cadence (run_id, cadence, revert_at_stage_id, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET cadence = excluded.cadence, revert_at_stage_id = excluded.revert_at_stage_id, updated_at = excluded.updated_at`
      )
      .run(runId, cadence, revertAtStageId, now);
  }

  // Missing configuration defaults to 'milestone' -- a run that never had
  // setCadence called on it (the common case) behaves exactly as if it had
  // been explicitly configured that way.
  getCadence(runId: string): CadenceState {
    const row = this.db.prepare(`SELECT cadence, revert_at_stage_id FROM cadence WHERE run_id = ?`).get(runId) as
      | { cadence: Cadence; revert_at_stage_id: string | null }
      | undefined;
    if (!row) return { cadence: DEFAULT_CADENCE, revertAtStageId: null };
    return { cadence: row.cadence, revertAtStageId: row.revert_at_stage_id };
  }

  // `pending_approval` is a single-row-per-run CACHE of "what's currently
  // blocking this run" -- useful for the UI (PR4) to show the current gate
  // without scanning history, but it is NOT the source of truth for
  // whether something was ever approved (see `approvals` below, and the
  // schema v4 comment for why that split exists). Safe to overwrite
  // (upsert) freely; a stale or missing row here can never cause an
  // incorrect approval decision, only an outdated UI display.
  createPendingApproval(runId: string, gate: { kind: GateKind; stageId: string; signature: string; detail: Record<string, unknown> }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO pending_approval (run_id, gate_kind, stage_id, signature, status, detail_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET gate_kind = excluded.gate_kind, stage_id = excluded.stage_id,
           signature = excluded.signature, status = 'pending', detail_json = excluded.detail_json, updated_at = excluded.updated_at`
      )
      .run(runId, gate.kind, gate.stageId, gate.signature, JSON.stringify(gate.detail), now, now);
  }

  getPendingApproval(runId: string): PendingApprovalRow | null {
    const row = this.db.prepare(`SELECT * FROM pending_approval WHERE run_id = ?`).get(runId) as any;
    if (!row) return null;
    return {
      runId: row.run_id,
      gateKind: row.gate_kind,
      stageId: row.stage_id,
      signature: row.signature,
      status: row.status,
      detail: JSON.parse(row.detail_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  clearPendingApproval(runId: string): void {
    this.db.prepare(`DELETE FROM pending_approval WHERE run_id = ?`).run(runId);
  }

  // The AUTHORITATIVE approval record (schema v4/v5/v6): keyed by the
  // gate's own immutable signature, one CURRENT decision per signature.
  // Once a row exists here, "was signature X approved" is true FOREVER
  // (until legitimately superseded -- see below), regardless of what
  // happens to `pending_approval` -- a crash between deciding and the
  // action it authorizes cannot lose the approval, because there is
  // nothing to lose: gate-checking logic re-derives "should I proceed"
  // from its presence every single time, not from a one-shot mutation.
  // The FULL permanent history of every grant ever made -- including ones
  // later superseded -- lives in `audit_events` (`approval_granted`
  // rows), which is genuinely append-only and never touched here.
  //
  // ATOMIC with its own audit event (review-round fix): approving and
  // auditing that approval used to be two independent `.run()` calls --
  // an injected failure between them (or an identical PUBLIC retry, which
  // used to always re-append a second audit event even though the
  // approval itself correctly no-opped) could leave a decision recorded
  // with no audit trail, or one decision but two audit events. Both
  // writes now happen inside one transaction, so either both land or
  // neither does.
  //
  // Three outcomes for a signature that already has a row (P2/design-
  // correction fix):
  //   1. IDENTICAL retry (same editedTaskBody, same reviewedTaskBodyHash,
  //      same approvedPromptHash): a harmless no-op. A caller that resends
  //      after an ambiguous network/process outcome must not get a
  //      spurious error, or a duplicate audit event, for something that
  //      already genuinely succeeded.
  //   2. DIFFERENT reviewedTaskBodyHash: this is NOT the same decision
  //      being retried -- it's a legitimate second review of genuinely
  //      DIFFERENT content (the gate re-triggered because the default task
  //      body changed since the first approval -- see
  //      Orchestrator.checkTurnGate). The new decision supersedes the old
  //      one in `approvals` (an UPDATE, not a second row -- there is only
  //      ever one CURRENT decision per signature); the superseded decision
  //      is not lost, it's already permanent in `audit_events`.
  //   3. SAME reviewedTaskBodyHash but a DIFFERENT editedTaskBody or
  //      approvedPromptHash: genuinely ambiguous -- two different outcomes
  //      recorded for reviewing the identical content -- and this throws
  //      rather than silently keeping the old value or overwriting it,
  //      since the record can no longer reliably reflect what was decided
  //      either way.
  recordApprovalDecision(
    runId: string,
    signature: string,
    gateKind: GateKind,
    stageId: string,
    editedTaskBody: string | null,
    reviewedTaskBodyHash: string | null,
    approvedPromptHash: string | null,
    auditDetail: Record<string, unknown>
  ): { inserted: boolean } {
    return runInTransaction(this.db, () => {
      const existing = this.getApproval(runId, signature);
      if (existing) {
        if (
          existing.editedTaskBody === editedTaskBody &&
          existing.reviewedTaskBodyHash === reviewedTaskBodyHash &&
          existing.approvedPromptHash === approvedPromptHash
        ) {
          return { inserted: false }; // identical retry -- already recorded, no new approval, no new audit event
        }
        if (existing.reviewedTaskBodyHash === reviewedTaskBodyHash) {
          throw new Error(
            `recordApprovalDecision: signature "${signature}" for run ${runId} was already approved, reviewing the SAME content, ` +
              `with DIFFERENT parameters (existing: editedTaskBody=${JSON.stringify(existing.editedTaskBody)}, approvedPromptHash=${JSON.stringify(existing.approvedPromptHash)}; ` +
              `new: editedTaskBody=${JSON.stringify(editedTaskBody)}, approvedPromptHash=${JSON.stringify(approvedPromptHash)}) -- ` +
              `refusing to silently overwrite a recorded approval decision`
          );
        }
        // Different reviewedTaskBodyHash -- a legitimate re-review of
        // genuinely different content supersedes the old decision. Falls
        // through to the upsert below; the old decision's own
        // 'approval_granted' audit event remains permanently in
        // audit_events regardless.
      }
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO approvals (run_id, signature, gate_kind, stage_id, edited_task_body, reviewed_task_body_hash, approved_prompt_hash, approved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(run_id, signature) DO UPDATE SET
             gate_kind = excluded.gate_kind, stage_id = excluded.stage_id, edited_task_body = excluded.edited_task_body,
             reviewed_task_body_hash = excluded.reviewed_task_body_hash, approved_prompt_hash = excluded.approved_prompt_hash,
             approved_at = excluded.approved_at`
        )
        .run(runId, signature, gateKind, stageId, editedTaskBody, reviewedTaskBodyHash, approvedPromptHash, now);
      this.db
        .prepare(
          `INSERT INTO audit_events (run_id, event_type, actor, reason, detail_json, created_at) VALUES (?, 'approval_granted', 'human', NULL, ?, ?)`
        )
        .run(runId, JSON.stringify(auditDetail), now);
      return { inserted: true };
    });
  }

  getApproval(runId: string, signature: string): ApprovalRecord | null {
    const row = this.db.prepare(`SELECT * FROM approvals WHERE run_id = ? AND signature = ?`).get(runId, signature) as any;
    if (!row) return null;
    return {
      runId: row.run_id,
      signature: row.signature,
      gateKind: row.gate_kind,
      stageId: row.stage_id,
      editedTaskBody: row.edited_task_body,
      reviewedTaskBodyHash: row.reviewed_task_body_hash,
      approvedPromptHash: row.approved_prompt_hash,
      approvedAt: row.approved_at,
    };
  }

  // The current/latest decision per signature -- what "consumed approvals
  // leave no audit history" originally asked for (nothing here is deleted
  // just because a gate resolved and pending_approval's cache row was
  // cleared). A signature's row IS updated in place if it's legitimately
  // superseded by a re-review of genuinely different content
  // (recordApprovalDecision's case 2) -- for the FULL history across a
  // supersession, including the superseded decision, query
  // `getAuditEvents` for `approval_granted` events, which are never
  // updated or removed.
  getApprovalHistory(runId: string): ApprovalRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM approvals WHERE run_id = ? ORDER BY approved_at ASC, signature ASC`)
      .all(runId) as any[];
    return rows.map((row) => ({
      runId: row.run_id,
      signature: row.signature,
      gateKind: row.gate_kind,
      stageId: row.stage_id,
      editedTaskBody: row.edited_task_body,
      reviewedTaskBodyHash: row.reviewed_task_body_hash,
      approvedPromptHash: row.approved_prompt_hash,
      approvedAt: row.approved_at,
    }));
  }

  // Generic, permanent audit log (schema v5) -- broader than `approvals`
  // (grants only): cadence changes, automatic transitions (a reversion, a
  // gate relaxing itself past a cadence change), and approval grants all
  // land here too, each with an actor (human vs. the orchestrator acting
  // on its own) and a reason.
  recordAuditEvent(runId: string, event: { type: AuditEventType; actor: AuditActor; reason?: string | null; detail: Record<string, unknown> }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO audit_events (run_id, event_type, actor, reason, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(runId, event.type, event.actor, event.reason ?? null, JSON.stringify(event.detail), now);
  }

  // Atomic cadence change + its audit event (review-round fix: these used
  // to be two independent calls, so a failure in between could change
  // cadence with no audit record of it having happened).
  setCadenceWithAudit(runId: string, cadence: Cadence, revertAtStageId: string | null, auditDetail: Record<string, unknown>): void {
    runInTransaction(this.db, () => {
      this.setCadence(runId, cadence, revertAtStageId);
      this.recordAuditEvent(runId, { type: 'cadence_changed', actor: 'human', detail: auditDetail });
    });
  }

  // Atomic automatic reversion + its audit event -- the reversion and the
  // record of WHY it happened must land together, or a crash between them
  // would produce a cadence change with no explanation in the log, which
  // is precisely the kind of "automatic transition" the audit trail
  // exists to capture honestly.
  revertCadenceWithAudit(runId: string, reason: string, auditDetail: Record<string, unknown>): void {
    runInTransaction(this.db, () => {
      this.setCadence(runId, 'milestone', null);
      this.recordAuditEvent(runId, { type: 'cadence_reverted', actor: 'system', reason, detail: auditDetail });
    });
  }

  // Atomic gate-relaxation cleanup + its audit event, same reasoning.
  relaxGateWithAudit(runId: string, reason: string, auditDetail: Record<string, unknown>): void {
    runInTransaction(this.db, () => {
      this.clearPendingApproval(runId);
      this.recordAuditEvent(runId, { type: 'gate_relaxed', actor: 'system', reason, detail: auditDetail });
    });
  }

  // Durable agent registry (schema v9) -- per-GROUP, not per-run: an
  // agent's pane is spawned once and reused across the group's whole
  // lifetime. This is what lets a fresh HerdrRuntime (after a daemon
  // restart) rehydrate its in-memory agentId->pane map from disk instead
  // of starting empty, and what lets checkNonceStatus-adjacent
  // reconciliation look up which pane a given agentId actually maps to.
  // Upsert on agent_id: re-registering the SAME agent (e.g. re-running
  // spawnAgent idempotently against an already-known agentId) overwrites
  // its record rather than erroring.
  recordAgent(agent: { agentId: string; kind: string; role: string | null; paneId: string; workspaceId: string; real: boolean }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO agents (agent_id, kind, role, pane_id, workspace_id, real, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET kind = excluded.kind, role = excluded.role, pane_id = excluded.pane_id,
           workspace_id = excluded.workspace_id, real = excluded.real`
      )
      .run(agent.agentId, agent.kind, agent.role, agent.paneId, agent.workspaceId, agent.real ? 1 : 0, now);
  }

  getAgent(agentId: string): AgentRow | null {
    const row = this.db.prepare(`SELECT * FROM agents WHERE agent_id = ?`).get(agentId) as any;
    return row ? toAgentRow(row) : null;
  }

  listAgents(): AgentRow[] {
    const rows = this.db.prepare(`SELECT * FROM agents ORDER BY created_at ASC`).all() as any[];
    return rows.map(toAgentRow);
  }

  // The role-indexed lookup GroupRunner.ensureAgents actually needs
  // (review finding: a linear `listAgents().find(a => a.role === role)`
  // scan, ordered oldest-first, kept returning a STALE row forever once a
  // replacement existed for that role -- the unique partial index on role
  // (schema v11) makes "at most one row per role" a real invariant, and
  // this query is what relies on it).
  getAgentForRole(role: 'builder' | 'reviewer'): AgentRow | null {
    const row = this.db.prepare(`SELECT * FROM agents WHERE role = ?`).get(role) as any;
    return row ? toAgentRow(row) : null;
  }

  // The actual role-reassignment fix (review finding): recordAgent alone
  // upserts on agent_id, which does nothing to remove a DIFFERENT row that
  // already holds this role (e.g. a lost pane forced a fresh spawn under a
  // new agentId) -- left alone, that stale row would violate the schema
  // v11 unique index outright. Both the deletion of any stale holder and
  // the new row's insertion happen in one transaction, so a caller can
  // never observe (or a crash never leaves behind) a state with either
  // zero or two rows for a role that was just reassigned.
  replaceAgentForRole(role: 'builder' | 'reviewer', agent: { agentId: string; kind: string; paneId: string; workspaceId: string; real: boolean }): void {
    runInTransaction(this.db, () => {
      this.db.prepare(`DELETE FROM agents WHERE role = ? AND agent_id != ?`).run(role, agent.agentId);
      this.recordAgent({ ...agent, role });
    });
  }

  // PR3-continuation: durable per-run mode override (plan §3.5's automatic
  // demotion to shadow on any observed false-clean). Once set, this
  // OVERRIDES whatever CoordinatorMode the Orchestrator instance was
  // constructed with, for this run only -- see Orchestrator's
  // getEffectiveMode. Atomic with its own audit event, same discipline as
  // every other durable-decision write in this file (setCadenceWithAudit,
  // recordApprovalDecision): a crash between the two must never leave a
  // demotion in effect with no record of why, or a recorded reason with no
  // actual effect.
  setModeOverride(runId: string, mode: 'shadow' | 'supervised' | 'auto', reason: string): void {
    runInTransaction(this.db, () => {
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO mode_state (run_id, mode, reason, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(run_id) DO UPDATE SET mode = excluded.mode, reason = excluded.reason, updated_at = excluded.updated_at`
        )
        .run(runId, mode, reason, now);
      this.recordAuditEvent(runId, { type: 'mode_demoted', actor: 'system', reason, detail: { toMode: mode } });
    });
  }

  getModeOverride(runId: string): 'shadow' | 'supervised' | 'auto' | null {
    const row = this.db.prepare(`SELECT mode FROM mode_state WHERE run_id = ?`).get(runId) as { mode: string } | undefined;
    return row ? (row.mode as 'shadow' | 'supervised' | 'auto') : null;
  }

  // Orchestrator-owned finding registry (schema v10, plan §3.3): a
  // reviewer PROPOSES a finding (file/line/rule/severity/status); the
  // orchestrator decides whether it's the SAME finding restated (fuzzy
  // match: same run/stage/file/rule, line within LINE_FUZZ) or genuinely
  // new, and only the orchestrator ever mints the stable finding_id
  // (F-01, F-02, ...) -- a reviewer has no memory of its own past ids
  // across turns without this. Idempotent per call: re-proposing the
  // identical (file, line, rule) within the fuzz window updates severity/
  // status/last_round in place rather than minting a duplicate id.
  private static readonly LINE_FUZZ = 5;

  matchOrCreateFinding(
    runId: string,
    stageId: string,
    roundIndex: number,
    proposed: { file: string; line: number; rule: string; severity: string; status: string }
  ): FindingRow {
    const existingRows = this.db
      .prepare(`SELECT * FROM findings WHERE run_id = ? AND stage_id = ? AND file = ? AND rule = ?`)
      .all(runId, stageId, proposed.file, proposed.rule) as any[];
    const match = existingRows.find((r) => Math.abs((r.line as number) - proposed.line) <= Journal.LINE_FUZZ);

    if (match) {
      this.db
        .prepare(`UPDATE findings SET severity = ?, status = ?, last_round = ? WHERE id = ?`)
        .run(proposed.severity, proposed.status, roundIndex, match.id);
      return { ...toFindingRow(match), severity: proposed.severity as any, status: proposed.status as any, lastRound: roundIndex };
    }

    const countRow = this.db.prepare(`SELECT COUNT(*) as c FROM findings WHERE run_id = ? AND stage_id = ?`).get(runId, stageId) as any;
    const nextNumber = (countRow.c as number) + 1;
    const findingId = `F-${String(nextNumber).padStart(2, '0')}`;
    this.db
      .prepare(
        `INSERT INTO findings (run_id, stage_id, finding_id, file, line, rule, severity, status, first_round, last_round)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(runId, stageId, findingId, proposed.file, proposed.line, proposed.rule, proposed.severity, proposed.status, roundIndex, roundIndex);
    return {
      findingId,
      runId,
      stageId,
      file: proposed.file,
      line: proposed.line,
      rule: proposed.rule,
      severity: proposed.severity as any,
      status: proposed.status as any,
      firstRound: roundIndex,
      lastRound: roundIndex,
    };
  }

  listFindingsForStage(runId: string, stageId: string): FindingRow[] {
    const rows = this.db.prepare(`SELECT * FROM findings WHERE run_id = ? AND stage_id = ? ORDER BY finding_id ASC`).all(runId, stageId) as any[];
    return rows.map(toFindingRow);
  }

  getAuditEvents(runId: string): AuditEvent[] {
    const rows = this.db.prepare(`SELECT * FROM audit_events WHERE run_id = ? ORDER BY id ASC`).all(runId) as any[];
    return rows.map((row) => ({
      id: row.id,
      runId: row.run_id,
      eventType: row.event_type,
      actor: row.actor,
      reason: row.reason,
      detail: JSON.parse(row.detail_json),
      createdAt: row.created_at,
    }));
  }
}
