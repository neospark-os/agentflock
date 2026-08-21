import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tryAcquire, tryAcquireWithRetry, release } from '../src/ownership/lock.js';
import { groupKey } from '../src/ownership/groupKey.js';

test('groupKey: deterministic, and never leaks the raw group name into its output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-groupkey-'));
  try {
    const configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, 'groups: {}\n');
    const k1 = groupKey(configPath, 'default');
    const k2 = groupKey(configPath, 'default');
    assert.equal(k1, k2, 'same inputs hash identically');
    assert.match(k1, /^[0-9a-f]{64}$/, 'a plain hex sha256 digest, safe as a filename component');
    assert.ok(!k1.includes('default'), 'the raw group name never appears verbatim in the derived key');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('groupKey: same group name in two different configs never collides', () => {
  const dirA = mkdtempSync(join(tmpdir(), 'af-groupkey-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'af-groupkey-b-'));
  try {
    const configA = join(dirA, 'config.yaml');
    const configB = join(dirB, 'config.yaml');
    writeFileSync(configA, 'groups: {}\n');
    writeFileSync(configB, 'groups: {}\n');
    const a = groupKey(configA, 'default');
    const b = groupKey(configB, 'default');
    assert.notEqual(a, b, 'two different repos naming a group "default" get distinct keys');
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('groupKey: a symlinked alias to the SAME config resolves to the SAME group_key (shared ownership identity)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-groupkey-symlink-'));
  try {
    const realConfig = join(dir, 'real-config.yaml');
    writeFileSync(realConfig, 'groups: {}\n');
    const aliasConfig = join(dir, 'alias-config.yaml');
    symlinkSync(realConfig, aliasConfig);

    const viaReal = groupKey(realConfig, 'default');
    const viaAlias = groupKey(aliasConfig, 'default');
    assert.equal(
      viaReal,
      viaAlias,
      'a symlinked path to the same underlying file must hash to the same group_key -- otherwise two ' +
        '"different" ownership locks could both legitimately claim to own what is actually one group'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('groupKey: a symlinked PARENT DIRECTORY alias also resolves to the same group_key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-groupkey-symlink-dir-'));
  try {
    const realDir = join(dir, 'real-repo');
    mkdirSync(realDir);
    const realConfig = join(realDir, 'config.yaml');
    writeFileSync(realConfig, 'groups: {}\n');

    const aliasDir = join(dir, 'alias-repo');
    symlinkSync(realDir, aliasDir);
    const aliasConfig = join(aliasDir, 'config.yaml');

    const viaReal = groupKey(realConfig, 'default');
    const viaAlias = groupKey(aliasConfig, 'default');
    assert.equal(
      viaReal,
      viaAlias,
      'a symlinked parent directory (e.g. a symlinked worktree) must not fragment identity for a group ' +
        'reached through it'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ownership lock: a second exclusive acquisition on the same file fails busy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-lock-'));
  const dbPath = join(dir, 'group.owner.sqlite');
  try {
    const a = tryAcquire(dbPath);
    assert.equal(a.acquired, true, 'first acquisition succeeds');
    const b = tryAcquire(dbPath);
    assert.equal(b.acquired, false, 'second acquisition on the same file fails while the first is held');
    if (a.acquired) release(a);
    const c = tryAcquire(dbPath);
    assert.equal(c.acquired, true, 'releasing the first frees the file for a subsequent acquisition');
    if (c.acquired) release(c);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ownership lock: tryAcquireWithRetry succeeds once the holder releases mid-retry-window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-lock-retry-'));
  const dbPath = join(dir, 'group.owner.sqlite');
  try {
    const holder = tryAcquire(dbPath);
    assert.equal(holder.acquired, true);
    setTimeout(() => {
      if (holder.acquired) release(holder);
    }, 30);
    const result = await tryAcquireWithRetry(dbPath, { retries: 8, delayMs: 15 });
    assert.equal(result.acquired, true, 'retry loop picks up the lock once it becomes free');
    release(result);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
