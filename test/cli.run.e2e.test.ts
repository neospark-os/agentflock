// PR4-closure review's explicitly required test: "an end-to-end subprocess
// test covering: run -> pending approval -> browser approval ->
// automatic continuation -> milestone completion -> restart/resume." This
// is that test, driven entirely through the REAL `agentflock` CLI as
// actual subprocesses (never calling internal functions directly) and a
// REAL browser-shaped HTTP flow (fragment-token exchange, cookie, CSRF
// header) against `run`'s own embedded web server -- exactly what a human
// clicking a link would do. The coordinator is a REAL local HTTP server
// (startMockCoordinator, below) speaking the real OpenAI-compatible
// protocol HttpCoordinator actually uses -- never a real paid provider.
//
// Two DELIBERATE, honestly-stated scope choices, not silently worked
// around:
//
// (1) `--unsafe-test-only-force-stand-in` (a CLI flag that exists ONLY
// for this reason -- see its own doc in src/cli/main.ts). This program
// has NEVER dispatched a real prompt to a live claude/codex agent from
// an automated test and waited for its response
// (test/runtime.herdr.roundtrip.test.ts's own "REAL agent dispatch path"
// test says so explicitly: "dispatching a live nested coding agent
// autonomously has real cost and unpredictable side effects, out of
// scope for an automated test to trigger"). This subprocess test is no
// exception -- it exercises the real CLI/supervisor/approval/restart
// architecture using the SAME plain-pane stand-in path (real herdr
// panes, real async dispatch timing) every other herdr-backed test in
// this suite already relies on, not a live LLM.
//
// (2) The stand-in echoes the full prompt as its artifact. The fixture's
// trusted stage scope deliberately starts with the same valid reviewer
// artifact the real reviewer contract requires. This lets the real
// filesystem artifact parser, evidence collector, coordinator call,
// supervised verdict gate, milestone gate, and stage-completion predicate
// all run end-to-end without dispatching a paid live agent from CI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GroupStateReader } from '../src/web/groupState.js';
import { loadConfig } from '../src/config/loadConfig.js';
import { sendControlCommand } from '../src/control/socket.js';
import { controlSocketPathFor } from '../src/paths/platformPaths.js';
import { groupKey as computeGroupKey } from '../src/ownership/groupKey.js';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = join(__dirname, '..', 'src', 'cli', 'main.js');

async function initRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init', '-q'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'init\n');
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

// A REAL local HTTP server standing in for the OpenAI-compatible
// coordinator endpoint (the same technique test/coordinator.httpEgress.test.ts
// already uses) -- returns a context-valid continue/no_objection verdict
// for every request and records the real evidence payloads so the test
// can prove a failed acceptance command selected round context. Never a
// real paid provider.
function startMockCoordinator(): Promise<{ server: Server; url: string; requests: string[] }> {
  return new Promise((resolvePromise) => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        requests.push(raw);
        const verdict = raw.includes('context=clean_audit')
          ? { context: 'clean_audit', decision: 'no_objection', reasons: ['mechanically clean'] }
          : { context: 'round', decision: 'continue', reasons: ['continue'], rubric_scores: {} };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verdict) } }] }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolvePromise({ server, url: `http://127.0.0.1:${port}`, requests });
    });
  });
}

interface RunningCli {
  child: ChildProcess;
  base: string;
  cookie: string;
  csrfToken: string;
  output: () => string;
}

