import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply } from 'fastify';
import { loadConfig } from '../config/loadConfig.js';
import { GroupStateReader } from './groupState.js';
import { SessionStore } from './session.js';
import { isAllowedRequest } from './security.js';
import { getSessionId, serializeSessionCookie } from './cookies.js';
import { renderPage } from './page.js';
import { controlSocketPathFor } from '../paths/platformPaths.js';
import { sendControlCommand } from '../control/socket.js';
import { FlockStateReader } from '../flock/FlockStateReader.js';

export interface WebServerOptions {
  configPath: string;
  // 0 (the default) lets the OS assign an ephemeral port -- a cold `npx
  // agentflock up` doesn't need a pre-known port, and letting the OS pick
  // means multiple invocations (or this test suite) never collide.
  port?: number;
  hostname?: string;
}

export interface WebServerHandle {
  port: number;
  hostname: string;
  // The full bootstrap URL an operator opens in a browser -- the token
  // lives ONLY in the fragment (plan §3.6), never a query string.
  bootstrapUrl: string;
  close(): Promise<void>;
}

// Every mutating route funnels through this -- Host+Origin check (DNS-
// rebinding / cross-origin defense), a valid session cookie (was this
// browser actually bootstrap-exchanged), and a matching CSRF header
// (defense in depth on top of SameSite=Strict, per plan §3.6). Read-only
// routes use the lighter requireSession below (SameSite=Strict already
// keeps the session cookie itself from ever being sent cross-site on a
// GET, which is what actually matters for a pure read).
function requireMutatingAuth(sessions: SessionStore, expectedHost: string, req: FastifyRequest, reply: FastifyReply): boolean {
  if (!isAllowedRequest({ origin: req.headers.origin, host: req.headers.host }, expectedHost)) {
    reply.code(403).send({ ok: false, error: 'origin/host check failed' });
    return false;
  }
  const sessionId = getSessionId(req.headers.cookie);
  if (!sessions.validateSession(sessionId)) {
    reply.code(401).send({ ok: false, error: 'no valid session' });
    return false;
  }
  const csrf = req.headers['x-agentflock-csrf'];
  if (!sessions.validateCsrf(sessionId, typeof csrf === 'string' ? csrf : undefined)) {
    reply.code(403).send({ ok: false, error: 'csrf check failed' });
    return false;
  }
  return true;
}

function requireSession(sessions: SessionStore, expectedHost: string, req: FastifyRequest, reply: FastifyReply): boolean {
  if ((req.headers.host ?? '') !== expectedHost) {
    reply.code(403).send({ ok: false, error: 'host check failed' });
    return false;
  }
  const sessionId = getSessionId(req.headers.cookie);
  if (!sessions.validateSession(sessionId)) {
    reply.code(401).send({ ok: false, error: 'no valid session' });
    return false;
  }
  return true;
}

async function forwardControlCommand(groupKey: string, command: string, payload: Record<string, unknown>) {
  return sendControlCommand(controlSocketPathFor(groupKey), { command, ...payload });
}

