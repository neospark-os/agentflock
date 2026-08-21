// PR4: real HTTP requests against a real Fastify server -- the fragment-
// bootstrap token exchange, the HttpOnly/SameSite session cookie, the
// CSRF double-submit header, and Host/Origin validation are all
// exercised as actual network round-trips (via fetch()), not mocked --
// the same discipline this program applies to herdr itself (S0's own
// standing lesson: prove real state via real reads, not simulated ones).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { startWebServer } from '../src/web/server.js';

const execFileAsync = promisify(execFile);

async function initRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init', '-q'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'init\n');
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'af-web-'));
  const repoDir = join(dir, 'repo');
  await import('node:fs').then((fs) => fs.mkdirSync(repoDir, { recursive: true }));
  await initRepo(repoDir);
  const configPath = join(dir, 'config.yaml');
  writeFileSync(
    configPath,
    `
groups:
  smoke:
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
      api_key_env: OPENROUTER_API_KEY
      mode: shadow
      rubric: default
    control:
      cadence: milestone
    loop:
      max_rounds: 5
      verification_commands: []
flocks:
  release:
    groups: [smoke]
`
  );
  writeFileSync(join(dir, 'stages.yaml'), 'stages:\n  - id: A\n    scope: smoke\n    paths: ["**"]\n');
  return { dir, repoDir, configPath };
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
  assert.ok(setCookie);
  const body = (await res.json()) as { ok: true; csrfToken: string };
  return { cookie: setCookie!.split(';')[0]!, csrfToken: body.csrfToken };
}

