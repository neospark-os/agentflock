import { DatabaseSync } from 'node:sqlite';
import { runInTransaction, type RunStatus } from '../journal/Journal.js';

export type FlockRunStatus = RunStatus;
export type ChildDispatchStatus = 'accepted' | 'dispatch_pending' | 'dispatched';

export interface FlockRunState {
  runId: string;
  flockName: string;
  status: FlockRunStatus;
  terminalReason: string | null;
  createdAt: number;
  updatedAt: number;
  settledAt: number | null;
}

export interface FlockChildState {
  parentRunId: string;
  groupName: string;
  childRunId: string;
  dispatchStatus: ChildDispatchStatus;
  runStatus: RunStatus | null;
  terminalReason: string | null;
  updatedAt: number;
}

export interface FlockEvent {
  id: number;
  runId: string;
  eventType: string;
  groupName: string | null;
  detail: Record<string, unknown>;
  createdAt: number;
}

const TERMINAL = new Set<FlockRunStatus>(['completed', 'failed', 'aborted']);

function toRun(row: any): FlockRunState {
  return {
    runId: row.run_id,
    flockName: row.flock_name,
    status: row.status,
    terminalReason: row.terminal_reason ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    settledAt: row.settled_at ?? null,
  };
}

function toChild(row: any): FlockChildState {
  return {
    parentRunId: row.parent_run_id,
    groupName: row.group_name,
    childRunId: row.child_run_id,
    dispatchStatus: row.dispatch_status,
    runStatus: row.run_status ?? null,
    terminalReason: row.terminal_reason ?? null,
    updatedAt: row.updated_at,
  };
}