export async function startWebServer(opts: WebServerOptions): Promise<WebServerHandle> {
  const config = loadConfig(opts.configPath);
  const reader = new GroupStateReader(config);
  const flockReader = new FlockStateReader(config);
  const sessions = new SessionStore();
  const hostname = opts.hostname ?? '127.0.0.1';

  const app: FastifyInstance = Fastify({ logger: false });

  app.addHook('onSend', async (_req, reply, payload) => {
    // Baseline hardening headers -- defense in depth alongside the
    // application-level checks above, not a substitute for them.
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Content-Security-Policy', "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'");
    return payload;
  });

  app.get('/', async (_req, reply) => {
    reply.type('text/html; charset=utf-8').send(renderPage());
  });

  app.setErrorHandler((err, _req, reply) => {
    const message = err instanceof Error ? err.message : String(err);
    // GroupStateReader throws a plain Error for an unknown group/run name
    // -- surfaced as a real 404 with a clear message, not a generic 500
    // that looks like a server bug.
    if (message.startsWith('no group named') || message.startsWith('no flock named')) {
      return reply.code(404).send({ ok: false, error: message });
    }
    return reply.code(500).send({ ok: false, error: message });
  });

  // Fastify requires every route to be registered BEFORE listen() is
  // called -- but the Host/Origin check every route below needs depends
  // on the ACTUAL bound port, which is only known AFTER listen()
  // resolves (opts.port defaults to 0, an OS-assigned ephemeral port).
  // `expectedHost` is filled in once listen() completes, below; every
  // handler closes over this `let` binding and reads its value at
  // REQUEST time, not at route-registration time, so this ordering is
  // safe despite routes being defined first.
  let expectedHost = '';

  // Plan §3.6: the ONE route reachable without an existing session --
  // its whole job is to create one. Host-checked (loopback binding plus
  // this is the real DNS-rebinding defense); the single-use, TTL-bound,
  // 32-byte bootstrap token itself is what actually authorizes this
  // mutation, not an Origin header some browsers may omit on the very
  // first same-origin fetch after a fresh navigation.
  app.post('/api/session/exchange', async (req, reply) => {
    if ((req.headers.host ?? '') !== expectedHost) {
      return reply.code(403).send({ ok: false, error: 'host check failed' });
    }
    const body = req.body as { token?: unknown } | undefined;
    if (typeof body?.token !== 'string') {
      return reply.code(400).send({ ok: false, error: 'missing "token"' });
    }
    const result = sessions.exchangeBootstrapToken(body.token);
    if (!result) {
      return reply.code(401).send({ ok: false, error: 'invalid, expired, or already-used token' });
    }
    reply.header('Set-Cookie', serializeSessionCookie(result.sessionId));
    return { ok: true, csrfToken: result.csrfToken };
  });

  app.get('/api/groups', async (req, reply) => {
    if (!requireSession(sessions, expectedHost, req, reply)) return;
    return { ok: true, groups: await reader.listSummaries() };
  });

  app.get('/api/flocks', async (req, reply) => {
    if (!requireSession(sessions, expectedHost, req, reply)) return;
    return { ok: true, flocks: await Promise.all(flockReader.listFlockNames().map((name) => flockReader.summary(name))) };
  });

  app.get('/api/flocks/:name/runs', async (req, reply) => {
    if (!requireSession(sessions, expectedHost, req, reply)) return;
    const { name } = req.params as { name: string };
    return { ok: true, runIds: flockReader.listRunIds(name) };
  });

  app.get('/api/flocks/:name/runs/:runId', async (req, reply) => {
    if (!requireSession(sessions, expectedHost, req, reply)) return;
    const { name, runId } = req.params as { name: string; runId: string };
    const run = flockReader.runView(name, runId);
    if (!run) return reply.code(404).send({ ok: false, error: 'unknown flock run' });
    return { ok: true, run };
  });

  app.post('/api/flocks/:name/start', async (req, reply) => {
    if (!requireMutatingAuth(sessions, expectedHost, req, reply)) return;
    const { name } = req.params as { name: string };
    const body = req.body as { runId?: unknown } | undefined;
    if (typeof body?.runId !== 'string' || body.runId.length === 0) {
      return reply.code(400).send({ ok: false, error: 'missing non-empty "runId"' });
    }
    const res = await forwardControlCommand(flockReader.flockKeyFor(name), 'start_flock', { runId: body.runId }).catch((err) => ({
      ok: false as const,
      error: err instanceof Error ? err.message : String(err),
    }));
    return res;
  });

  app.post('/api/flocks/:name/reconcile', async (req, reply) => {
    if (!requireMutatingAuth(sessions, expectedHost, req, reply)) return;
    const { name } = req.params as { name: string };
    const body = req.body as { runId?: unknown } | undefined;
    if (typeof body?.runId !== 'string' || body.runId.length === 0) {
      return reply.code(400).send({ ok: false, error: 'missing non-empty "runId"' });
    }
    const res = await forwardControlCommand(flockReader.flockKeyFor(name), 'reconcile_flock', { runId: body.runId }).catch((err) => ({
      ok: false as const,
      error: err instanceof Error ? err.message : String(err),
    }));
    return res;
  });

  app.get('/api/groups/:name/runs', async (req, reply) => {
    if (!requireSession(sessions, expectedHost, req, reply)) return;
    const { name } = req.params as { name: string };
    return { ok: true, runIds: reader.listRunIds(name) };
  });

  app.get('/api/groups/:name/runs/:runId', async (req, reply) => {
    if (!requireSession(sessions, expectedHost, req, reply)) return;
    const { name, runId } = req.params as { name: string; runId: string };
    const run = reader.runView(name, runId);
    if (!run) return reply.code(404).send({ ok: false, error: 'unknown run' });
    return { ok: true, run };
  });

  // Review finding ("the UI lacks... cancel-turn, and kill controls"):
  // those controls need an agentId to target -- the durable agent
  // registry (schema v9), readable regardless of whether a daemon is
  // currently running (same read-only journal access as runs/agents
  // above).
  app.get('/api/groups/:name/agents', async (req, reply) => {
    if (!requireSession(sessions, expectedHost, req, reply)) return;
    const { name } = req.params as { name: string };
    return { ok: true, agents: reader.listAgents(name) };
  });

  // SSE: a periodic, explicitly LOSSY status snapshot (plan §3.6: "live
  // terminal tail (marked lossy)") -- a client that misses an event
  // between polls simply sees the next snapshot, never an inconsistent
  // partial state, since each event is a full re-read, not a diff.
  app.get('/api/groups/:name/stream', async (req, reply) => {
    if (!requireSession(sessions, expectedHost, req, reply)) return;
    const { name } = req.params as { name: string };
    if (!reader.listGroupNames().includes(name)) {
      return reply.code(404).send({ ok: false, error: `no group named "${name}" in this config` });
    }
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-content-type-options': 'nosniff',
    });
    let closed = false;
    req.raw.on('close', () => {
      closed = true;
    });
    while (!closed) {
      const summary = await reader.summary(name).catch(() => null);
      if (closed) break;
      reply.raw.write(`event: state\ndata: ${JSON.stringify(summary)}\n\n`);
      await new Promise((r) => setTimeout(r, 1500));
    }
    reply.raw.end();
  });

  app.post('/api/groups/:name/approve', async (req, reply) => {
    if (!requireMutatingAuth(sessions, expectedHost, req, reply)) return;
    const { name } = req.params as { name: string };
    const body = req.body as { runId?: unknown; signature?: unknown; editedTaskBody?: unknown } | undefined;
    if (typeof body?.runId !== 'string' || typeof body?.signature !== 'string') {
      return reply.code(400).send({ ok: false, error: 'missing "runId" or "signature"' });
    }
    const groupKey = reader.groupKeyFor(name);
    const res = await forwardControlCommand(groupKey, 'approve', {
      runId: body.runId,
      signature: body.signature,
      ...(typeof body.editedTaskBody === 'string' ? { editedTaskBody: body.editedTaskBody } : {}),
    }).catch((err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
    return res;
  });

  app.post('/api/groups/:name/reject-verdict', async (req, reply) => {
    if (!requireMutatingAuth(sessions, expectedHost, req, reply)) return;
    const { name } = req.params as { name: string };
    const body = req.body as { runId?: unknown; signature?: unknown; reason?: unknown } | undefined;
    if (typeof body?.runId !== 'string' || typeof body?.signature !== 'string' || typeof body?.reason !== 'string') {
      return reply.code(400).send({ ok: false, error: 'missing "runId", "signature", or "reason"' });
    }
    const groupKey = reader.groupKeyFor(name);
    const res = await forwardControlCommand(groupKey, 'reject_verdict', { runId: body.runId, signature: body.signature, reason: body.reason }).catch(
      (err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) })
    );
    return res;
  });

  app.post('/api/groups/:name/stop', async (req, reply) => {
    if (!requireMutatingAuth(sessions, expectedHost, req, reply)) return;
    const { name } = req.params as { name: string };
    const groupKey = reader.groupKeyFor(name);
    const res = await forwardControlCommand(groupKey, 'stop', {}).catch((err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
    return res;
  });

  // Review finding ("the UI lacks the requested control flexibility:
  // cadence switching, temporary turn-level micromanagement"): forwards
  // to GroupRunner's 'set_cadence' command (Journal-backed,
  // restart-safe). `revertAtStageId` makes a stricter cadence TEMPORARY
  // -- it auto-reverts to milestone once that stage completes, the
  // "micromanage until this milestone ends" pattern.
  app.post('/api/groups/:name/cadence', async (req, reply) => {
    if (!requireMutatingAuth(sessions, expectedHost, req, reply)) return;
    const { name } = req.params as { name: string };
    const body = req.body as { runId?: unknown; cadence?: unknown; revertAtStageId?: unknown } | undefined;
    if (typeof body?.runId !== 'string' || (body.cadence !== 'milestone' && body.cadence !== 'round' && body.cadence !== 'turn')) {
      return reply.code(400).send({ ok: false, error: 'missing "runId" or invalid "cadence"' });
    }
    const groupKey = reader.groupKeyFor(name);
    const res = await forwardControlCommand(groupKey, 'set_cadence', {
      runId: body.runId,
      cadence: body.cadence,
      ...(typeof body.revertAtStageId === 'string' ? { revertAtStageId: body.revertAtStageId } : {}),
    }).catch((err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
    return res;
  });

  // Review finding ("...steer-both..."): a human-injected steer note,
  // applied to BOTH agents' next dispatched prompts (Orchestrator's own
  // steer-note mechanism -- see setSteerNote's doc).
  app.post('/api/groups/:name/steer', async (req, reply) => {
    if (!requireMutatingAuth(sessions, expectedHost, req, reply)) return;
    const { name } = req.params as { name: string };
    const body = req.body as { runId?: unknown; stageId?: unknown; note?: unknown } | undefined;
    if (typeof body?.runId !== 'string' || typeof body?.stageId !== 'string' || typeof body?.note !== 'string' || body.note.length === 0) {
      return reply.code(400).send({ ok: false, error: 'missing "runId", "stageId", or non-empty "note"' });
    }
    const groupKey = reader.groupKeyFor(name);
    const res = await forwardControlCommand(groupKey, 'steer', { runId: body.runId, stageId: body.stageId, note: body.note }).catch((err) => ({
      ok: false as const,
      error: err instanceof Error ? err.message : String(err),
    }));
    return res;
  });

  // Review finding ("...cancel-turn, and kill controls"): the three-tier
  // interrupt contract, finally reachable from the UI. 'steer' is
  // rejected here on purpose -- it has no runtime call to make (use
  // POST .../steer above).
  app.post('/api/groups/:name/interrupt', async (req, reply) => {
    if (!requireMutatingAuth(sessions, expectedHost, req, reply)) return;
    const { name } = req.params as { name: string };
    const body = req.body as { agentId?: unknown; tier?: unknown } | undefined;
    if (typeof body?.agentId !== 'string' || (body.tier !== 'cancel-turn' && body.tier !== 'kill')) {
      return reply.code(400).send({ ok: false, error: 'missing "agentId" or invalid "tier" (cancel-turn|kill)' });
    }
    const groupKey = reader.groupKeyFor(name);
    const res = await forwardControlCommand(groupKey, 'interrupt', { agentId: body.agentId, tier: body.tier }).catch((err) => ({
      ok: false as const,
      error: err instanceof Error ? err.message : String(err),
    }));
    return res;
  });

  app.post('/api/groups/:name/abort-run', async (req, reply) => {
    if (!requireMutatingAuth(sessions, expectedHost, req, reply)) return;
    const { name } = req.params as { name: string };
    const body = req.body as { runId?: unknown; reason?: unknown } | undefined;
    if (typeof body?.runId !== 'string') {
      return reply.code(400).send({ ok: false, error: 'missing "runId"' });
    }
    const groupKey = reader.groupKeyFor(name);
    const res = await forwardControlCommand(groupKey, 'abort_run', {
      runId: body.runId,
      ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
    }).catch((err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }));
    return res;
  });

  // Review finding ("...edited prompt approval..."): 'approve' already
  // supports an optional editedTaskBody (forwarded since PR4's first
  // cut) -- this dedicated route exists so the client can express "I am
  // editing this gate's task body" without overloading the plain
  // approve button's request shape ambiguously. Functionally identical
  // to POST .../approve with editedTaskBody set; kept separate for a
  // clearer client-side action name.
  app.post('/api/groups/:name/edit-and-approve', async (req, reply) => {
    if (!requireMutatingAuth(sessions, expectedHost, req, reply)) return;
    const { name } = req.params as { name: string };
    const body = req.body as { runId?: unknown; signature?: unknown; editedTaskBody?: unknown } | undefined;
    if (typeof body?.runId !== 'string' || typeof body?.signature !== 'string' || typeof body?.editedTaskBody !== 'string') {
      return reply.code(400).send({ ok: false, error: 'missing "runId", "signature", or "editedTaskBody"' });
    }
    const groupKey = reader.groupKeyFor(name);
    const res = await forwardControlCommand(groupKey, 'approve', { runId: body.runId, signature: body.signature, editedTaskBody: body.editedTaskBody }).catch(
      (err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) })
    );
    return res;
  });

  await app.listen({ port: opts.port ?? 0, host: hostname });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('startWebServer: failed to determine the bound TCP address');
  const port = address.port;
  expectedHost = `${hostname}:${port}`;

  const bootstrapUrl = `http://${hostname}:${port}/#token=${sessions.getBootstrapToken()}`;

  return {
    port,
    hostname,
    bootstrapUrl,
    close: async () => {
      await app.close();
    },
  };
}
