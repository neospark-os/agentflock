import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config/loadConfig.js';
import { writeStarterConfig } from '../src/cli/init.js';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = join(__dirname, '..', 'src', 'cli', 'main.js');
const PACKAGE_VERSION = (JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { version: string }).version;

test('init: an empty repository becomes runnable without copying hidden example files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-init-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    writeFileSync(join(dir, 'package-lock.json'), '{}');
    const { stdout } = await execFileAsync('node', [CLI_ENTRY, 'init', '--yes', '--directory', dir]);
    const configPath = join(dir, '.agentflock', 'config.yaml');
    const stagesPath = join(dir, '.agentflock', 'stages.yaml');
    assert.ok(existsSync(configPath));
    assert.ok(existsSync(stagesPath));
    assert.match(stdout, /agentflock doctor/);
    const config = loadConfig(configPath);
    const group = config.groups.default!;
    assert.equal(group.coordinator.model, 'openai/gpt-5.6-luna');
    assert.deepEqual(group.loop.verificationCommands, [{ command: 'npm', args: ['test'] }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('init: existing configuration is never overwritten without --force', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-init-existing-'));
  try {
    mkdirSync(join(dir, '.agentflock'));
    writeFileSync(join(dir, '.agentflock', 'config.yaml'), 'keep-me\n');
    await assert.rejects(
      execFileAsync('node', [CLI_ENTRY, 'init', '--yes', '--directory', dir]),
      /already exist/,
    );
    assert.equal(readFileSync(join(dir, '.agentflock', 'config.yaml'), 'utf8'), 'keep-me\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('init: local OpenAI-compatible servers do not require a fake API key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-init-local-'));
  try {
    await execFileAsync('node', [CLI_ENTRY, 'init', '--yes', '--directory', dir, '--provider', 'ollama']);
    const config = loadConfig(join(dir, '.agentflock', 'config.yaml'));
    assert.equal(config.groups.default!.coordinator.baseUrl, 'http://127.0.0.1:11434/v1');
    assert.equal(config.groups.default!.coordinator.apiKeyEnv, undefined);
    assert.equal(config.groups.default!.coordinator.structuredOutput, 'none');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('init: hosted provider presets emit the transport capabilities needed at runtime', async () => {
  for (const [provider, expected] of [
    ['anthropic', { protocol: 'anthropic-messages', structuredOutput: 'none', reasoningSplit: false }],
    ['gemini', { protocol: 'openai-chat-completions', structuredOutput: 'json_object', reasoningSplit: false }],
    ['minimax', { protocol: 'openai-chat-completions', structuredOutput: 'json_object', reasoningSplit: true }],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), `af-init-${provider}-`));
    try {
      await execFileAsync('node', [CLI_ENTRY, 'init', '--yes', '--directory', dir, '--provider', provider]);
      const coordinator = loadConfig(join(dir, '.agentflock', 'config.yaml')).groups.default!.coordinator;
      assert.equal(coordinator.protocol, expected.protocol);
      assert.equal(coordinator.structuredOutput, expected.structuredOutput);
      assert.equal(coordinator.reasoningSplit, expected.reasoningSplit);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('init: rejects coordinator values that the config loader would reject', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-init-validation-'));
  const defaults = {
    directory: dir,
    builder: 'claude' as const,
    reviewer: 'codex' as const,
    provider: 'custom',
    baseUrl: 'https://example.com/v1',
    model: 'coordinator-model',
    structuredOutput: 'json_object' as const,
    group: 'default',
    force: false,
  };
  try {
    assert.throws(() => writeStarterConfig({ ...defaults, baseUrl: 'file:///tmp/provider' }), /http or https/);
    assert.throws(() => writeStarterConfig({ ...defaults, apiKeyEnv: 'NOT-A-VALID-ENV' }), /environment-variable name/);
    assert.equal(existsSync(join(dir, '.agentflock')), false, 'invalid options must fail before writing files');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI exposes version, command help, completion, machine-readable doctor, and config validation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-cli-help-'));
  try {
    await execFileAsync('node', [CLI_ENTRY, 'init', '--yes', '--directory', dir, '--provider', 'ollama']);
    const version = await execFileAsync('node', [CLI_ENTRY, '--version']);
    assert.equal(version.stdout.trim(), PACKAGE_VERSION);
    const help = await execFileAsync('node', [CLI_ENTRY, 'run', '--help']);
    assert.match(help.stdout, /agentflock run <group>/);
    const validation = await execFileAsync('node', [CLI_ENTRY, 'config', 'validate'], { cwd: dir });
    assert.match(validation.stdout, /valid:/);
    const completion = await execFileAsync('node', [CLI_ENTRY, 'completion', 'zsh']);
    assert.match(completion.stdout, /#compdef agentflock/);

    await execFileAsync('git', ['init', '-q'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    await execFileAsync('git', ['add', '.'], { cwd: dir });
    await execFileAsync('git', ['commit', '-q', '-m', 'initial'], { cwd: dir });
    const doctor = await execFileAsync('node', [CLI_ENTRY, 'doctor', '--json', 'true'], { cwd: dir });
    const report = JSON.parse(doctor.stdout) as { ok: boolean; checks: unknown[] };
    assert.equal(report.ok, true);
    assert.ok(report.checks.length > 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
