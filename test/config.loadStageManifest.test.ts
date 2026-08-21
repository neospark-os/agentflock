import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadStageManifest, StageManifestError } from '../src/config/loadStageManifest.js';

function setup() {
  return mkdtempSync(join(tmpdir(), 'af-stagemanifest-'));
}

test('loadStageManifest: a well-formed manifest parses, including the plan\'s own §3.7 example', () => {
  const dir = setup();
  try {
    const path = join(dir, 'dual-lens.yaml');
    writeFileSync(
      path,
      `
stages:
  - id: A
    scope: "Stage A: criterion_mark_events append-only ledger"
    acceptance_commands:
      - command: pnpm
        args: [test, --, criterion-mark]
    paths: ["backend/assessment/**"]
`
    );
    const manifest = loadStageManifest(path);
    assert.equal(manifest.stages.length, 1);
    assert.equal(manifest.stages[0]?.id, 'A');
    assert.deepEqual(manifest.stages[0]?.acceptanceCommands, [{ command: 'pnpm', args: ['test', '--', 'criterion-mark'] }]);
    assert.deepEqual(manifest.stages[0]?.paths, ['backend/assessment/**']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadStageManifest: rejects duplicate stage ids -- ids must be unique and stable', () => {
  const dir = setup();
  try {
    const path = join(dir, 'dup.yaml');
    writeFileSync(
      path,
      `
stages:
  - id: A
    scope: "first"
    paths: ["src/**"]
  - id: A
    scope: "second"
    paths: ["src/**"]
`
    );
    assert.throws(() => loadStageManifest(path), /duplicate stage id/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadStageManifest: rejects an empty stages list', () => {
  const dir = setup();
  try {
    const path = join(dir, 'empty.yaml');
    writeFileSync(path, 'stages: []\n');
    assert.throws(() => loadStageManifest(path), StageManifestError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
