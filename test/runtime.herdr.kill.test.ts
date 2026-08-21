// PR2: the full `kill` escalation contract, ported from
// s0-spike/herdr-interrupt.mjs (verified there 26/26 checks across five
// review rounds) into HerdrRuntime.interrupt(agentId, 'kill'), exercised
// against a REAL herdr session -- Ctrl-C delivery, foreground-pgid
// re-fetching, and the SIGKILL-group fallback for a process that ignores
// SIGINT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HerdrRuntime } from '../src/runtime/HerdrRuntime.js';
import { ensureTestSession, getOrCreateWorkspace, TEST_SESSION, TEST_GROUP_KEY } from './helpers/herdrTestSession.js';

async function pollForFile(path: string, timeoutMs: number): Promise<boolean> {
  const { existsSync } = await import('node:fs');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return existsSync(path);
}

test('kill: Ctrl-C alone settles a well-behaved (trap-handling) process -- no escalation to SIGKILL', async () => {
  await ensureTestSession();
  const workspaceId = await getOrCreateWorkspace();
  const dir = mkdtempSync(join(tmpdir(), 'af-herdr-kill-graceful-'));
  const runtime = new HerdrRuntime({ groupKey: TEST_GROUP_KEY, workspaceId, repoRoot: dir, exchangeDir: dir, testOnly: { session: TEST_SESSION } });
  let agentId: string | undefined;
  try {
    const agent = await runtime.spawnAgent('claude', { forceStandInForTesting: true });
    agentId = agent.agentId;

    const scriptPath = join(dir, 'graceful.sh');
    const startedMarker = join(dir, 'graceful-started');
    writeFileSync(
      scriptPath,
      `#!/bin/bash\ntrap 'exit 0' INT\ntouch ${startedMarker}\necho GRACEFUL_STARTED\nwhile true; do sleep 0.2; done\n`
    );
    chmodSync(scriptPath, 0o755);
    await runtime.runRawCommandForTesting(agentId, scriptPath);
    assert.ok(await pollForFile(startedMarker, 5000), 'script reached its trap-registration line');

    const preKill = await runtime.getForegroundInfoForTesting(agentId);
    assert.equal(preKill.settled, false, 'confirmed something is genuinely running before Ctrl-C');

    const result = await runtime.interrupt(agentId, 'kill');
    assert.equal(result.escalated, false, 'Ctrl-C alone settled it -- no SIGKILL needed');
    assert.match(result.reason ?? '', /settled after Ctrl-C alone/);

    const postKill = await runtime.getForegroundInfoForTesting(agentId);
    assert.equal(postKill.settled, true, 'the pane is genuinely idle again -- nothing left running');
  } finally {
    if (agentId) await runtime.closePane(agentId);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('kill: a process that ignores SIGINT needs the full SIGKILL-group escalation', async () => {
  await ensureTestSession();
  const workspaceId = await getOrCreateWorkspace();
  const dir = mkdtempSync(join(tmpdir(), 'af-herdr-kill-stubborn-'));
  const runtime = new HerdrRuntime({ groupKey: TEST_GROUP_KEY, workspaceId, repoRoot: dir, exchangeDir: dir, testOnly: { session: TEST_SESSION } });
  let agentId: string | undefined;
  try {
    const agent = await runtime.spawnAgent('claude', { forceStandInForTesting: true });
    agentId = agent.agentId;

    const scriptPath = join(dir, 'stubborn.sh');
    const tickMarker = join(dir, 'stubborn-tick');
    writeFileSync(
      scriptPath,
      `#!/bin/bash\ntrap '' INT\necho STUBBORN_STARTED\ni=0\nwhile true; do i=$((i+1)); echo $i > ${tickMarker}; sleep 0.2; done\n`
    );
    chmodSync(scriptPath, 0o755);
    await runtime.runRawCommandForTesting(agentId, scriptPath);
    assert.ok(await pollForFile(tickMarker, 5000), 'stubborn process is running and ticking');

    const result = await runtime.interrupt(agentId, 'kill');
    assert.equal(result.escalated, true, 'a SIGINT-ignoring process must be escalated to SIGKILL');

    await new Promise((r) => setTimeout(r, 400));
    const postKill = await runtime.getForegroundInfoForTesting(agentId);
    assert.equal(postKill.settled, true, 'the stubborn process is genuinely gone after the SIGKILL escalation');
  } finally {
    if (agentId) await runtime.closePane(agentId);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('interrupt("steer") never touches the runtime -- steer is pure journal state', async () => {
  await ensureTestSession();
  const workspaceId = await getOrCreateWorkspace();
  const dir = mkdtempSync(join(tmpdir(), 'af-herdr-steer-'));
  const runtime = new HerdrRuntime({ groupKey: TEST_GROUP_KEY, workspaceId, repoRoot: dir, exchangeDir: dir, testOnly: { session: TEST_SESSION } });
  let agentId: string | undefined;
  try {
    const agent = await runtime.spawnAgent('claude', { forceStandInForTesting: true });
    agentId = agent.agentId;
    const result = await runtime.interrupt(agentId, 'steer');
    assert.equal(result.escalated, false);
    assert.match(result.reason ?? '', /never reaches the runtime/);
  } finally {
    if (agentId) await runtime.closePane(agentId);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('interrupt("cancel-turn") against a plain (non-agent) pane reports it has no meaning there, rather than guessing', async () => {
  await ensureTestSession();
  const workspaceId = await getOrCreateWorkspace();
  const dir = mkdtempSync(join(tmpdir(), 'af-herdr-cancel-turn-'));
  const runtime = new HerdrRuntime({ groupKey: TEST_GROUP_KEY, workspaceId, repoRoot: dir, exchangeDir: dir, testOnly: { session: TEST_SESSION } });
  let agentId: string | undefined;
  try {
    const agent = await runtime.spawnAgent('claude', { forceStandInForTesting: true });
    agentId = agent.agentId;
    const result = await runtime.interrupt(agentId, 'cancel-turn');
    assert.equal(result.escalated, false);
    assert.match(result.reason ?? '', /no meaning for a plain/);
  } finally {
    if (agentId) await runtime.closePane(agentId);
    rmSync(dir, { recursive: true, force: true });
  }
});
