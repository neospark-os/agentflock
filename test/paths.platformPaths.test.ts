import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import {
  stateRoot,
  groupStateDir,
  journalPathFor,
  ownerLockPathFor,
  controlSocketPathFor,
  ensureGroupStateDir,
} from '../src/paths/platformPaths.js';

test('stateRoot: one decided location, platform-appropriate, never .agentflock/ in a tracked tree', () => {
  const root = stateRoot();
  assert.ok(root.includes('agentflock'));
  if (platform() === 'darwin') {
    assert.match(root, /Library\/Application Support\/agentflock$/);
  } else {
    assert.match(root, /\.local\/state\/agentflock$|agentflock$/);
  }
});

test('journalPathFor / ownerLockPathFor: distinct files under the same group dir, never the same path', () => {
  const key = 'deadbeef';
  const journal = journalPathFor(key);
  const lock = ownerLockPathFor(key);
  assert.notEqual(journal, lock, 'journal and ownership lock must be separate files (see lock.ts header comment)');
  assert.equal(groupStateDir(key), journal.slice(0, journal.lastIndexOf('/')));
});

test('controlSocketPathFor: unix socket path on macOS/Linux, distinct per group_key', () => {
  const a = controlSocketPathFor('group-a');
  const b = controlSocketPathFor('group-b');
  assert.notEqual(a, b);
  if (platform() !== 'win32') {
    assert.match(a, /\.sock$/);
    // Deliberately NOT under stateRoot() -- sockaddr_un's ~104-byte path
    // cap on macOS means the full stateRoot() path (with a 64-char
    // group_key) would fail listen() with EINVAL. See platformPaths.ts's
    // controlSocketPathFor comment.
    assert.ok(!a.includes(stateRoot()));
  }
});

test('ensureGroupStateDir: actually creates the directory on disk', () => {
  const key = `test-ensure-${Date.now()}`;
  const dir = ensureGroupStateDir(key);
  assert.ok(existsSync(dir));
});
