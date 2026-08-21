// PR4: the vertical slice this whole feature actually promises -- a real
// GroupRunner-owned group reaches a real pending_approval gate, the web
// server (a SEPARATE process's worth of code, pointed at the same real
// config file) reads it back correctly over real HTTP, and an "Approve"
// POST through the web server reaches the SAME live Orchestrator and
// unblocks it. Both prior full-milestone rejections on this program were
// exactly this class of gap ("components pass their own tests but were
// never proven wired together") -- this file is what closes that for
// PR4 specifically, the same way test/group.GroupRunner.test.ts closed it
// for the daemon/runtime/orchestrator layer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GroupRunner } from '../src/group/GroupRunner.js';
import { FakeCoordinator } from '../src/coordinator/FakeCoordinator.js';
import { FakeEvidenceCollector } from '../src/evidence/FakeEvidenceCollector.js';
import { groupStateDir } from '../src/paths/platformPaths.js';
import { startWebServer } from '../src/web/server.js';
import type { StageEvidence } from '../src/evidence/types.js';

const execFileAsync = promisify(execFile);

function cleanEvidence(overrides: Partial<StageEvidence> = {}): StageEvidence {
  return {
    reviewerDecision: 'CLEAN',
    verificationExitCodes: [0],
    findings: [],
    severityThreshold: 'high',
    pathsTouched: ['src/x.ts'],
    allowedPaths: ['src/'],
    reviewerMutatedTree: false,
    ...overrides,
  };
}

async function initCleanRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init', '-q'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'clean\n');
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

async function teardownSession(session: string): Promise<void> {
  await execFileAsync('herdr', ['session', 'stop', session, '--json']).catch(() => {});
  await execFileAsync('herdr', ['session', 'delete', session]).catch(() => {});
}

function tokenFromBootstrapUrl(url: string): string {
  return new URL(url).hash.slice('#token='.length);
}

