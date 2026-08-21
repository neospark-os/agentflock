import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agentflockd } from '../src/daemon/agentflockd.js';
import { FlockSupervisor } from '../src/flock/FlockSupervisor.js';
import { SocketChildGroupControl } from '../src/flock/SocketChildGroupControl.js';
import { Journal } from '../src/journal/Journal.js';
import { groupKey } from '../src/ownership/groupKey.js';
import { ensureGroupStateDir, groupStateDir, journalPathFor } from '../src/paths/platformPaths.js';
import type { AgentflockConfig, GroupConfig } from '../src/config/types.js';

function group(repo: string): GroupConfig {
  return {
    repo,
    allowDirty: true,
    stageManifestPath: join(repo, 'stages.yaml'),
    agents: { builder: { kind: 'claude' }, reviewer: { kind: 'codex' } },
    coordinator: {
      provider: 'openrouter',
      protocol: 'openai-chat-completions',
      reasoningSplit: false,
      baseUrl: 'http://127.0.0.1/unused',
      model: 'test',
      apiKeyEnv: 'UNUSED',
      mode: 'shadow',
      rubric: 'default',
    },
    control: { cadence: 'milestone' },
    loop: { maxRounds: 1, verificationCommands: [] },
  };
}

test('multi-group integration: real control sockets dispatch two child groups concurrently and aggregate their durable completion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-flock-socket-'));
  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, 'groups: {}\n');
  const config: AgentflockConfig = {
    configPath,
    groups: { api: group(dir), web: group(dir) },
    flocks: { release: { groups: ['api', 'web'] } },
  };
  const daemons: Agentflockd[] = [];
  const journals: Journal[] = [];
  const stateDirs: string[] = [];
  let active = 0;
  let maxActive = 0;
  const received: string[] = [];

  try {
    for (const groupName of ['api', 'web']) {
      const key = groupKey(configPath, groupName);
      stateDirs.push(groupStateDir(key));
      ensureGroupStateDir(key);
      const journal = new Journal(journalPathFor(key));
      journals.push(journal);
      const daemon = new Agentflockd({
        groupKey: key,
        commands: {
          start_run: async (req) => {
            const runId = (req as { runId?: unknown }).runId;
            if (typeof runId !== 'string') return { ok: false, error: 'missing runId' };
            active++;
            maxActive = Math.max(maxActive, active);
            try {
              await new Promise((resolve) => setTimeout(resolve, 30));
              received.push(`${groupName}:${runId}`);
              journal.admitRun(runId);
              const attempt = journal.beginRunAttempt(runId);
              journal.finishRunAttempt(runId, attempt.id, 'completed');
              return { ok: true, started: true };
            } finally {
              active--;
            }
          },
        },
      });
      await daemon.start();
      daemons.push(daemon);
    }

    const supervisor = new FlockSupervisor({
      configPath,
      flockName: 'release',
      groups: ['api', 'web'],
      control: new SocketChildGroupControl(config),
      monitorIntervalMs: 60_000,
    });
    stateDirs.push(groupStateDir(supervisor.flockKey));
    try {
      await supervisor.start();
      const result = await supervisor.launch('parent-1');
      assert.equal(result.status, 'completed', JSON.stringify(supervisor.getJournal().listChildren('parent-1')));
      assert.equal(maxActive, 2, 'the two real control-socket handlers overlapped');
      assert.deepEqual(received.sort(), ['api:parent-1::api', 'web:parent-1::web']);
      assert.deepEqual(supervisor.getJournal().listChildren('parent-1').map((child) => child.runStatus), ['completed', 'completed']);
    } finally {
      await supervisor.stop();
    }
  } finally {
    await Promise.all(daemons.map((daemon) => daemon.stop().catch(() => {})));
    for (const journal of journals) journal.close();
    for (const stateDir of stateDirs) rmSync(stateDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