export class FlockJournal {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode=WAL;');
    this.db.exec(`CREATE TABLE IF NOT EXISTS flock_schema (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    const version = this.db.prepare(`SELECT value FROM flock_schema WHERE key = 'version'`).get() as { value: string } | undefined;
    if (version && version.value !== '1') {
      this.db.close();
      throw new Error(`flock journal schema ${version.value} is newer than this build supports (1)`);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS flock_runs (
        run_id TEXT PRIMARY KEY,
        flock_name TEXT NOT NULL,
        status TEXT NOT NULL,
        terminal_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        settled_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS flock_children (
        parent_run_id TEXT NOT NULL,
        group_name TEXT NOT NULL,
        child_run_id TEXT NOT NULL,
        dispatch_status TEXT NOT NULL,
        run_status TEXT,
        terminal_reason TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (parent_run_id, group_name),
        UNIQUE (group_name, child_run_id)
      );
      CREATE TABLE IF NOT EXISTS flock_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        group_name TEXT,
        detail_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_flock_events_run ON flock_events(run_id, id);
    `);
    this.db.prepare(`INSERT INTO flock_schema (key, value) VALUES ('version', '1') ON CONFLICT(key) DO NOTHING`).run();
  }

  close(): void {
    this.db.close();
  }

  private event(runId: string, eventType: string, groupName: string | null, detail: Record<string, unknown> = {}): void {
    this.db
      .prepare(`INSERT INTO flock_events (run_id, event_type, group_name, detail_json, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(runId, eventType, groupName, JSON.stringify(detail), Date.now());
  }

  admitRun(runId: string, flockName: string, groups: string[]): FlockRunState {
    if (!runId || !flockName || groups.length === 0) throw new Error('flock admission requires runId, flockName, and at least one group');
    runInTransaction(this.db, () => {
      const existing = this.getRun(runId);
      if (existing) {
        const existingGroups = this.listChildren(runId).map((child) => child.groupName).sort();
        const requestedGroups = [...groups].sort();
        if (existing.flockName !== flockName || JSON.stringify(existingGroups) !== JSON.stringify(requestedGroups)) {
          throw new Error(`flock run "${runId}" was already admitted with a different definition`);
        }
        return;
      }
      const now = Date.now();
      this.db
        .prepare(`INSERT INTO flock_runs (run_id, flock_name, status, created_at, updated_at) VALUES (?, ?, 'accepted', ?, ?)`)
        .run(runId, flockName, now, now);
      for (const groupName of groups) {
        this.db
          .prepare(
            `INSERT INTO flock_children (parent_run_id, group_name, child_run_id, dispatch_status, updated_at)
             VALUES (?, ?, ?, 'accepted', ?)`
          )
          .run(runId, groupName, `${runId}::${groupName}`, now);
      }
      this.event(runId, 'flock_accepted', null, { flockName, groups });
    });
    return this.getRun(runId)!;
  }

  getRun(runId: string): FlockRunState | null {
    const row = this.db.prepare(`SELECT * FROM flock_runs WHERE run_id = ?`).get(runId);
    return row ? toRun(row) : null;
  }

  listRuns(): FlockRunState[] {
    return (this.db.prepare(`SELECT * FROM flock_runs ORDER BY created_at, run_id`).all() as any[]).map(toRun);
  }

  listNonTerminalRuns(): FlockRunState[] {
    return (this.db.prepare(`SELECT * FROM flock_runs WHERE status NOT IN ('completed','failed','aborted') ORDER BY created_at`).all() as any[]).map(toRun);
  }

  listChildren(runId: string): FlockChildState[] {
    return (this.db.prepare(`SELECT * FROM flock_children WHERE parent_run_id = ? ORDER BY group_name`).all(runId) as any[]).map(toChild);
  }

  claimChildDispatch(runId: string, groupName: string): boolean {
    return runInTransaction(this.db, () => {
      const result = this.db
        .prepare(
          `UPDATE flock_children SET dispatch_status = 'dispatch_pending', updated_at = ?
           WHERE parent_run_id = ? AND group_name = ? AND dispatch_status = 'accepted'`
        )
        .run(Date.now(), runId, groupName);
      if (result.changes > 0) this.event(runId, 'child_dispatch_pending', groupName);
      return result.changes > 0;
    });
  }

  markChildDispatched(runId: string, groupName: string): void {
    runInTransaction(this.db, () => {
      const result = this.db
        .prepare(
          `UPDATE flock_children SET dispatch_status = 'dispatched', updated_at = ?
           WHERE parent_run_id = ? AND group_name = ? AND dispatch_status = 'dispatch_pending'`
        )
        .run(Date.now(), runId, groupName);
      if (result.changes === 0) throw new Error(`child ${groupName} is not dispatch_pending for flock run ${runId}`);
      this.event(runId, 'child_dispatched', groupName);
    });
  }

  markRunning(runId: string): void {
    runInTransaction(this.db, () => {
      const current = this.getRun(runId);
      if (!current) throw new Error(`unknown flock run "${runId}"`);
      if (current.status === 'running') return;
      if (current.status !== 'accepted') {
        throw new Error(`flock run "${runId}" cannot enter running from ${current.status}`);
      }
      this.setStatus(runId, 'running', null);
    });
  }

  updateChildStatus(runId: string, groupName: string, status: RunStatus, terminalReason: string | null): FlockRunState {
    return runInTransaction(this.db, () => {
      const current = this.db
        .prepare(`SELECT run_status, terminal_reason FROM flock_children WHERE parent_run_id = ? AND group_name = ?`)
        .get(runId, groupName) as { run_status: RunStatus | null; terminal_reason: string | null } | undefined;
      if (!current) throw new Error(`unknown child group "${groupName}" for flock run "${runId}"`);
      if (current.run_status && TERMINAL.has(current.run_status) && current.run_status !== status) {
        throw new Error(`child ${groupName} is already terminal (${current.run_status}) and cannot regress to ${status}`);
      }
      if (current.run_status !== status || current.terminal_reason !== terminalReason) {
        this.db
          .prepare(`UPDATE flock_children SET run_status = ?, terminal_reason = ?, updated_at = ? WHERE parent_run_id = ? AND group_name = ?`)
          .run(status, terminalReason, Date.now(), runId, groupName);
        this.event(runId, 'child_status_changed', groupName, { status, terminalReason });
      }
      this.recomputeStatus(runId);
      return this.getRun(runId)!;
    });
  }

  markDispatchUnknown(runId: string, groupName: string, reason: string): FlockRunState {
    return runInTransaction(this.db, () => {
      const result = this.db
        .prepare(
          `UPDATE flock_children SET run_status = 'unknown_outcome', terminal_reason = ?, updated_at = ?
           WHERE parent_run_id = ? AND group_name = ? AND dispatch_status = 'dispatch_pending' AND run_status IS NULL`
        )
        .run(reason, Date.now(), runId, groupName);
      if (result.changes === 0) {
        throw new Error(`child ${groupName} is not an unresolved dispatch_pending child for flock run ${runId}`);
      }
      this.event(runId, 'child_status_changed', groupName, { status: 'unknown_outcome', terminalReason: reason });
      this.recomputeStatus(runId);
      return this.getRun(runId)!;
    });
  }

  getEvents(runId: string): FlockEvent[] {
    return (this.db.prepare(`SELECT * FROM flock_events WHERE run_id = ? ORDER BY id`).all(runId) as any[]).map((row) => ({
      id: row.id,
      runId: row.run_id,
      eventType: row.event_type,
      groupName: row.group_name ?? null,
      detail: JSON.parse(row.detail_json),
      createdAt: row.created_at,
    }));
  }

  private recomputeStatus(runId: string): void {
    const children = this.listChildren(runId);
    const statuses = children.map((child) => child.runStatus);
    let status: FlockRunStatus;
    let reason: string | null = null;
    if (statuses.some((value) => value === 'unknown_outcome')) {
      status = 'unknown_outcome';
      reason = 'at least one child group has an unknown outcome';
    } else if (statuses.some((value) => value === 'failed' || value === 'aborted')) {
      status = 'failed';
      reason = 'at least one child group failed or was aborted';
    } else if (statuses.length > 0 && statuses.every((value) => value === 'completed')) {
      status = 'completed';
    } else if (statuses.some((value) => value === 'waiting_human')) {
      status = 'waiting_human';
      reason = 'at least one child group requires human intervention';
    } else if (statuses.some((value) => value === 'pending_approval')) {
      status = 'pending_approval';
      reason = 'at least one child group is pending approval';
    } else {
      status = 'running';
    }
    this.setStatus(runId, status, reason);
  }

  private setStatus(runId: string, status: FlockRunStatus, reason: string | null): void {
    const current = this.getRun(runId);
    if (!current) throw new Error(`unknown flock run "${runId}"`);
    if (TERMINAL.has(current.status)) {
      if (current.status !== status) throw new Error(`flock run "${runId}" is already terminal (${current.status})`);
      return;
    }
    if (current.status === status && current.terminalReason === reason) return;
    const now = Date.now();
    this.db
      .prepare(`UPDATE flock_runs SET status = ?, terminal_reason = ?, updated_at = ?, settled_at = ? WHERE run_id = ?`)
      .run(status, reason, now, TERMINAL.has(status) ? now : null, runId);
    this.event(runId, TERMINAL.has(status) ? 'flock_settled' : 'flock_status_changed', null, { status, reason });
  }
}
