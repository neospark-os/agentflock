import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { dump } from 'js-yaml';
import { HERDR_AGENT_KINDS, type AgentKindConfig } from '../config/types.js';
import { isEnvironmentVariableName, validateHttpUrl } from '../config/validators.js';
import { COORDINATOR_PROTOCOLS, PROVIDER_PROFILES, inferCoordinatorProtocol, normalizeProviderId, resolveProviderProfile, type CoordinatorProtocol } from '../coordinator/providerProfiles.js';

interface ProviderPreset {
  baseUrl: string;
  model: string;
  apiKeyEnv?: string;
  structuredOutput: 'json_object' | 'none';
  protocol: CoordinatorProtocol;
  reasoningSplit: boolean;
}

export const PROVIDER_PRESETS: Record<string, ProviderPreset> = Object.fromEntries(
  Object.entries(PROVIDER_PROFILES).map(([id, profile]) => [id, {
    baseUrl: profile.baseUrl,
    model: profile.model,
    ...(profile.apiKeyEnv ? { apiKeyEnv: profile.apiKeyEnv } : {}),
    structuredOutput: profile.structuredOutput,
    protocol: profile.protocol,
    reasoningSplit: profile.reasoningSplit ?? false,
  }]),
);

export interface InitOptions {
  directory: string;
  builder: AgentKindConfig;
  reviewer: AgentKindConfig;
  provider: string;
  baseUrl: string;
  model: string;
  apiKeyEnv?: string;
  structuredOutput: 'json_object' | 'none';
  protocol?: CoordinatorProtocol;
  reasoningSplit?: boolean;
  group: string;
  force: boolean;
}

function assertAgentKind(value: string, field: string): asserts value is AgentKindConfig {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) {
    throw new Error(`${field} must be a lowercase Herdr agent kind; common values: ${HERDR_AGENT_KINDS.join(', ')}`);
  }
}

function assertNonEmpty(value: string, field: string): void {
  if (value.trim().length === 0) throw new Error(`${field} must be a non-empty string`);
}

function detectVerificationCommands(directory: string): Array<{ command: string; args: string[] }> {
  if (!existsSync(join(directory, 'package.json'))) return [];
  try {
    const pkg = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
    if (!pkg.scripts?.test) return [];
  } catch {
    return [];
  }
  if (existsSync(join(directory, 'pnpm-lock.yaml'))) return [{ command: 'pnpm', args: ['test'] }];
  if (existsSync(join(directory, 'yarn.lock'))) return [{ command: 'yarn', args: ['test'] }];
  if (existsSync(join(directory, 'bun.lock')) || existsSync(join(directory, 'bun.lockb'))) return [{ command: 'bun', args: ['test'] }];
  return [{ command: 'npm', args: ['test'] }];
}

export function writeStarterConfig(options: InitOptions): { configPath: string; stagesPath: string } {
  const directory = resolve(options.directory);
  if (!existsSync(directory)) throw new Error(`project directory does not exist: ${directory}`);
  assertAgentKind(options.builder, '--builder');
  assertAgentKind(options.reviewer, '--reviewer');
  assertNonEmpty(options.provider, '--provider');
  assertNonEmpty(options.model, '--model');
  const urlValidation = validateHttpUrl(options.baseUrl);
  if (!urlValidation.ok) {
    throw new Error(urlValidation.reason === 'protocol'
      ? '--base-url must use http or https'
      : '--base-url must be a valid absolute URL');
  }
  if (options.apiKeyEnv && !isEnvironmentVariableName(options.apiKeyEnv)) {
    throw new Error('--api-key-env must be a valid environment-variable name');
  }
  if (options.structuredOutput !== 'json_object' && options.structuredOutput !== 'none') {
    throw new Error('--structured-output must be json_object or none');
  }
  const profile = resolveProviderProfile(options.provider);
  const protocol = options.protocol ?? inferCoordinatorProtocol(options.provider);
  const reasoningSplit = options.reasoningSplit ?? profile?.reasoningSplit ?? false;
  if (!COORDINATOR_PROTOCOLS.includes(protocol)) {
    throw new Error(`--protocol must be one of ${COORDINATOR_PROTOCOLS.join('|')}`);
  }
  const configDir = join(directory, '.agentflock');
  const configPath = join(configDir, 'config.yaml');
  const stagesPath = join(configDir, 'stages.yaml');
  if (!options.force && (existsSync(configPath) || existsSync(stagesPath))) {
    throw new Error(`AgentFlock files already exist in ${configDir}; use --force true to replace them`);
  }

  const preset = PROVIDER_PRESETS[options.provider];
  const coordinator: Record<string, unknown> = {
    provider: options.provider,
    base_url: options.baseUrl,
    model: options.model,
    ...(options.apiKeyEnv ? { api_key_env: options.apiKeyEnv } : {}),
    timeout_ms: 60_000,
    structured_output: options.structuredOutput,
    protocol,
    ...(reasoningSplit ? { reasoning_split: true } : {}),
    mode: 'supervised',
    rubric: 'default',
  };
  const doc = {
    groups: {
      [options.group]: {
        repo: '..',
        allow_dirty: false,
        stage_manifest: 'stages.yaml',
        agents: {
          builder: { kind: options.builder },
          reviewer: { kind: options.reviewer },
        },
        coordinator,
        control: { cadence: 'milestone' },
        loop: { max_rounds: 5, verification_commands: detectVerificationCommands(directory) },
      },
    },
    flocks: { all: { groups: [options.group] } },
  };
  const stages = {
    stages: [
      {
        id: 'first-milestone',
        scope: 'Implement one bounded, reviewable milestone from the agreed plan.',
        paths: ['**'],
        acceptance_commands: detectVerificationCommands(directory),
      },
    ],
  };
  mkdirSync(configDir, { recursive: true });
  writeFileSync(configPath, `# Generated by agentflock init. Keep API keys in environment variables, never here.\n${dump(doc, { noRefs: true, lineWidth: 120 })}`, { mode: 0o600 });
  writeFileSync(stagesPath, dump(stages, { noRefs: true, lineWidth: 120 }), { mode: 0o600 });
  return { configPath, stagesPath };
}