test('web server: the full bootstrap-token -> session-cookie -> authenticated-read flow works end to end, over real HTTP', async () => {
  const { dir, configPath } = await setup();
  const handle = await startWebServer({ configPath });
  try {
    const host = `${handle.hostname}:${handle.port}`;
    const base = `http://${host}`;
    const token = tokenFromBootstrapUrl(handle.bootstrapUrl);

    const pageRes = await fetch(base, { headers: { host } });
    assert.equal(pageRes.status, 200);
    const page = await pageRes.text();
    assert.match(page, /setInterval\(refreshFromDurableState, 1500\)/, 'the UI keeps projecting live durable state without taking over an external browser');

    const { cookie } = await exchange(base, host, token);

    const groupsRes = await fetch(`${base}/api/groups`, { headers: { cookie, host } });
    assert.equal(groupsRes.status, 200);
    const groupsBody = (await groupsRes.json()) as { ok: true; groups: Array<{ name: string; running: boolean }> };
    assert.equal(groupsBody.groups.length, 1);
    assert.equal(groupsBody.groups[0]?.name, 'smoke');
    assert.equal(groupsBody.groups[0]?.running, false, 'no daemon is running for this group in this test');
    const flocksRes = await fetch(`${base}/api/flocks`, { headers: { cookie, host } });
    assert.equal(flocksRes.status, 200);
    const flocksBody = (await flocksRes.json()) as { flocks: Array<{ name: string; flockKey: string; groups: string[]; running: boolean }> };
    assert.deepEqual(flocksBody.flocks, [{ name: 'release', flockKey: flocksBody.flocks[0]?.flockKey, groups: ['smoke'], running: false }]);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('web server: a bootstrap token is single-use -- a second exchange attempt with the SAME token fails', async () => {
  const { dir, configPath } = await setup();
  const handle = await startWebServer({ configPath });
  try {
    const host = `${handle.hostname}:${handle.port}`;
    const base = `http://${host}`;
    const token = tokenFromBootstrapUrl(handle.bootstrapUrl);
    await exchange(base, host, token);

    const second = await fetch(`${base}/api/session/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, host },
      body: JSON.stringify({ token }),
    });
    assert.equal(second.status, 401);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('web server: a read route with no session cookie at all is rejected', async () => {
  const { dir, configPath } = await setup();
  const handle = await startWebServer({ configPath });
  try {
    const host = `${handle.hostname}:${handle.port}`;
    const res = await fetch(`http://${host}/api/groups`, { headers: { host } });
    assert.equal(res.status, 401);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('web server: a mutating route without the CSRF header is rejected even with a valid session cookie', async () => {
  const { dir, configPath } = await setup();
  const handle = await startWebServer({ configPath });
  try {
    const host = `${handle.hostname}:${handle.port}`;
    const base = `http://${host}`;
    const token = tokenFromBootstrapUrl(handle.bootstrapUrl);
    const { cookie } = await exchange(base, host, token);

    const res = await fetch(`${base}/api/groups/smoke/stop`, {
      method: 'POST',
      headers: { cookie, origin: base, host, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 403);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Review finding ("the UI lacks the requested control flexibility:
// cadence switching... steer-both, cancel-turn, and kill controls"):
// these four new mutating routes share the exact same requireMutatingAuth
// helper already proven above (Origin/Host/CSRF, via /stop) -- this just
// confirms each NEW route is actually wired through it too, not
// forgotten and left open.
test('web server: cadence/steer/interrupt/abort/edit-and-approve all enforce the same CSRF check as every other mutating route', async () => {
  const { dir, configPath } = await setup();
  const handle = await startWebServer({ configPath });
  try {
    const host = `${handle.hostname}:${handle.port}`;
    const base = `http://${host}`;
    const token = tokenFromBootstrapUrl(handle.bootstrapUrl);
    const { cookie } = await exchange(base, host, token);
    const headers = { cookie, origin: base, host, 'content-type': 'application/json' };

    const routes = [
      { path: 'cadence', body: { runId: 'r', cadence: 'turn' } },
      { path: 'steer', body: { runId: 'r', stageId: 'A', note: 'x' } },
      { path: 'interrupt', body: { agentId: 'a', tier: 'kill' } },
      { path: 'abort-run', body: { runId: 'r' } },
      { path: 'edit-and-approve', body: { runId: 'r', signature: 's', editedTaskBody: 'x' } },
    ];
    for (const route of routes) {
      const res = await fetch(`${base}/api/groups/smoke/${route.path}`, { method: 'POST', headers, body: JSON.stringify(route.body) });
      assert.equal(res.status, 403, `${route.path} without a CSRF header must be rejected`);
    }
    const flockStart = await fetch(`${base}/api/flocks/release/start`, { method: 'POST', headers, body: JSON.stringify({ runId: 'r' }) });
    assert.equal(flockStart.status, 403, 'flock launch without a CSRF header must be rejected');
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('web server: a mutating route with a WRONG csrf token is rejected -- the check actually validates the value, not just its presence', async () => {
  const { dir, configPath } = await setup();
  const handle = await startWebServer({ configPath });
  try {
    const host = `${handle.hostname}:${handle.port}`;
    const base = `http://${host}`;
    const token = tokenFromBootstrapUrl(handle.bootstrapUrl);
    const { cookie } = await exchange(base, host, token);

    const res = await fetch(`${base}/api/groups/smoke/stop`, {
      method: 'POST',
      headers: { cookie, origin: base, host, 'content-type': 'application/json', 'x-agentflock-csrf': 'totally-wrong-value' },
      body: '{}',
    });
    assert.equal(res.status, 403);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('web server: a mutating route from a DIFFERENT Origin is rejected, even with a valid session cookie and CSRF token', async () => {
  const { dir, configPath } = await setup();
  const handle = await startWebServer({ configPath });
  try {
    const host = `${handle.hostname}:${handle.port}`;
    const base = `http://${host}`;
    const token = tokenFromBootstrapUrl(handle.bootstrapUrl);
    const { cookie, csrfToken } = await exchange(base, host, token);

    const res = await fetch(`${base}/api/groups/smoke/stop`, {
      method: 'POST',
      headers: { cookie, origin: 'http://evil.example', host, 'content-type': 'application/json', 'x-agentflock-csrf': csrfToken },
      body: '{}',
    });
    assert.equal(res.status, 403);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// fetch()/undici deliberately forbid a caller from overriding the `Host`
// header -- it's a "forbidden request-header" in the Fetch spec, the same
// restriction a real browser enforces, which is WHY the Host check is a
// meaningful defense in the first place: a browser navigating to
// `http://attacker.example/` that DNS-rebinds to 127.0.0.1 sends
// `Host: attacker.example` as an ordinary, unspoofed consequence of what
// URL it's fetching, not something JS chose to set. A raw `node:http`
// client (standing in for that scenario, or any non-browser HTTP client)
// CAN set an arbitrary Host header when connecting directly to the port,
// which is exactly what this test needs to exercise the check at all.
function rawRequest(port: number, hostHeader: string, path: string): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method: 'GET', headers: { host: hostHeader } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('web server: a request with the WRONG Host header is rejected outright (DNS-rebinding defense)', async () => {
  const { dir, configPath } = await setup();
  const handle = await startWebServer({ configPath });
  try {
    const res = await rawRequest(handle.port, 'evil.example', '/api/groups');
    assert.equal(res.status, 403);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('web server: unknown token, expired/garbage tokens never exchange -- and the index page itself needs no session at all', async () => {
  const { dir, configPath } = await setup();
  const handle = await startWebServer({ configPath });
  try {
    const host = `${handle.hostname}:${handle.port}`;
    const base = `http://${host}`;
    const bad = await fetch(`${base}/api/session/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, host },
      body: JSON.stringify({ token: 'not-the-real-token' }),
    });
    assert.equal(bad.status, 401);

    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /AgentFlock/);
    // The rendered page never interpolates agent content into markup at
    // all -- it is a static shell; nothing here to assert per-request,
    // this just confirms the shell itself loads without any session.
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('web server: an unknown group name in the URL path is rejected with a clear error, not a 500 or a crash', async () => {
  const { dir, configPath } = await setup();
  const handle = await startWebServer({ configPath });
  try {
    const host = `${handle.hostname}:${handle.port}`;
    const base = `http://${host}`;
    const token = tokenFromBootstrapUrl(handle.bootstrapUrl);
    const { cookie } = await exchange(base, host, token);

    const res = await fetch(`${base}/api/groups/does-not-exist/runs`, { headers: { cookie, host } });
    assert.equal(res.status, 404, 'an unknown group name is a clear 404, not a 200 with an empty (misleadingly "valid-looking") result');

    const stillWorks = await fetch(`${base}/api/groups`, { headers: { cookie, host } });
    assert.equal(stillWorks.status, 200, 'the server survives a bad request for one group and keeps serving others');
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('web server: the SSE stream sends a real state event for a known group, and 404s outright for an unknown one', async () => {
  const { dir, configPath } = await setup();
  const handle = await startWebServer({ configPath });
  try {
    const host = `${handle.hostname}:${handle.port}`;
    const base = `http://${host}`;
    const token = tokenFromBootstrapUrl(handle.bootstrapUrl);
    const { cookie } = await exchange(base, host, token);

    const badRes = await fetch(`${base}/api/groups/does-not-exist/stream`, { headers: { cookie, host } });
    assert.equal(badRes.status, 404);

    const res = await fetch(`${base}/api/groups/smoke/stream`, { headers: { cookie, host } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    assert.match(chunk, /^event: state\ndata: /);
    await reader.cancel();
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
