import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkDirtyTree, assertCleanOrAllowed, DirtyTreeError } from '../src/security/dirtyTreeGuard.js';

const execFileAsync = promisify(execFile);

async function initRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init', '-q'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'committed.txt'), 'clean\n');
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

test('checkDirtyTree: a freshly-committed repo reports clean', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-dirty-clean-'));
  try {
    await initRepo(dir);
    const status = await checkDirtyTree(dir);
    assert.equal(status.dirty, false);
    assert.deepEqual(status.entries, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkDirtyTree: an untracked file makes the tree dirty, and is named in entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-dirty-untracked-'));
  try {
    await initRepo(dir);
    writeFileSync(join(dir, 'scratch.txt'), 'uncommitted\n');
    const status = await checkDirtyTree(dir);
    assert.equal(status.dirty, true);
    assert.ok(status.entries.some((e) => e.includes('scratch.txt')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('assertCleanOrAllowed: refuses a dirty tree by default, throwing DirtyTreeError', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-dirty-refuse-'));
  try {
    await initRepo(dir);
    writeFileSync(join(dir, 'scratch.txt'), 'uncommitted\n');
    await assert.rejects(() => assertCleanOrAllowed(dir, false), DirtyTreeError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('assertCleanOrAllowed: allow_dirty=true bypasses the check entirely, without even running git status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-dirty-allowed-'));
  try {
    // Deliberately NOT a git repo at all -- if this ran `git status`
    // regardless of allowDirty, it would throw on the git command itself,
    // not on dirtiness. Passing with no repo present proves the check is
    // truly skipped, not just tolerant of a clean result.
    await assertCleanOrAllowed(dir, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('assertCleanOrAllowed: a genuinely clean tree passes even with allow_dirty=false', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-dirty-clean-pass-'));
  try {
    await initRepo(dir);
    await assertCleanOrAllowed(dir, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
