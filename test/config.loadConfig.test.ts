import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, ConfigError } from '../src/config/loadConfig.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'af-config-'));
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  return { dir, repoDir };
}

const VALID_YAML = (repoDir: string) => `
groups:
  examprep-dual-lens:
    repo: ${repoDir}
    allow_dirty: false
    stage_manifest: stages/dual-lens.yaml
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
      verification_commands:
        - command: pnpm
          args: [test]
`;

test('loadConfig: a well-formed config parses into the validated shape, with repo/stage_manifest resolved to absolute canonical paths', () => {
  const { dir, repoDir } = setup();
  try {
    const configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, VALID_YAML(repoDir));
    const config = loadConfig(configPath);
    assert.equal(config.configPath, realpathSync(configPath));
    const group = config.groups['examprep-dual-lens'];
    assert.ok(group);
    assert.equal(group!.repo, realpathSync(repoDir));
    // realpathSync(dir), not the raw mkdtempSync path -- macOS's
    // /tmp -> /private/tmp symlink means the canonicalized dir differs
    // from the raw one, same reasoning as GroupRunner's own tests.
    assert.equal(group!.stageManifestPath, join(realpathSync(dir), 'stages/dual-lens.yaml'));
    assert.equal(group!.allowDirty, false);
    assert.equal(group!.agents.builder.kind, 'claude');
    assert.equal(group!.agents.reviewer.kind, 'codex');
    assert.equal(group!.coordinator.mode, 'shadow');
    assert.equal(group!.control.cadence, 'milestone');
    assert.equal(group!.loop.maxRounds, 5);
    assert.deepEqual(group!.loop.verificationCommands, [{ command: 'pnpm', args: ['test'] }]);
    assert.deepEqual(config.flocks, {}, 'multi-group workflows are opt-in');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig: validates a flock as a non-empty, duplicate-free list of known groups', () => {
  const { dir, repoDir } = setup();
  try {
    const configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, VALID_YAML(repoDir) + '\nflocks:\n  release:\n    groups: [examprep-dual-lens]\n');
    const config = loadConfig(configPath);
    assert.deepEqual(config.flocks.release?.groups, ['examprep-dual-lens']);

    writeFileSync(configPath, VALID_YAML(repoDir) + '\nflocks:\n  release:\n    groups: [missing]\n');
    assert.throws(() => loadConfig(configPath), /unknown group "missing"/);

    writeFileSync(configPath, VALID_YAML(repoDir) + '\nflocks:\n  release:\n    groups: [examprep-dual-lens, examprep-dual-lens]\n');
    assert.throws(() => loadConfig(configPath), /must not contain duplicate/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig: rejects a missing "groups" key outright', () => {
  const { dir } = setup();
  try {
    const configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, 'not_groups: {}\n');
    assert.throws(() => loadConfig(configPath), ConfigError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig: rejects an invalid coordinator.mode value rather than silently accepting it', () => {
  const { dir, repoDir } = setup();
  try {
    const configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, VALID_YAML(repoDir).replace('mode: shadow', 'mode: yolo'));
    assert.throws(() => loadConfig(configPath), /coordinator\.mode/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig: rejects a repo path that does not exist on disk', () => {
  const { dir } = setup();
  try {
    const configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, VALID_YAML(join(dir, 'does-not-exist')));
    assert.throws(() => loadConfig(configPath), /does not exist/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig: rejects a verification command missing a structural args array (plan §3.1: argv-array only, never a shell string)', () => {
  const { dir, repoDir } = setup();
  try {
    const configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, VALID_YAML(repoDir).replace('args: [test]', 'args: "pnpm test"'));
    assert.throws(() => loadConfig(configPath), /args/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig: control.cadence defaults to "milestone" when omitted entirely', () => {
  const { dir, repoDir } = setup();
  try {
    const configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, VALID_YAML(repoDir).replace('    control:\n      cadence: milestone\n', ''));
    const config = loadConfig(configPath);
    assert.equal(config.groups['examprep-dual-lens']!.control.cadence, 'milestone');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
