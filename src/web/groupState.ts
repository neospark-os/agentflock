import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  Journal,
  type TurnRow,
  type AgentRow,
  type CoordinatorVerdict,
  type PendingApprovalRow,
  type AuditEvent,
  type Cadence,
  type RunState,
  type RunAttempt,
  type LifecycleEvent,
} from '../journal/Journal.js';
import { groupKey as computeGroupKey } from '../ownership/groupKey.js';
import { groupStateDir, journalPathFor, controlSocketPathFor } from '../paths/platformPaths.js';
import { sendControlCommand } from '../control/socket.js';
import { artifactPathFor, manifestExists } from '../artifact/publish.js';
import type { AgentflockConfig, GroupConfig } from '../config/types.js';
import { existsSync } from 'node:fs';

export interface GroupSummary {
  name: string;
  groupKey: string;
  running: boolean;
  repo: string;
  coordinatorMode: string;
  cadence: string;
}

export interface TurnView {
  turnId: string;
  role: 'builder' | 'reviewer';
  status: string;
  prompt: string;
  // The agent's own output, read from the exchange dir on disk -- only
  // present once the turn's manifest is accepted (a REAL published
  // artifact, never fabricated/guessed content for an in-flight turn).
  output: string | null;
}

export interface StageView {
  stageId: string;
  turns: TurnView[];
  verdicts: Array<{ roundIndex: number; verdict: CoordinatorVerdict }>;
  pendingApproval: PendingApprovalRow | null;
}

export interface RunView {
  runId: string;
  lifecycle: RunState;
  attempts: RunAttempt[];
  lifecycleEvents: LifecycleEvent[];
  stages: StageView[];
  cadence: Cadence;
  modeOverride: 'shadow' | 'supervised' | 'auto' | null;
  auditEvents: AuditEvent[];
}

// Read-only access to a group's state -- deliberately a SEPARATE Journal
// connection from whatever GroupRunner/Orchestrator may hold open in a
// daemon process, the same multi-connection-to-one-file pattern already
// proven safe elsewhere in this codebase (test/ownership.test.ts,
// GroupRunner+RealEvidenceCollector's own integration test). The web
// server never constructs a GroupRunner or an Orchestrator itself -- all
// WRITES go through the daemon's control socket (see
// src/group/GroupRunner.ts's registered 'approve'/'reject_verdict'
// commands); this class only ever reads.
export class GroupStateReader {
  constructor(private config: AgentflockConfig) {}

  listGroupNames(): string[] {
    return Object.keys(this.config.groups);
  }

  private groupConfig(name: string): GroupConfig {
    const g = this.config.groups[name];
    if (!g) throw new Error(`no group named "${name}" in this config`);
    return g;
  }

  groupKeyFor(name: string): string {
    // groupConfig() throws for an unknown name -- without this,
    // computeGroupKey happily hashes a NONEXISTENT group name into a
    // syntactically valid group_key, and every read method below would
    // then just report "no journal / not running" for it (a made-up
    // group would look identical to a real-but-idle one, rather than
    // being rejected as unknown at all).
    this.groupConfig(name);
    return computeGroupKey(this.config.configPath, name);
  }

  async isRunning(groupKey: string): Promise<boolean> {
    try {
      const res = await sendControlCommand(controlSocketPathFor(groupKey), { command: 'status' }, 500);
      return res.ok === true;
    } catch {
      return false;
    }
  }

  async summary(name: string): Promise<GroupSummary> {
    const g = this.groupConfig(name);
    const groupKey = this.groupKeyFor(name);
    return {
      name,
      groupKey,
      running: await this.isRunning(groupKey),
      repo: g.repo,
      coordinatorMode: g.coordinator.mode,
      cadence: g.control.cadence,
    };
  }

  async listSummaries(): Promise<GroupSummary[]> {
    return Promise.all(this.listGroupNames().map((name) => this.summary(name)));
  }

  private openJournalReadOnly(groupKey: string): Journal | null {
    if (!existsSync(journalPathFor(groupKey))) return null;
    // Journal's own constructor runs migrate() on open -- harmless
    // no-op on an already-current-version database (idempotent, see
    // schema.ts), so opening a second read-oriented connection here never
    // risks re-running real migration DDL against a live daemon's file.
    return new Journal(journalPathFor(groupKey));
  }

  listAgents(name: string): AgentRow[] {
    const groupKey = this.groupKeyFor(name);
    const journal = this.openJournalReadOnly(groupKey);
    if (!journal) return [];
    try {
      return journal.listAgents();
    } finally {
      journal.close();
    }
  }

  private readTurnOutput(exchangeDir: string, turn: TurnRow): string | null {
    const nonce = { runId: turn.runId, stageId: turn.stageId, turnId: turn.turnId, role: turn.role };
    if (turn.status !== 'manifest_accepted' || !manifestExists(exchangeDir, nonce)) return null;
    try {
      return readFileSync(artifactPathFor(exchangeDir, nonce), 'utf8');
    } catch {
      return null;
    }
  }

  runView(name: string, runId: string): RunView | null {
    const g = this.groupConfig(name);
    const groupKey = this.groupKeyFor(name);
    const journal = this.openJournalReadOnly(groupKey);
    if (!journal) return null;
    try {
      const exchangeDir = join(groupStateDir(groupKey), 'exchange');
      const lifecycle = journal.getRunState(runId);
      if (!lifecycle) return null;
      const stageIds = journal.listStageIdsForRun(runId);
      const stages: StageView[] = stageIds.map((stageId) => {
        const turns = journal.listTurnsForStage(runId, stageId).map((t) => ({
          turnId: t.turnId,
          role: t.role,
          status: t.status,
          prompt: t.prompt,
          output: this.readTurnOutput(exchangeDir, t),
        }));
        const round = journal.highestRoundForStage(runId, stageId);
        const verdicts: Array<{ roundIndex: number; verdict: CoordinatorVerdict }> = [];
        for (let r = 1; r <= round; r++) {
          const v = journal.getVerdictForRound(runId, stageId, r);
          if (v) verdicts.push({ roundIndex: r, verdict: v });
        }
        const pending = journal.getPendingApproval(runId);
        return { stageId, turns, verdicts, pendingApproval: pending && pending.stageId === stageId ? pending : null };
      });
      return {
        runId,
        lifecycle,
        attempts: journal.listRunAttempts(runId),
        lifecycleEvents: journal.getLifecycleEvents(runId),
        stages,
        cadence: journal.getCadence(runId).cadence,
        modeOverride: journal.getModeOverride(runId),
        auditEvents: journal.getAuditEvents(runId),
      };
    } finally {
      journal.close();
      void g; // reserved for a future per-group display need (e.g. rubric name)
    }
  }

  listRunIds(name: string): string[] {
    const groupKey = this.groupKeyFor(name);
    const journal = this.openJournalReadOnly(groupKey);
    if (!journal) return [];
    try {
      return journal.listRunIds();
    } finally {
      journal.close();
    }
  }
}