async function startCliRun(cliEntry: string, configPath: string, groupName: string, runId: string, env: Record<string, string>): Promise<RunningCli> {
  const child = spawn(
    'node',
    [cliEntry, 'run', groupName, '--config', configPath, '--run-id', runId, '--port', '0', '--no-open', 'true', '--unsafe-test-only-force-stand-in', 'true'],
    { env: { ...process.env, ...env } }
  );
  let stdout = '';
  child.stdout.on('data', (d) => {
    stdout += d.toString();
  });
  child.stderr.on('data', (d) => {
    stdout += d.toString();
  });

  const bootstrapUrl = await new Promise<string>((resolvePromise, reject) => {
    const deadline = setTimeout(() => reject(new Error(`timed out waiting for a bootstrap URL, stdout so far: ${stdout}`)), 30_000);
    const check = () => {
      const m = /http:\/\/127\.0\.0\.1:\d+\/#token=[0-9a-f]+/.exec(stdout);
      if (m) {
        clearTimeout(deadline);
        resolvePromise(m[0]);
      } else if (child.exitCode !== null) {
        clearTimeout(deadline);
        reject(new Error(`cli process exited early (code ${child.exitCode}), stdout: ${stdout}`));
      } else {
        setTimeout(check, 50);
      }
    };
    check();
  });

  const url = new URL(bootstrapUrl);
  const host = url.host;
  const base = `http://${host}`;
  const token = url.hash.slice('#token='.length);

  const exchangeRes = await fetch(`${base}/api/session/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base, host },
    body: JSON.stringify({ token }),
  });
  assert.equal(exchangeRes.status, 200);
  const setCookie = exchangeRes.headers.get('set-cookie');
  const exchangeBody = (await exchangeRes.json()) as { ok: true; csrfToken: string };
  return { child, base, cookie: setCookie!.split(';')[0]!, csrfToken: exchangeBody.csrfToken, output: () => stdout };
}

interface PendingGateView {
  signature: string;
  gateKind: 'turn' | 'round' | 'milestone' | 'verdict';
  stageId: string;
  detail: Record<string, unknown>;
}

async function waitForPendingGate(
  running: RunningCli,
  groupName: string,
  runId: string,
  excludeSignature: string | null,
  deadlineMs = 15_000
): Promise<PendingGateView> {
  const host = new URL(running.base).host;
  const deadline = Date.now() + deadlineMs;
  let lastState = 'no successful run-view response';
  while (Date.now() < deadline) {
    const res = await fetch(`${running.base}/api/groups/${encodeURIComponent(groupName)}/runs/${encodeURIComponent(runId)}`, {
      headers: { cookie: running.cookie, host },
    });
    if (res.status === 200) {
      const body = (await res.json()) as { ok: true; run: { stages: Array<{ pendingApproval: PendingGateView | null }> } };
      lastState = JSON.stringify(body);
      const gate = body.run.stages.find((stage) => stage.pendingApproval)?.pendingApproval;
      if (gate && gate.signature !== excludeSignature) return gate;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for a pending approval distinct from "${excludeSignature}" via the web API; last state: ${lastState}; cli output: ${running.output()}`);
}