async function exchange(base: string, host: string, token: string): Promise<{ cookie: string; csrfToken: string }> {
  const res = await fetch(`${base}/api/session/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base, host },
    body: JSON.stringify({ token }),
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie');
  const body = (await res.json()) as { ok: true; csrfToken: string };
  return { cookie: setCookie!.split(';')[0]!, csrfToken: body.csrfToken };
}

test('web server + GroupRunner: a real pending supervised-mode gate is visible through the web API, and an Approve POST unblocks the SAME live run', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-web-integration-repo-'));
  const configDir = mkdtempSync(join(tmpdir(), 'af-web-integration-config-'));
  await initCleanRepo(repoRoot);

  const groupName = 'web-integration-group';
  const configPath = join(configDir, 'config.yaml');
  writeFileSync(
    configPath,
    `
groups:
  ${groupName}:
    repo: ${repoRoot}
    allow_dirty: false
    stage_manifest: stages.yaml
    agents:
      builder: {kind: claude}
      reviewer: {kind: codex}
    coordinator:
      provider: openrouter
      base_url: https://openrouter.ai/api/v1
      model: gpt-5.6-luna
      api_key_env: OPENROUTER_API_KEY
      mode: shadow
      rubric: default
    control:
      cadence: milestone
    loop:
      max_rounds: 5
      verification_commands: []
`
  );
  writeFileSync(join(configDir, 'stages.yaml'), 'stages:\n  - id: A\n    scope: web integration\n    paths: ["**"]\n');

  const coordinator = new FakeCoordinator();
  const evidence = new FakeEvidenceCollector();
  const runner = new GroupRunner({
    configPath,
    groupName,
    repoRoot,
    allowDirty: false,
    agentKinds: { builder: 'claude', reviewer: 'claude' },
    coordinator,
    evidenceFactory: () => evidence,
    orchestratorOptions: { mode: 'supervised' },
    testOnly: { forceStandIn: true },
  });
  const webHandle = await startWebServer({ configPath });
  try {
    await runner.start();
    const agents = await runner.ensureAgents();

    evidence.queueEvidence(cleanEvidence({ reviewerDecision: 'needs_changes' }));
    coordinator.queueRound({ context: 'round', decision: 'escalate', reasons: ['a real problem, per the coordinator'], rubric_scores: {} });
    const runId = 'run-web-1';
    const result = await runner.getOrchestrator().runStage(runId, 'A', agents);
    assert.equal(result.outcome, 'pending_approval');

    const host = `${webHandle.hostname}:${webHandle.port}`;
    const base = `http://${host}`;
    const token = tokenFromBootstrapUrl(webHandle.bootstrapUrl);
    const { cookie, csrfToken } = await exchange(base, host, token);

    // The group is genuinely running (a real daemon behind the control
    // socket), visible through the read-only summary endpoint.
    const groupsRes = await fetch(`${base}/api/groups`, { headers: { cookie, host } });
    const groupsBody = (await groupsRes.json()) as { ok: true; groups: Array<{ name: string; running: boolean }> };
    const summary = groupsBody.groups.find((g) => g.name === groupName);
    assert.ok(summary);
    assert.equal(summary!.running, true);

    // The real run/stage/turns/pending-approval, read from the SAME
    // journal file GroupRunner itself is writing to, via a separate
    // connection.
    const runIdsRes = await fetch(`${base}/api/groups/${encodeURIComponent(groupName)}/runs`, { headers: { cookie, host } });
    const runIdsBody = (await runIdsRes.json()) as { ok: true; runIds: string[] };
    assert.deepEqual(runIdsBody.runIds, [runId]);

    const runRes = await fetch(`${base}/api/groups/${encodeURIComponent(groupName)}/runs/${runId}`, { headers: { cookie, host } });
    const runBody = (await runRes.json()) as { ok: true; run: { stages: Array<{ stageId: string; pendingApproval: { signature: string } | null; turns: Array<{ role: string; prompt: string }> }> } };
    const stageA = runBody.run.stages.find((s) => s.stageId === 'A');
    assert.ok(stageA);
    assert.ok(stageA!.pendingApproval, 'the pending verdict gate is visible through the read API');
    assert.equal(stageA!.turns.length, 2, 'both the builder and reviewer turns for round 1 are visible');
    assert.ok(stageA!.turns.every((t) => t.prompt.length > 0), 'real prompt text, not fabricated');

    // Approve it -- through the WEB SERVER, a separate process's worth of
    // code from GroupRunner -- and confirm it reaches the same live
    // Orchestrator.
    const approveRes = await fetch(`${base}/api/groups/${encodeURIComponent(groupName)}/approve`, {
      method: 'POST',
      headers: { cookie, origin: base, host, 'content-type': 'application/json', 'x-agentflock-csrf': csrfToken },
      body: JSON.stringify({ runId, signature: stageA!.pendingApproval!.signature }),
    });
    assert.equal(approveRes.status, 200);
    const approveBody = (await approveRes.json()) as { ok: boolean };
    assert.equal(approveBody.ok, true);

    const resumed = await runner.getOrchestrator().resume(runId, 'A', agents);
    assert.equal(resumed.outcome, 'waiting_human', 'the approved escalate verdict applied for real, reached through the web server');

    // Review finding ("...cadence switching..."): the cadence route also
    // reaches the SAME live Orchestrator, through the web server.
    const cadenceRes = await fetch(`${base}/api/groups/${encodeURIComponent(groupName)}/cadence`, {
      method: 'POST',
      headers: { cookie, origin: base, host, 'content-type': 'application/json', 'x-agentflock-csrf': csrfToken },
      body: JSON.stringify({ runId, cadence: 'round' }),
    });
    assert.equal(cadenceRes.status, 200);
    assert.equal(runner.getOrchestrator().getCadence(runId).cadence, 'round', 'the cadence change reached the real Orchestrator through the web server');

    // Review finding ("...agents/durable runs are hidden when the
    // daemon is stopped..."): the read-only /agents route the UI's
    // interrupt controls depend on.
    const agentsRes = await fetch(`${base}/api/groups/${encodeURIComponent(groupName)}/agents`, { headers: { cookie, host } });
    assert.equal(agentsRes.status, 200);
    const agentsBody = (await agentsRes.json()) as { ok: true; agents: Array<{ role: string | null }> };
    assert.equal(agentsBody.agents.length, 2);
    assert.ok(agentsBody.agents.some((a) => a.role === 'builder'));
    assert.ok(agentsBody.agents.some((a) => a.role === 'reviewer'));
  } finally {
    await webHandle.close();
    await runner.stop().catch(() => {});
    await teardownSession(runner.session);
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
    rmSync(groupStateDir(runner.groupKey), { recursive: true, force: true });
  }
});
