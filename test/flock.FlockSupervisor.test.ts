import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FlockSupervisor, type ChildGroupControl } from '../src/flock/FlockSupervisor.js';
import { FlockJournal } from '../src/flock/FlockJournal.js';
import { ensureGroupStateDir, groupStateDir } from '../src/paths/platformPaths.js';
import type { RunState, RunStatus } from '../src/journal/Journal.js';

function runState(runId: string, status: RunStatus, reason: string | null = null): RunState {
  return {
    runId,
    status,
    abortRequested: false,
    currentStageId: null,
    terminalReason: reason,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    settledAt: status === 'completed' || status === 'failed' || status === 'aborted' ? Date.now() : null,
  };
}

class FakeChildControl implements ChildGroupControl {
  readonly states = new Map<string, RunState>();
  readonly starts: Array<{ groupName: string; childRunId: string }> = [];
  activeStarts = 0;
  maxActiveStarts = 0;
  startDelayMs = 0;

  key(groupName: string, runId: string): string {
    return `${groupName}:${runId}`;
  }

  async startRun(groupName: string, childRunId: string): Promise<void> {
    this.starts.push({ groupName, childRunId });
    this.activeStarts++;
    this.maxActiveStarts = Math.max(this.maxActiveStarts, this.activeStarts);
    try {
      if (this.startDelayMs) await new Promise((resolve) => setTimeout(resolve, this.startDelayMs));
      this.states.set(this.key(groupName, childRunId), runState(childRunId, 'running'));
    } finally {
      this.activeStarts--;
    }
  }

  async readRun(groupName: string, childRunId: string): Promise<RunState | null> {
    return this.states.get(this.key(groupName, childRunId)) ?? null;
  }
}

function setup(name: string) {
  const dir = mkdtempSync(join(tmpdir(), 'af-flock-supervisor-'));
  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, 'groups: {}\n');
  const control = new FakeChildControl();
  const flockName = `${name}-${Date.now()}-${Math.random()}`;
  const supervisor = new FlockSupervisor({
    configPath,
    flockName,
    groups: ['api', 'web'],
    control,
    monitorIntervalMs: 60_000,
  });
  return { dir, configPath, flockName, control, supervisor };
}

async function teardown(ctx: ReturnType<typeof setup>): Promise<void> {
  await ctx.supervisor.stop().catch(() => {});
  rmSync(groupStateDir(ctx.supervisor.flockKey), { recursive: true, force: true });
  rmSync(ctx.dir, { recursive: true, force: true });
}

test('FlockSupervisor: dispatches child groups concurrently and settles only after all explicit child completions', async () => {
  const ctx = setup('concurrent');
  ctx.control.startDelayMs = 30;
  try {
    await ctx.supervisor.start();
    const initial = await ctx.supervisor.launch('release-1');
    assert.equal(initial.status, 'running');
    assert.equal(ctx.control.maxActiveStarts, 2, 'both child groups genuinely overlapped in dispatch');
    assert.deepEqual(ctx.control.starts.map((row) => row.groupName).sort(), ['api', 'web']);

    for (const child of ctx.supervisor.getJournal().listChildren('release-1')) {
      ctx.control.states.set(ctx.control.key(child.groupName, child.childRunId), runState(child.childRunId, 'completed'));
    }
    const complete = await ctx.supervisor.refresh('release-1');
    assert.equal(complete.status, 'completed');
  } finally {
    await teardown(ctx);
  }
});

test('FlockSupervisor: restart reconciles a pending child dispatch from child durable state without resending it', async () => {
  const ctx = setup('reconcile-received');
  const journalPath = join(ensureGroupStateDir(ctx.supervisor.flockKey), 'flock.db');
  const seed = new FlockJournal(journalPath);
  seed.admitRun('release-2', ctx.flockName, ['api', 'web']);
  seed.markRunning('release-2');
  seed.claimChildDispatch('release-2', 'api');
  const apiRunId = seed.listChildren('release-2').find((child) => child.groupName === 'api')!.childRunId;
  seed.close();
  ctx.control.states.set(ctx.control.key('api', apiRunId), runState(apiRunId, 'running'));
  try {
    await ctx.supervisor.start();
    const api = ctx.supervisor.getJournal().listChildren('release-2').find((child) => child.groupName === 'api');
    assert.equal(api?.dispatchStatus, 'dispatched');
    assert.equal(api?.runStatus, 'running');
    assert.equal(ctx.control.starts.length, 0, 'restart reconciliation never re-sent the ambiguous boundary');
  } finally {
    await teardown(ctx);
  }
});

test('FlockSupervisor: restart fails closed when dispatch_pending has no matching child run', async () => {
  const ctx = setup('reconcile-missing');
  const journalPath = join(ensureGroupStateDir(ctx.supervisor.flockKey), 'flock.db');
  const seed = new FlockJournal(journalPath);
  seed.admitRun('release-3', ctx.flockName, ['api', 'web']);
  seed.markRunning('release-3');
  seed.claimChildDispatch('release-3', 'api');
  seed.close();
  try {
    await ctx.supervisor.start();
    assert.equal(ctx.supervisor.getJournal().getRun('release-3')?.status, 'unknown_outcome');
    assert.equal(ctx.control.starts.length, 0, 'missing durable proof pauses for reconciliation instead of auto-resending');
    await ctx.supervisor.launch('release-3');
    assert.equal(ctx.control.starts.length, 0, 'an unresolved parent also blocks dispatch of its other not-yet-started children');
    const child = ctx.supervisor.getJournal().listChildren('release-3').find((row) => row.groupName === 'api')!;
    ctx.control.states.set(ctx.control.key('api', child.childRunId), runState(child.childRunId, 'running'));
    await ctx.supervisor.reconcile('release-3');
    assert.equal(ctx.supervisor.getJournal().getRun('release-3')?.status, 'running', 'later durable child evidence resolves ambiguity without a resend');
    assert.equal(ctx.control.starts.length, 0);
  } finally {
    await teardown(ctx);
  }
});
