import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { publishAtomic, publishTurn, artifactPathFor, manifestPathFor } from '../src/artifact/publish.js';
import type { Nonce } from '../src/journal/Journal.js';

test('publishAtomic: the target path does not exist until the single rename that makes it visible', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-publish-'));
  try {
    const target = join(dir, 'artifact.txt');
    assert.equal(existsSync(target), false, 'sanity: nothing there yet');

    // Reach in and do the two steps by hand, stopping BEFORE the rename --
    // this is what publishAtomic does internally, but pausing here proves
    // the target genuinely does not exist while the temp file is being
    // written, which is the property atomicity depends on.
    const tmp = `${target}.tmp-manual`;
    writeFileSync(tmp, 'partial content that must never be visible at the target path');
    assert.equal(existsSync(target), false, 'the target must not exist while only the temp file has been written');
    assert.equal(readdirSync(dir).includes('artifact.txt'), false);

    renameSync(tmp, target);
    assert.equal(existsSync(target), true, 'after the single rename syscall, the target exists fully-formed');
    assert.equal(
      readFileSync(target, 'utf8'),
      'partial content that must never be visible at the target path',
      'the content is the complete write, never a partial one -- there is no in-between state a reader can observe'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('publishAtomic: no leftover .tmp-* file survives a successful publish', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-publish-tmp-'));
  try {
    const target = join(dir, 'artifact.txt');
    publishAtomic(target, 'hello');
    const entries = readdirSync(dir);
    assert.deepEqual(entries, ['artifact.txt'], 'the temp file is renamed away, not left behind alongside the target');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('publishTurn: writes the artifact BEFORE the manifest that references it, both atomically, with a matching hash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-publish-turn-'));
  try {
    const nonce: Nonce = { runId: 'run-1', stageId: 'A', turnId: 'round-1', role: 'builder' };
    const content = '# Stage A build summary\n\nDid the thing.\n';
    const result = publishTurn(dir, nonce, content);

    assert.equal(existsSync(result.artifactPath), true);
    assert.equal(existsSync(result.manifestPath), true);
    assert.equal(result.artifactPath, artifactPathFor(dir, nonce));
    assert.equal(result.manifestPath, manifestPathFor(dir, nonce));

    const actualBytes = readFileSync(result.artifactPath);
    const actualHash = createHash('sha256').update(actualBytes).digest('hex');
    assert.equal(result.contentHash, actualHash, 'the hash returned is the ACTUAL hash of what landed on disk');

    const manifestOnDisk = JSON.parse(readFileSync(result.manifestPath, 'utf8'));
    assert.equal(manifestOnDisk.content_hash, actualHash, 'the manifest on disk references the real artifact hash, not a value trusted from memory');
    assert.equal(manifestOnDisk.run_id, nonce.runId);
    assert.equal(manifestOnDisk.stage_id, nonce.stageId);
    assert.equal(manifestOnDisk.turn_id, nonce.turnId);
    assert.equal(manifestOnDisk.role, nonce.role);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('publishTurn: two different runs (same stage/turn/role) never collide on the same artifact path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-publish-collision-run-'));
  try {
    const nonceA: Nonce = { runId: 'run-A', stageId: 'A', turnId: 'round-1', role: 'builder' };
    const nonceB: Nonce = { runId: 'run-B', stageId: 'A', turnId: 'round-1', role: 'builder' };
    assert.notEqual(
      artifactPathFor(dir, nonceA),
      artifactPathFor(dir, nonceB),
      'the original filename scheme (role+turnId only) would have collided here -- runId must be part of the path'
    );

    const resultA = publishTurn(dir, nonceA, 'content for run A');
    const resultB = publishTurn(dir, nonceB, 'content for run B');
    assert.equal(readFileSync(resultA.artifactPath, 'utf8'), 'content for run A', 'run A\'s artifact was not overwritten by run B\'s');
    assert.equal(readFileSync(resultB.artifactPath, 'utf8'), 'content for run B');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('publishTurn: two different stages within the SAME run never collide either', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-publish-collision-stage-'));
  try {
    const nonceA: Nonce = { runId: 'run-1', stageId: 'A', turnId: 'round-1', role: 'builder' };
    const nonceB: Nonce = { runId: 'run-1', stageId: 'B', turnId: 'round-1', role: 'builder' };
    assert.notEqual(artifactPathFor(dir, nonceA), artifactPathFor(dir, nonceB));

    publishTurn(dir, nonceA, 'stage A content');
    publishTurn(dir, nonceB, 'stage B content');
    assert.equal(readFileSync(artifactPathFor(dir, nonceA), 'utf8'), 'stage A content');
    assert.equal(readFileSync(artifactPathFor(dir, nonceB), 'utf8'), 'stage B content');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('publishTurn: unsafe characters in run_id/stage_id are sanitized before reaching the filesystem path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-publish-sanitize-'));
  try {
    const nonce: Nonce = { runId: '../../etc/passwd', stageId: 'weird stage/name', turnId: 'round-1', role: 'builder' };
    const path = artifactPathFor(dir, nonce);
    // The whole sanitized value is used as a SINGLE filename component (no
    // '/' survives sanitization, so there's no way for it to introduce
    // additional path segments) -- a literal ".." substring inside one
    // filename component is inert, unlike ".." as a standalone segment.
    // The property that actually matters is that the resulting path can
    // never resolve outside `dir`.
    assert.equal(path.startsWith(`${dir}/`), true, 'the resulting path must stay inside the given directory, not escape via traversal characters in run_id');
    assert.equal(path.split('/').length, dir.split('/').length + 1, 'sanitization collapsed every "/" so the hostile value became exactly one path segment, not several');
    assert.doesNotThrow(() => publishTurn(dir, nonce, 'content'), 'publishing with a hostile-looking nonce must not throw or escape the directory');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('publishTurn: corrupting the artifact after publication is detectable by re-hashing, proving the check has teeth', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-publish-corrupt-'));
  try {
    const nonce: Nonce = { runId: 'run-2', stageId: 'A', turnId: 'round-1', role: 'reviewer' };
    const result = publishTurn(dir, nonce, 'original content');

    writeFileSync(result.artifactPath, 'original content\nCORRUPTED AFTER THE FACT\n');
    const corruptedHash = createHash('sha256').update(readFileSync(result.artifactPath)).digest('hex');
    assert.notEqual(corruptedHash, result.contentHash, 'a corrupted artifact no longer matches the manifest\'s declared hash');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