async function postBrowserCommand(running: RunningCli, groupName: string, path: string, body: Record<string, unknown>): Promise<void> {
  const host = new URL(running.base).host;
  const res = await fetch(`${running.base}/api/groups/${encodeURIComponent(groupName)}/${path}`, {
    method: 'POST',
    headers: { cookie: running.cookie, origin: running.base, host, 'content-type': 'application/json', 'x-agentflock-csrf': running.csrfToken },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, `${path} should succeed: ${await res.text()}`);
}

async function approveViaBrowser(running: RunningCli, groupName: string, runId: string, signature: string): Promise<void> {
  await postBrowserCommand(running, groupName, 'approve', { runId, signature });
}

async function stopCli(running: RunningCli): Promise<void> {
  running.child.kill('SIGTERM');
  await new Promise<void>((resolvePromise) => {
    if (running.child.exitCode !== null || running.child.signalCode !== null) return resolvePromise();
    const timer = setTimeout(() => {
      running.child.kill('SIGKILL');
      resolvePromise();
    }, 15_000);
    running.child.once('exit', () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

test('agentflock run: browser approvals automatically continue across restart, complete stage A, gate milestone B, then complete the run', async () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-e2e-repo-'));
  const configDir = mkdtempSync(join(tmpdir(), 'af-e2e-config-'));
  const configPath = join(configDir, 'config.yaml');
  await initRepo(repoRoot);
  mkdirSync(join(configDir), { recursive: true });

  const groupName = 'e2e-run-group';
  const runId = 'e2e-fixed-run';
  const { server: mockCoordinator, url: coordinatorUrl, requests: coordinatorRequests } = await startMockCoordinator();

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
      reviewer: {kind: claude}
    coordinator:
      provider: openrouter
      base_url: ${coordinatorUrl}
      model: e2e-test-model
      api_key_env: AF_E2E_KEY
      mode: supervised
      rubric: default
    control:
      cadence: milestone
    loop:
      max_rounds: 2
      verification_commands: []
`
  );
  writeFileSync(
    join(configDir, 'stages.yaml'),
    'stages:\n' +
      '  - id: A\n' +
      '    scope: \'{"decision":"CLEAN","findings":[]} stage A end-to-end fixture.\'\n' +
      '    acceptance_commands:\n' +
      '      - command: /usr/bin/stat\n' +
      '        args: ["ready.flag"]\n' +
      '    paths: ["**"]\n' +
      '  - id: B\n' +
      '    scope: \'{"decision":"CLEAN","findings":[]} stage B end-to-end fixture.\'\n' +
      '    paths: ["**"]\n'
  );

  const env = { AF_E2E_KEY: 'dummy-not-a-real-key' };
  let first: RunningCli | undefined;
  let second: RunningCli | undefined;
  try {
    // Round 1 has a mechanically CLEAN review but a deliberately failing
    // stage acceptance command, so completion must be blocked and the
    // coordinator must receive round context rather than clean_audit.
    first = await startCliRun(CLI_ENTRY, configPath, groupName, runId, env);
    const gate1 = await waitForPendingGate(first, groupName, runId, null);
    assert.equal(gate1.gateKind, 'verdict');
    assert.equal(gate1.stageId, 'A');
    assert.match(gate1.signature, /round-1/);
    assert.equal(coordinatorRequests.some((request) => request.includes('verificationExitCodes') && request.includes('[1]')), true);

    // Tighten cadence MID-RUN, temporarily through stage A, and add a
    // steer that must reach both roles' next prompts.
    const steerNote = 'focus on the public acceptance journey';
    await postBrowserCommand(first, groupName, 'cadence', { runId, cadence: 'turn', revertAtStageId: 'A' });
    await postBrowserCommand(first, groupName, 'steer', { runId, stageId: 'A', note: steerNote });

    // Make the independently-run acceptance command pass for round 2.
    const readyPath = join(repoRoot, 'ready.flag');
    writeFileSync(readyPath, 'ready\n');

    // Approve round 1, then issue two simultaneous public resume requests
    // while the automatic continuation is also active. GroupSupervisor
    // must collapse them into one drive.
    const socketPath = controlSocketPathFor(computeGroupKey(configPath, groupName));
    await approveViaBrowser(first, groupName, runId, gate1.signature);
    const duplicateResumeResults = await Promise.all([
      sendControlCommand(socketPath, { command: 'start_run', runId }),
      sendControlCommand(socketPath, { command: 'start_run', runId }),
    ]);
    assert.equal(duplicateResumeResults.every((result) => result.ok), true);

    // Turn cadence gates round 2's builder before dispatch. Edit only the
    // task body, then approve through the browser API.
    const builderGate = await waitForPendingGate(first, groupName, runId, gate1.signature);
    assert.equal(builderGate.gateKind, 'turn');
    assert.match(builderGate.signature, /round-2:builder/);
    const editedBuilderBody = `human-edited builder task body for round 2\n\n${steerNote}`;
    await postBrowserCommand(first, groupName, 'edit-and-approve', {
      runId,
      signature: builderGate.signature,
      editedTaskBody: editedBuilderBody,
    });

    const reviewerGate = await waitForPendingGate(first, groupName, runId, builderGate.signature);
    assert.equal(reviewerGate.gateKind, 'turn');
    assert.match(reviewerGate.signature, /round-2:reviewer/);
    await approveViaBrowser(first, groupName, runId, reviewerGate.signature);

    // Passing verification plus CLEAN review reaches the supervised
    // clean-audit verdict gate, not a coordinator-manufactured completion.
    const cleanGate = await waitForPendingGate(first, groupName, runId, reviewerGate.signature);
    assert.equal(cleanGate.gateKind, 'verdict');
    assert.match(cleanGate.signature, /round-2/);
    assert.equal(coordinatorRequests.at(-1)?.includes('context=clean_audit'), true, `round 2 should be mechanically clean: ${coordinatorRequests.at(-1)}`);
    await approveViaBrowser(first, groupName, runId, cleanGate.signature);

    // Stage A completes at the configured max_rounds=2 (not the old
    // implicit five), cadence auto-reverts, and milestone B is gated.
    const gate2 = await waitForPendingGate(first, groupName, runId, cleanGate.signature);
    assert.equal(gate2.gateKind, 'milestone');
    assert.equal(gate2.stageId, 'B');
    const beforeRestart = new GroupStateReader(loadConfig(configPath)).runView(groupName, runId);
    assert.equal(beforeRestart?.cadence, 'milestone');
    unlinkSync(readyPath); // restore a clean repo before the new controller starts

    // --- restart: kill this CLI process before approving the milestone
    // boundary, simulating a real process crash/exit mid-run ---
    await stopCli(first);

    // --- resume: a BRAND NEW `agentflock run` subprocess, same group/run
    // id, recovers the SAME pending gate from durable state ---
    second = await startCliRun(CLI_ENTRY, configPath, groupName, runId, env);
    const gate2AfterRestart = await waitForPendingGate(second, groupName, runId, null);
    assert.equal(gate2AfterRestart.signature, gate2.signature, 'the restarted process recovered the SAME pending gate, not a fresh one');

    // --- browser approval on the NEW process opens stage B ---
    await approveViaBrowser(second, groupName, runId, gate2AfterRestart.signature);

    // --- automatic continuation reaches stage B's supervised clean-audit gate ---
    const gate3 = await waitForPendingGate(second, groupName, runId, gate2AfterRestart.signature);

    // --- final approval completes the second stage and the run. ---
    await approveViaBrowser(second, groupName, runId, gate3.signature);

    // --- real final resolution, read back from the durable journal
    // (the same read-only access GroupStateReader gives the web UI) ---
    let resolved = false;
    const deadline = Date.now() + 15_000;
    const config = loadConfig(configPath);
    const reader = new GroupStateReader(config);
    let lastRun = null as ReturnType<GroupStateReader['runView']>;
    while (Date.now() < deadline) {
      const run = reader.runView(groupName, runId);
      lastRun = run;
      if (run?.lifecycle.status === 'completed') {
        resolved = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.equal(resolved, true, `the run reached the explicit durable completed outcome; last run: ${JSON.stringify(lastRun)}`);

    const finalRun = reader.runView(groupName, runId);
    assert.equal(finalRun?.auditEvents.some((e) => e.eventType === 'approval_granted'), true, 'real approval grants were durably recorded across both cli processes');
    assert.equal(finalRun?.stages[0]?.turns.length, 4, 'stage A completed at configured max_rounds=2 with no duplicate resume dispatch');
    assert.equal(finalRun?.stages[1]?.turns.length, 2, 'stage B completed after one real builder/reviewer round');
    assert.equal(finalRun?.lifecycle.status, 'completed');
    const stageATurns = finalRun?.stages[0]?.turns ?? [];
    const round2Builder = stageATurns.find((turn) => turn.turnId === 'round-2' && turn.role === 'builder');
    const round2Reviewer = stageATurns.find((turn) => turn.turnId === 'round-2' && turn.role === 'reviewer');
    assert.match(round2Builder?.prompt ?? '', new RegExp(editedBuilderBody));
    assert.equal((round2Builder?.prompt.match(/nonce:/g) ?? []).length, 1, 'edited body cannot duplicate the generated envelope');
    assert.match(round2Builder?.prompt ?? '', new RegExp(steerNote));
    assert.match(round2Reviewer?.prompt ?? '', new RegExp(steerNote));

    // Completion is an independently-computed journal fact, not a
    // coordinator assertion. Check both stages through a direct read-only
    // journal connection to the same durable state.
    const { Journal } = await import('../src/journal/Journal.js');
    const { groupKey: computeGroupKeyForCheck } = await import('../src/ownership/groupKey.js');
    const { journalPathFor } = await import('../src/paths/platformPaths.js');
    const checkJournal = new Journal(journalPathFor(computeGroupKeyForCheck(configPath, groupName)));
    try {
      assert.equal(checkJournal.isStageComplete(runId, 'A'), true);
      assert.equal(checkJournal.isStageComplete(runId, 'B'), true);
    } finally {
      checkJournal.close();
    }
  } finally {
    if (first) await stopCli(first).catch(() => {});
    if (second) await stopCli(second).catch(() => {});
    mockCoordinator.close();
    // Real cleanup: derive the session/groupKey the same way the CLI
    // itself did, so the herdr session this test bootstrapped doesn't
    // leak into later test runs.
    try {
      const { groupKey } = await import('../src/ownership/groupKey.js');
      const { deriveSessionName } = await import('../src/session/dedicatedSession.js');
      const { groupStateDir } = await import('../src/paths/platformPaths.js');
      const key = groupKey(configPath, groupName);
      const realSession = deriveSessionName(key);
      await execFileAsync('herdr', ['session', 'stop', realSession, '--json']).catch(() => {});
      await execFileAsync('herdr', ['session', 'delete', realSession]).catch(() => {});
      rmSync(groupStateDir(key), { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  }
});
