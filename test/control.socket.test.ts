import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startControlServer, sendControlCommand } from '../src/control/socket.js';

test('control socket: round-trips a request/response pair over the real unix socket', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-control-'));
  const socketPath = join(dir, 'control.sock');
  try {
    const server = await startControlServer(socketPath, (req) => {
      if (req.command === 'status') return { ok: true, echoed: req.foo };
      return { ok: false, error: 'unknown' };
    });
    assert.ok(existsSync(socketPath));
    const res = await sendControlCommand(socketPath, { command: 'status', foo: 'bar' });
    assert.deepEqual(res, { ok: true, echoed: 'bar' });
    await server.close();
    assert.equal(existsSync(socketPath), false, 'close() removes the socket file, no stale file left behind');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('control socket: an unknown command gets an explicit ok:false, not a hang or a crash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-control-unknown-'));
  const socketPath = join(dir, 'control.sock');
  try {
    const server = await startControlServer(socketPath, (req) => ({ ok: false, error: `unknown control command: ${req.command}` }));
    const res = await sendControlCommand(socketPath, { command: 'bogus' });
    assert.equal(res.ok, false);
    await server.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('control socket: a handler that throws is caught and reported as ok:false, never an uncaught crash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-control-throw-'));
  const socketPath = join(dir, 'control.sock');
  try {
    const server = await startControlServer(socketPath, () => {
      throw new Error('handler exploded');
    });
    const res = await sendControlCommand(socketPath, { command: 'anything' });
    assert.equal(res.ok, false);
    assert.match((res as { ok: false; error: string }).error, /handler exploded/);
    await server.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('control socket: an asynchronous handler can reply after the request body is sent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-control-async-'));
  const socketPath = join(dir, 'control.sock');
  try {
    const server = await startControlServer(socketPath, async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { ok: true, delayed: true };
    });
    const res = await sendControlCommand(socketPath, { command: 'slow' });
    assert.deepEqual(res, { ok: true, delayed: true });
    await server.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('control socket: starting a server over a stale leftover socket file from a crashed prior instance still works', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-control-stale-'));
  const socketPath = join(dir, 'control.sock');
  try {
    const first = await startControlServer(socketPath, () => ({ ok: true }));
    // Simulate a crash: the process dies without ever calling close(), so
    // the socket FILE is left on disk (that's the scenario this guards
    // against) while the listening server itself is gone from this test's
    // point of view once we stop referencing it -- we deliberately never
    // call first.close() here.
    void first;
    const second = await startControlServer(socketPath, () => ({ ok: true, from: 'second' }));
    const res = await sendControlCommand(socketPath, { command: 'status' });
    assert.deepEqual(res, { ok: true, from: 'second' });
    await second.close();
    // `first`'s underlying fd was orphaned the moment `second` unlinked
    // and rebound the path, but the Server object itself is still an
    // open handle from Node's point of view -- close it too so this test
    // doesn't leak a listening handle past its own lifetime (the crash
    // scenario itself only needs the socket FILE left behind, which
    // second's own successful bind-over already proved; there's no need
    // to also leak the handle for the rest of the test run).
    await first.close().catch(() => {
      /* may already be defunct after the unlink -- best-effort */
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sendControlCommand: connecting to a socket path with nothing listening rejects rather than hanging forever', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-control-noserver-'));
  const socketPath = join(dir, 'nobody-listening.sock');
  try {
    await assert.rejects(() => sendControlCommand(socketPath, { command: 'status' }, 1000));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Review finding ("the control socket directory/socket lacks explicit
// 0700/0600 permissions despite carrying approval, rejection, and stop
// commands"): this channel can approve a supervised gate, dispute a
// verdict, or stop a group outright -- on a shared machine, relying on
// the OS temp dir's own default mode would let another local user reach
// it. Skipped on win32, which has no POSIX mode bits.
test('startControlServer: the socket directory is 0700 and the socket file itself is 0600 -- only the owning user can reach it', { skip: process.platform === 'win32' }, async () => {
  // Short names throughout -- sockaddr_un's sun_path is capped at ~104
  // bytes on macOS (the same constraint src/paths/platformPaths.ts's own
  // controlSocketPathFor doc already documents); a long temp-dir-derived
  // nested path here would fail with EINVAL before ever reaching the
  // permissions check this test actually cares about.
  const dir = mkdtempSync(join(tmpdir(), 'af-cp-'));
  const nestedDir = join(dir, 'n');
  const socketPath = join(nestedDir, 'c.sock');
  try {
    const server = await startControlServer(socketPath, () => ({ ok: true }));
    try {
      const dirMode = statSync(nestedDir).mode & 0o777;
      const fileMode = statSync(socketPath).mode & 0o777;
      assert.equal(dirMode, 0o700, `expected the socket directory to be 0700, got ${dirMode.toString(8)}`);
      assert.equal(fileMode, 0o600, `expected the socket file to be 0600, got ${fileMode.toString(8)}`);
    } finally {
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
