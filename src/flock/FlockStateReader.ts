import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentflockConfig, FlockConfig } from '../config/types.js';
import { groupKey as computeGroupKey } from '../ownership/groupKey.js';
import { controlSocketPathFor, groupStateDir } from '../paths/platformPaths.js';
import { sendControlCommand } from '../control/socket.js';
import { FlockJournal, type FlockChildState, type FlockEvent, type FlockRunState } from './FlockJournal.js';

export interface FlockSummary {
  name: string;
  flockKey: string;
  running: boolean;
  groups: string[];
}

export interface FlockRunView {
  lifecycle: FlockRunState;
  children: FlockChildState[];
  events: FlockEvent[];
}

export class FlockStateReader {
  constructor(private readonly config: AgentflockConfig) {}

  listFlockNames(): string[] {
    return Object.keys(this.config.flocks);
  }

  private flockConfig(name: string): FlockConfig {
    const flock = this.config.flocks[name];
    if (!flock) throw new Error(`no flock named "${name}" in this config`);
    return flock;
  }

  flockKeyFor(name: string): string {
    this.flockConfig(name);
    return computeGroupKey(this.config.configPath, `flock:${name}`);
  }

  private open(name: string): FlockJournal | null {
    const path = join(groupStateDir(this.flockKeyFor(name)), 'flock.db');
    return existsSync(path) ? new FlockJournal(path) : null;
  }

  async summary(name: string): Promise<FlockSummary> {
    const config = this.flockConfig(name);
    const flockKey = this.flockKeyFor(name);
    const running = await sendControlCommand(controlSocketPathFor(flockKey), { command: 'status' }, 500)
      .then((response) => response.ok)
      .catch(() => false);
    return { name, flockKey, running, groups: [...config.groups] };
  }

  listRunIds(name: string): string[] {
    const journal = this.open(name);
    if (!journal) return [];
    try {
      return journal.listRuns().map((run) => run.runId);
    } finally {
      journal.close();
    }
  }

  runView(name: string, runId: string): FlockRunView | null {
    const journal = this.open(name);
    if (!journal) return null;
    try {
      const lifecycle = journal.getRun(runId);
      if (!lifecycle) return null;
      return { lifecycle, children: journal.listChildren(runId), events: journal.getEvents(runId) };
    } finally {
      journal.close();
    }
  }
}
