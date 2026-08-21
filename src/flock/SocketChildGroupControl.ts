import { sendControlCommand } from '../control/socket.js';
import { controlSocketPathFor } from '../paths/platformPaths.js';
import type { AgentflockConfig } from '../config/types.js';
import type { RunState } from '../journal/Journal.js';
import { GroupStateReader } from '../web/groupState.js';

export class SocketChildGroupControl {
  private readonly reader: GroupStateReader;

  constructor(private readonly config: AgentflockConfig) {
    this.reader = new GroupStateReader(config);
  }

  async startRun(groupName: string, childRunId: string): Promise<void> {
    const groupKey = this.reader.groupKeyFor(groupName);
    const response = await sendControlCommand(controlSocketPathFor(groupKey), { command: 'start_run', runId: childRunId });
    if (!response.ok) throw new Error(response.error);
  }

  async readRun(groupName: string, childRunId: string): Promise<RunState | null> {
    return this.reader.runView(groupName, childRunId)?.lifecycle ?? null;
  }
}
