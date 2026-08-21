import { join } from 'node:path';
import { Agentflockd } from '../daemon/agentflockd.js';
import { groupKey as computeGroupKey } from '../ownership/groupKey.js';
import { ensureGroupStateDir, groupStateDir } from '../paths/platformPaths.js';
import type { RunState } from '../journal/Journal.js';
import { FlockJournal, type FlockRunState } from './FlockJournal.js';

export interface ChildGroupControl {
  startRun(groupName: string, childRunId: string): Promise<void>;
  readRun(groupName: string, childRunId: string): Promise<RunState | null>;
}

export interface FlockSupervisorOptions {
  configPath: string;
  flockName: string;
  groups: string[];
  control: ChildGroupControl;
  monitorIntervalMs?: number;
}

export class FlockSupervisor {
  readonly flockKey: string;
  private readonly daemon: Agentflockd;
  private journal: FlockJournal | null = null;
  private monitor: ReturnType<typeof setInterval> | null = null;
  private readonly inFlight = new Map<string, Promise<FlockRunState>>();

  constructor(private readonly opts: FlockSupervisorOptions) {
    this.flockKey = computeGroupKey(opts.configPath, `flock:${opts.flockName}`);
    this.daemon = new Agentflockd({
      groupKey: this.flockKey,
      onStatus: () => ({ flockName: opts.flockName, runs: this.journal?.listRuns() ?? [] }),
      onStopped: () => this.releaseLocalResources(),
      commands: {
        start_flock: async (req) => {
          const runId = (req as { runId?: unknown }).runId;
          if (typeof runId !== 'string' || runId.length === 0) {
            return { ok: false, error: 'start_flock requires a non-empty string "runId"' };
          }
          this.launch(runId).catch((err) => this.logError(runId, err));
          return { ok: true, started: true };
        },
        flock_status: (req) => {
          const runId = (req as { runId?: unknown }).runId;
          if (runId !== undefined && typeof runId !== 'string') {
            return { ok: false, error: 'flock_status "runId" must be a string when supplied' };
          }
          return {
            ok: true,
            runs: runId ? [this.requireJournal().getRun(runId)].filter(Boolean) : this.requireJournal().listRuns(),
          };
        },
        reconcile_flock: async (req) => {
          const runId = (req as { runId?: unknown }).runId;
          if (runId !== undefined && typeof runId !== 'string') {
            return { ok: false, error: 'reconcile_flock "runId" must be a string when supplied' };
          }
          await this.reconcile(runId);
          return { ok: true, reconciled: true };
        },
      },
    });
  }

  private logError(runId: string, err: unknown): void {
    // eslint-disable-next-line no-console
    console.error(`FlockSupervisor: driving "${runId}" failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  private requireJournal(): FlockJournal {
    if (!this.journal) throw new Error('flock supervisor is not started');
    return this.journal;
  }

  getJournal(): FlockJournal {
    return this.requireJournal();
  }

  async start(): Promise<void> {
    if (this.journal) throw new Error('flock supervisor is already started');
    ensureGroupStateDir(this.flockKey);
    const path = join(groupStateDir(this.flockKey), 'flock.db');
    this.journal = new FlockJournal(path);
    try {
      await this.daemon.start();
      await this.reconcile();
      for (const run of this.journal.listNonTerminalRuns()) {
        await this.refresh(run.runId);
      }
      this.monitor = setInterval(() => {
        this.refreshAll().catch((err) => this.logError('(monitor)', err));
      }, this.opts.monitorIntervalMs ?? 1000);
      this.monitor.unref?.();
    } catch (err) {
      await this.daemon.stop().catch(() => {});
      this.releaseLocalResources();
      throw err;
    }
  }

  async stop(): Promise<void> {
    await this.daemon.stop();
    this.releaseLocalResources();
  }

  private releaseLocalResources(): void {
    if (this.monitor) {
      clearInterval(this.monitor);
      this.monitor = null;
    }
    if (this.journal) {
      this.journal.close();
      this.journal = null;
    }
  }

  async launch(runId: string): Promise<FlockRunState> {
    const existing = this.inFlight.get(runId);
    if (existing) return existing;
    const promise = this.drive(runId).finally(() => this.inFlight.delete(runId));
    this.inFlight.set(runId, promise);
    return promise;
  }

  private async drive(runId: string): Promise<FlockRunState> {
    const journal = this.requireJournal();
    const run = journal.admitRun(runId, this.opts.flockName, this.opts.groups);
    if (run.status === 'completed' || run.status === 'failed' || run.status === 'aborted') return run;
    if (run.status === 'unknown_outcome') return run;
    if (run.status === 'accepted') journal.markRunning(runId);

    await Promise.all(
      journal.listChildren(runId).map(async (child) => {
        if (!journal.claimChildDispatch(runId, child.groupName)) return;
        try {
          await this.opts.control.startRun(child.groupName, child.childRunId);
          journal.markChildDispatched(runId, child.groupName);
        } catch (err) {
          // A control-socket timeout can occur after the request reached
          // the child daemon but before its reply reached us. Delivery is
          // therefore ambiguous; no automatic resend is allowed.
          journal.markDispatchUnknown(
            runId,
            child.groupName,
            `child dispatch outcome is unknown: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      })
    );
    return this.refresh(runId);
  }

  async refresh(runId: string): Promise<FlockRunState> {
    const journal = this.requireJournal();
    const run = journal.getRun(runId);
    if (!run) throw new Error(`unknown flock run "${runId}"`);
    for (const child of journal.listChildren(runId)) {
      if (child.dispatchStatus !== 'dispatched') continue;
      const state = await this.opts.control.readRun(child.groupName, child.childRunId);
      if (!state) continue;
      journal.updateChildStatus(runId, child.groupName, state.status, state.terminalReason);
    }
    return journal.getRun(runId)!;
  }

  private async refreshAll(): Promise<void> {
    const journal = this.requireJournal();
    await Promise.all(journal.listNonTerminalRuns().map((run) => this.refresh(run.runId)));
  }

  async reconcile(onlyRunId?: string): Promise<void> {
    const journal = this.requireJournal();
    for (const run of journal.listNonTerminalRuns().filter((candidate) => !onlyRunId || candidate.runId === onlyRunId)) {
      for (const child of journal.listChildren(run.runId)) {
        if (child.dispatchStatus !== 'dispatch_pending') continue;
        const state = await this.opts.control.readRun(child.groupName, child.childRunId);
        if (state) {
          journal.markChildDispatched(run.runId, child.groupName);
          journal.updateChildStatus(run.runId, child.groupName, state.status, state.terminalReason);
        } else if (child.runStatus === null) {
          journal.markDispatchUnknown(
            run.runId,
            child.groupName,
            'previous flock owner crashed after recording dispatch_pending; child journal has no matching run, so delivery is ambiguous'
          );
        }
      }
    }
  }
}
