import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Agentflockd } from '../src/daemon/agentflockd.js';
import { sendControlCommand } from '../src/control/socket.js';
import { groupStateDir, controlSocketPathFor, ensureGroupStateDir } from '../src/paths/platformPaths.js';
import { tryAcquire } from '../src/ownership/lock.js';
import { ownerLockPathFor } from '../src/paths/platformPaths.js';
import { DirtyTreeError } from '../src/security/dirtyTreeGuard.js';

const execFileAsync = promisify(execFile);

function freshGroupKey(label: string): string {
  return `test-daemon-${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

test('Agentflockd: start() acquires the group ownership lock, stop() releases it -- a fresh daemon can re-acquire afterward', async () => {
  const groupKey = freshGroupKey('lifecycle');
  const daemon = new Agentflockd({ groupKey });
  try {
    await daemon.start();
    assert.equal(daemon.getStatus(), 'running');

    // While the daemon holds the lock, a direct acquisition attempt on
    // the SAME lock file must fail -- proving the daemon genuinely holds
    // it open for its lifetime, not just momentarily during start().
    const contending = tryAcquire(ownerLockPathFor(groupKey));
    assert.equal(contending.acquired, false, 'a second holder cannot acquire the lock while the daemon is running');

    await daemon.stop();
    assert.equal(daemon.getStatus(), 'stopped');

    // Now that the daemon released it, a fresh acquisition succeeds.
    const afterStop = tryAcquire(ownerLockPathFor(groupKey));
    assert.equal(afterStop.acquired, true, 'the lock is genuinely released once stop() completes');
    if (afterStop.acquired) {
      afterStop.db.exec('ROLLBACK;');
      afterStop.db.close();
    }
  } finally {
    rmSync(groupStateDir(groupKey), { recursive: true, force: true });
  }
});

test('Agentflockd: a second daemon for the SAME group fails to start while the first still holds ownership', async () => {
  const groupKey = freshGroupKey('conflict');
  const first = new Agentflockd({ groupKey });
  const second = new Agentflockd({ groupKey });
  try {
    await first.start();
    await assert.rejects(() => second.start());
    assert.equal(second.getStatus(), 'stopped', 'a failed start leaves the daemon in a clean, restartable state');
  } finally {
    await first.stop();
    rmSync(groupStateDir(groupKey), { recursive: true, force: true });
  }
});

test('Agentflockd: the control socket answers "status" while running, reflecting the actual lifecycle state', async () => {
  const groupKey = freshGroupKey('status');
  const daemon = new Agentflockd({ groupKey, onStatus: () => ({ custom: 'field' }) });
  try {
    await daemon.start();
    const res = await sendControlCommand(controlSocketPathFor(groupKey), { command: 'status' });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.status, 'running');
      assert.equal(res.custom, 'field');
      assert.equal(typeof res.uptimeMs, 'number');
    }
  } finally {
    await daemon.stop();
    rmSync(groupStateDir(groupKey), { recursive: true, force: true });
  }
});

test('Agentflockd: the control socket "stop" command triggers a real, ordered shutdown -- lock released, socket closed', async () => {
  const groupKey = freshGroupKey('remote-stop');
  const daemon = new Agentflockd({ groupKey });
  try {
    await daemon.start();
    const res = await sendControlCommand(controlSocketPathFor(groupKey), { command: 'stop' });
    assert.equal(res.ok, true);

    // stop() runs asynchronously after the response is sent (see
    // agentflockd.ts's handleControl comment) -- poll briefly rather than
    // asserting immediately.
    const deadline = Date.now() + 3000;
    while (daemon.getStatus() !== 'stopped' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(daemon.getStatus(), 'stopped', 'the remote stop command actually drove the daemon to stopped');

    const afterStop = tryAcquire(ownerLockPathFor(groupKey));
    assert.equal(afterStop.acquired, true, 'the ownership lock was genuinely released by the remote stop, not just the socket closed');
    if (afterStop.acquired) {
      afterStop.db.exec('ROLLBACK;');
      afterStop.db.close();
    }
  } finally {
    await daemon.stop();
    rmSync(groupStateDir(groupKey), { recursive: true, force: true });
  }
});

test('Agentflockd: refuses to start against a dirty repoRoot, and never acquires the ownership lock in that case', async () => {
  const groupKey = freshGroupKey('dirty-refuse');
  const dir = mkdtempSync(join(tmpdir(), 'af-daemon-dirty-'));
  const daemon = new Agentflockd({ groupKey, repoRoot: dir, allowDirty: false });
  try {
    await execFileAsync('git', ['init', '-q'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    writeFileSync(join(dir, 'uncommitted.txt'), 'dirty\n');

    await assert.rejects(() => daemon.start(), DirtyTreeError);
    assert.equal(daemon.getStatus(), 'stopped', 'a refused start leaves the daemon clean and restartable');

    // The dirty-tree guard runs BEFORE lock acquisition -- prove the lock
    // was never even attempted, so a daemon that legitimately owns this
    // group elsewhere is never contended against by a start() call that
    // was always going to fail anyway. (ensureGroupStateDir here is just
    // this assertion's own prerequisite for opening a DatabaseSync at
    // all -- the refused start() call above never got far enough to
    // create it itself, which is the whole point.)
    ensureGroupStateDir(groupKey);
    const contending = tryAcquire(ownerLockPathFor(groupKey));
    assert.equal(contending.acquired, true, 'nothing acquired the lock during the refused start -- it is still free');
    if (contending.acquired) {
      contending.db.exec('ROLLBACK;');
      contending.db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(groupStateDir(groupKey), { recursive: true, force: true });
  }
});

test('Agentflockd: allowDirty=true starts normally even against a dirty repoRoot', async () => {
  const groupKey = freshGroupKey('dirty-allowed');
  const dir = mkdtempSync(join(tmpdir(), 'af-daemon-dirty-allowed-'));
  const daemon = new Agentflockd({ groupKey, repoRoot: dir, allowDirty: true });
  try {
    await execFileAsync('git', ['init', '-q'], { cwd: dir });
    writeFileSync(join(dir, 'uncommitted.txt'), 'dirty\n');

    await daemon.start();
    assert.equal(daemon.getStatus(), 'running');
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(groupStateDir(groupKey), { recursive: true, force: true });
  }
});

// PR4: the web UI's write path reaches a running group ONLY through named
// control commands a caller (GroupRunner) registers -- this proves the
// generic dispatch mechanism itself, independent of what GroupRunner
// specifically wires (covered in group.GroupRunner.test.ts).
test('Agentflockd: a registered named command is dispatched with its request, and an unknown command still reports the same clear error', async () => {
  const groupKey = freshGroupKey('commands');
  const daemon = new Agentflockd({
    groupKey,
    commands: {
      echo: (req) => ({ ok: true, youSaid: req.text }),
      always_throws: () => {
        throw new Error('deliberate failure');
      },
    },
  });
  try {
    await daemon.start();
    const echoed = await sendControlCommand(controlSocketPathFor(groupKey), { command: 'echo', text: 'hello' });
    assert.deepEqual(echoed, { ok: true, youSaid: 'hello' });

    const thrown = await sendControlCommand(controlSocketPathFor(groupKey), { command: 'always_throws' });
    assert.equal(thrown.ok, false);
    assert.match((thrown as { error: string }).error, /deliberate failure/, 'a handler that throws is turned into a normal error response, not a dropped connection');

    const unknown = await sendControlCommand(controlSocketPathFor(groupKey), { command: 'not_a_real_command' });
    assert.equal(unknown.ok, false);
    assert.match((unknown as { error: string }).error, /unknown control command/);
  } finally {
    await daemon.stop();
    rmSync(groupStateDir(groupKey), { recursive: true, force: true });
  }
});
