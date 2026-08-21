// PR4: the real CLI entry point, invoked as an actual subprocess (`node
// dist/src/cli/main.js ...`) -- not calling internal functions directly,
// since the whole point is proving the thing a user actually runs
// (`agentflock <command>`) behaves correctly end to end, argv parsing
// included.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = join(__dirname, '..', 'src', 'cli', 'main.js');

async function runCli(args: string[], env: Record<string, string> = {}): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync('node', [CLI_ENTRY, ...args], { env: { ...process.env, ...env } });
    return { stdout, stderr, code: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return { stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: e.code ?? 1 };
  }
}

async function initRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init', '-q'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'init\n');
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'af-cli-'));
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  await initRepo(repoDir);
  const configPath = join(dir, 'config.yaml');
  writeFileSync(
    configPath,
    `
groups:
  cli-smoke:
    repo: ${repoDir}
    allow_dirty: false
    stage_manifest: stages.yaml
    agents:
      builder: {kind: claude}
      reviewer: {kind: codex}
    coordinator:
      provider: openrouter
      base_url: https://openrouter.ai/api/v1
      model: gpt-5.6-luna
      api_key_env: AF_TEST_API_KEY
      mode: shadow
      rubric: default
    control:
      cadence: milestone
    loop:
      max_rounds: 5
      verification_commands: []
`
  );
  writeFileSync(join(dir, 'stages.yaml'), 'stages:\n  - id: A\n    scope: cli smoke\n    paths: ["**"]\n');
  return { dir, repoDir, configPath };
}

test('cli: with no command, prints usage and exits 0', async () => {
  const res = await runCli([]);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /agentflock <command>/);
  assert.match(res.stdout, /doctor/);
  assert.match(res.stdout, /up /);
});

test('cli doctor: a clean repo with the API key set and agent CLIs on PATH passes every hard check', async () => {
  const { dir, configPath } = await setup();
  try {
    const res = await runCli(['doctor', '--config', configPath], { AF_TEST_API_KEY: 'dummy' });
    assert.equal(res.code, 0);
    assert.match(res.stdout, /all hard checks passed/);
    assert.match(res.stdout, /Node\.js version/);
    assert.match(res.stdout, /herdr on PATH/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli doctor: a dirty working tree is reported as a HARD failure, and the process exits non-zero', async () => {
  const { dir, repoDir, configPath } = await setup();
  try {
    writeFileSync(join(repoDir, 'uncommitted.txt'), 'dirty\n');
    const res = await runCli(['doctor', '--config', configPath], { AF_TEST_API_KEY: 'dummy' });
    assert.notEqual(res.code, 0);
    assert.match(res.stdout, /working tree: dirty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli doctor: a missing coordinator API key is a SOFT warning -- it does not fail the whole doctor run', async () => {
  const { dir, configPath } = await setup();
  try {
    const env = { ...process.env } as Record<string, string>;
    delete env.AF_TEST_API_KEY;
    const res = await runCli(['doctor', '--config', configPath], env);
    assert.equal(res.code, 0, 'a missing API key alone must not be a hard failure -- the group is still viewable read-only');
    assert.match(res.stdout, /is not set/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: an unknown group name is rejected with a clear, actionable error and a non-zero exit', async () => {
  const { dir, configPath } = await setup();
  try {
    const res = await runCli(['status', 'no-such-group', '--config', configPath]);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /no group named "no-such-group"/);
    assert.match(res.stderr, /known groups: cli-smoke/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: status/stop on a group with no daemon running report that clearly, not a crash', async () => {
  const { dir, configPath } = await setup();
  try {
    const status = await runCli(['status', 'cli-smoke', '--config', configPath]);
    assert.equal(status.code, 0);
    assert.match(status.stdout, /not running/);

    const stop = await runCli(['stop', 'cli-smoke', '--config', configPath]);
    assert.equal(stop.code, 0);
    assert.match(stop.stdout, /does not appear to be running/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: logs for a run that was never recorded reports that clearly', async () => {
  const { dir, configPath } = await setup();
  try {
    const res = await runCli(['logs', 'cli-smoke', 'run-that-never-happened', '--config', configPath]);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /no recorded run/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: a missing config file produces a clear error, not a stack trace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-cli-noconfig-'));
  try {
    const res = await runCli(['doctor', '--config', join(dir, 'does-not-exist.yaml')]);
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /no config file found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Review finding ("`agentflock up` starts only the web server"): `up` now
// ALSO starts a real, persistent GroupSupervisor per configured group --
// real herdr session bootstrap, real `claude`/`codex` agent spawning
// (both genuinely available on PATH in this environment; no
// forceStandIn escape hatch exists on the real CLI path, by design --
// see HerdrRuntime's own "stand-ins are impossible without an explicit
// test-only option" invariant). That makes this test genuinely slower
// than before (real agent CLI startup, not a no-op), and it must clean
// up the REAL herdr session `up` bootstraps, which the pre-existing
// version of this test never needed to do.
async function waitForChildExit(child: import('node:child_process').ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolvePromise) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolvePromise();
    }, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolvePromise();
    });
  });
}

test('cli up: reaches a real, token-gated web view without opening the desktop browser', async () => {
  const { dir, configPath } = await setup();
  const { spawn } = await import('node:child_process');
  const child = spawn('node', [CLI_ENTRY, 'up', '--config', configPath, '--port', '0', '--no-open', 'true'], {
    env: { ...process.env, AF_TEST_API_KEY: 'dummy' },
  });
  let stdout = '';
  child.stdout.on('data', (d) => {
    stdout += d.toString();
  });
  let session = '';
  try {
    const bootstrapUrl = await new Promise<string>((resolvePromise, reject) => {
      // Generous: this now waits on REAL herdr session bootstrap plus
      // REAL builder+reviewer agent CLI startup for the configured
      // group, not just an instant web-server-only boot.
      const deadline = setTimeout(() => reject(new Error(`timed out waiting for a bootstrap URL in stdout, got: ${stdout}`)), 60_000);
      const check = () => {
        const sessionMatch = /session (agentflock-[0-9a-f]+)/.exec(stdout);
        if (sessionMatch) session = sessionMatch[1]!;
        const m = /http:\/\/127\.0\.0\.1:\d+\/#token=[0-9a-f]+/.exec(stdout);
        if (m) {
          clearTimeout(deadline);
          resolvePromise(m[0]);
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
    assert.ok(setCookie);

    const groupsRes = await fetch(`${base}/api/groups`, { headers: { cookie: setCookie!.split(';')[0]!, host } });
    assert.equal(groupsRes.status, 200);
    const body = (await groupsRes.json()) as { ok: true; groups: Array<{ name: string; running: boolean }> };
    assert.equal(body.groups[0]?.name, 'cli-smoke');
    assert.equal(body.groups[0]?.running, true, 'this group\'s supervisor genuinely started (real agents spawned), not just the web server');
  } finally {
    child.kill('SIGTERM');
    // Bounded wait for a clean shutdown (real supervisor teardown --
    // releasing the ownership lock, closing the control socket) before
    // falling back to SIGKILL, so this test can never hang the whole
    // suite even if shutdown genuinely gets stuck.
    await waitForChildExit(child, 15_000);
    if (session) {
      await execFileAsync('herdr', ['session', 'stop', session, '--json']).catch(() => {});
      await execFileAsync('herdr', ['session', 'delete', session]).catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