function flagValue(flags: Record<string, string>, name: string, fallback: string): string {
  return flags[name]?.trim() || fallback;
}

export async function runInit(flags: Record<string, string>): Promise<{ configPath: string; stagesPath: string; apiKeyEnv?: string }> {
  const directory = resolve(flagValue(flags, 'directory', '.'));
  const nonInteractive = flags.yes === 'true';
  let builder = flagValue(flags, 'builder', 'claude');
  let reviewer = flagValue(flags, 'reviewer', 'codex');
  let provider = normalizeProviderId(flagValue(flags, 'provider', 'openrouter'));
  let preset = PROVIDER_PRESETS[provider];
  let model = flagValue(flags, 'model', preset?.model ?? 'coordinator-model');
  let baseUrl = flagValue(flags, 'base-url', preset?.baseUrl ?? 'http://127.0.0.1:11434/v1');
  let apiKeyEnv = flags['api-key-env'] ?? preset?.apiKeyEnv;
  let structuredOutput = flagValue(flags, 'structured-output', preset?.structuredOutput ?? 'json_object');
  let protocol = flagValue(flags, 'protocol', preset?.protocol ?? 'openai-chat-completions') as CoordinatorProtocol;
  let reasoningSplit = flags['reasoning-split'] === undefined
    ? (preset?.reasoningSplit ?? false)
    : flags['reasoning-split'] === 'true';
  if (flags['reasoning-split'] !== undefined && !['true', 'false'].includes(flags['reasoning-split']!)) {
    throw new Error('--reasoning-split must be true or false');
  }
  let group = flagValue(flags, 'group', 'default');

  if (!nonInteractive && input.isTTY && output.isTTY) {
    const rl = createInterface({ input, output });
    try {
      builder = (await rl.question(`Builder CLI [${builder}]: `)).trim() || builder;
      reviewer = (await rl.question(`Reviewer CLI [${reviewer}]: `)).trim() || reviewer;
      provider = normalizeProviderId((await rl.question(`Coordinator provider [${provider}]: `)).trim() || provider);
      preset = PROVIDER_PRESETS[provider];
      baseUrl = (await rl.question(`Coordinator API base URL [${preset?.baseUrl ?? baseUrl}]: `)).trim() || preset?.baseUrl || baseUrl;
      model = (await rl.question(`Coordinator model [${preset?.model ?? model}]: `)).trim() || preset?.model || model;
      apiKeyEnv = (await rl.question(`API-key environment variable [${preset?.apiKeyEnv ?? 'none'}]: `)).trim() || preset?.apiKeyEnv;
      structuredOutput = (await rl.question(`Structured output (json_object|none) [${preset?.structuredOutput ?? structuredOutput}]: `)).trim() || preset?.structuredOutput || structuredOutput;
      protocol = ((await rl.question(`Coordinator protocol (${COORDINATOR_PROTOCOLS.join('|')}) [${preset?.protocol ?? protocol}]: `)).trim() || preset?.protocol || protocol) as CoordinatorProtocol;
      const reasoningAnswer = (await rl.question(`Split reasoning from final JSON (true|false) [${preset?.reasoningSplit ?? reasoningSplit}]: `)).trim();
      if (reasoningAnswer !== '' && !['true', 'false'].includes(reasoningAnswer)) {
        throw new Error('--reasoning-split must be true or false');
      }
      reasoningSplit = reasoningAnswer === '' ? (preset?.reasoningSplit ?? reasoningSplit) : reasoningAnswer === 'true';
      group = (await rl.question(`Group name [${group}]: `)).trim() || group;
    } finally {
      rl.close();
    }
  }

  if (apiKeyEnv === 'none' || apiKeyEnv === '') apiKeyEnv = undefined;
  assertAgentKind(builder, '--builder');
  assertAgentKind(reviewer, '--reviewer');
  if (structuredOutput !== 'json_object' && structuredOutput !== 'none') {
    throw new Error('--structured-output must be json_object or none');
  }
  if (!COORDINATOR_PROTOCOLS.includes(protocol)) {
    throw new Error(`--protocol must be one of ${COORDINATOR_PROTOCOLS.join('|')}`);
  }
  const result = writeStarterConfig({
    directory,
    builder,
    reviewer,
    provider,
    baseUrl,
    model,
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    structuredOutput,
    protocol,
    reasoningSplit,
    group,
    force: flags.force === 'true',
  });
  return { ...result, ...(apiKeyEnv ? { apiKeyEnv } : {}) };
}
