import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { load } from 'js-yaml';
import { type AgentflockConfig, type GroupConfig, type FlockConfig, type AgentKindConfig, type CoordinatorModeConfig, type CadenceConfig, type StructuredOutputConfig, type VerificationCommandConfig } from './types.js';
import { isBareExecutableName, isEnvironmentVariableName, validateHttpUrl } from './validators.js';
import { COORDINATOR_PROTOCOLS, inferCoordinatorProtocol, resolveProviderProfile } from '../coordinator/providerProfiles.js';

class ConfigError extends Error {
  constructor(message: string) {
    super(`agentflock config: ${message}`);
    this.name = 'ConfigError';
  }
}

const MODES: readonly CoordinatorModeConfig[] = ['shadow', 'supervised', 'auto'];
const CADENCES: readonly CadenceConfig[] = ['milestone', 'round', 'turn'];
const STRUCTURED_OUTPUTS: readonly StructuredOutputConfig[] = ['json_object', 'none'];

function isString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function requireString(v: unknown, field: string): string {
  if (!isString(v)) throw new ConfigError(`"${field}" must be a non-empty string`);
  return v;
}

function requireHttpUrl(v: unknown, field: string): string {
  const value = requireString(v, field);
  const validation = validateHttpUrl(value);
  if (!validation.ok && validation.reason === 'absolute') {
    throw new ConfigError(`"${field}" must be a valid absolute URL`);
  }
  if (!validation.ok) {
    throw new ConfigError(`"${field}" must use http or https`);
  }
  return value;
}

function requireAgentKind(v: unknown, field: string): AgentKindConfig {
  const value = requireString(v, field);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) {
    throw new ConfigError(`"${field}" must be a lowercase Herdr agent kind (letters, digits, and hyphens)`);
  }
  return value;
}

function requireOneOf<T extends string>(v: unknown, field: string, allowed: readonly T[]): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    throw new ConfigError(`"${field}" must be one of ${allowed.join('|')}, got ${JSON.stringify(v)}`);
  }
  return v as T;
}

// Structural, argv-array commands ONLY -- plan §3.1 forbids a bare shell
// string here (an earlier plan draft made exactly this mistake and was
// corrected on review; see the plan's own §3.7 comment), so this loader
// enforces the shape at parse time rather than trusting a caller to
// respect it downstream.
function parseVerificationCommands(v: unknown, field: string): VerificationCommandConfig[] {
  if (!Array.isArray(v)) throw new ConfigError(`"${field}" must be an array`);
  return v.map((entry, i) => {
    if (!entry || typeof entry !== 'object') throw new ConfigError(`"${field}[${i}]" must be an object`);
    const e = entry as Record<string, unknown>;
    const command = requireString(e.command, `${field}[${i}].command`);
    if (!Array.isArray(e.args) || !e.args.every((a) => typeof a === 'string')) {
      throw new ConfigError(`"${field}[${i}].args" must be an array of strings`);
    }
    return { command, args: e.args as string[] };
  });
}

function parseGroup(raw: unknown, groupName: string, configDir: string): GroupConfig {
  if (!raw || typeof raw !== 'object') throw new ConfigError(`group "${groupName}" must be an object`);
  const g = raw as Record<string, unknown>;

  const repoRaw = requireString(g.repo, `groups.${groupName}.repo`);
  let repo: string;
  try {
    repo = realpathSync(resolve(configDir, repoRaw));
  } catch (err) {
    throw new ConfigError(`groups.${groupName}.repo "${repoRaw}" does not exist or is not readable: ${err instanceof Error ? err.message : String(err)}`);
  }

  const allowDirty = g.allow_dirty === undefined ? false : g.allow_dirty;
  if (typeof allowDirty !== 'boolean') throw new ConfigError(`groups.${groupName}.allow_dirty must be a boolean`);

  const stageManifestRaw = requireString(g.stage_manifest, `groups.${groupName}.stage_manifest`);
  const stageManifestPath = resolve(configDir, stageManifestRaw);

  const agents = g.agents as Record<string, unknown> | undefined;
  if (!agents || typeof agents !== 'object') throw new ConfigError(`groups.${groupName}.agents must be an object`);
  const parseAgent = (role: 'builder' | 'reviewer') => {
    const a = agents[role] as Record<string, unknown> | undefined;
    if (!a || typeof a !== 'object') throw new ConfigError(`groups.${groupName}.agents.${role} must be an object`);
    const commandField = `groups.${groupName}.agents.${role}.command`;
    const command = a.command === undefined ? undefined : requireString(a.command, commandField);
    if (command && !isBareExecutableName(command)) {
      throw new ConfigError(`"${commandField}" must be a bare executable name resolved through PATH (no path separators)`);
    }
    return { kind: requireAgentKind(a.kind, `groups.${groupName}.agents.${role}.kind`), ...(command ? { command } : {}) };
  };

  const coordinatorRaw = g.coordinator as Record<string, unknown> | undefined;
  if (!coordinatorRaw || typeof coordinatorRaw !== 'object') throw new ConfigError(`groups.${groupName}.coordinator must be an object`);
  const timeoutMs = coordinatorRaw.timeout_ms === undefined ? 60_000 : coordinatorRaw.timeout_ms;
  if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
    throw new ConfigError(`groups.${groupName}.coordinator.timeout_ms must be an integer between 1 and 300000`);
  }
  const provider = requireString(coordinatorRaw.provider, `groups.${groupName}.coordinator.provider`);
  const profile = resolveProviderProfile(provider);
  const reasoningSplit = coordinatorRaw.reasoning_split ?? profile?.reasoningSplit ?? false;
  if (typeof reasoningSplit !== 'boolean') {
    throw new ConfigError(`groups.${groupName}.coordinator.reasoning_split must be a boolean`);
  }
  const coordinator = {
    provider,
    baseUrl: requireHttpUrl(coordinatorRaw.base_url, `groups.${groupName}.coordinator.base_url`),
    model: requireString(coordinatorRaw.model, `groups.${groupName}.coordinator.model`),
    ...(coordinatorRaw.api_key_env === undefined
      ? {}
      : { apiKeyEnv: requireString(coordinatorRaw.api_key_env, `groups.${groupName}.coordinator.api_key_env`) }),
    timeoutMs,
    structuredOutput: requireOneOf(
      coordinatorRaw.structured_output ?? profile?.structuredOutput ?? 'json_object',
      `groups.${groupName}.coordinator.structured_output`,
      STRUCTURED_OUTPUTS,
    ),
    protocol: requireOneOf(
      coordinatorRaw.protocol ?? inferCoordinatorProtocol(provider),
      `groups.${groupName}.coordinator.protocol`,
      COORDINATOR_PROTOCOLS,
    ),
    reasoningSplit,
    mode: requireOneOf(coordinatorRaw.mode, `groups.${groupName}.coordinator.mode`, MODES),
    rubric: requireString(coordinatorRaw.rubric, `groups.${groupName}.coordinator.rubric`),
  };
  if (coordinator.apiKeyEnv && !isEnvironmentVariableName(coordinator.apiKeyEnv)) {
    throw new ConfigError(`groups.${groupName}.coordinator.api_key_env must be a valid environment-variable name`);
  }

  const controlRaw = (g.control as Record<string, unknown> | undefined) ?? { cadence: 'milestone' };
  const control = { cadence: requireOneOf(controlRaw.cadence ?? 'milestone', `groups.${groupName}.control.cadence`, CADENCES) };

  const loopRaw = g.loop as Record<string, unknown> | undefined;
  if (!loopRaw || typeof loopRaw !== 'object') throw new ConfigError(`groups.${groupName}.loop must be an object`);
  const maxRounds = loopRaw.max_rounds;
  if (typeof maxRounds !== 'number' || !Number.isInteger(maxRounds) || maxRounds < 1) {
    throw new ConfigError(`groups.${groupName}.loop.max_rounds must be a positive integer`);
  }
  const verificationCommands = parseVerificationCommands(loopRaw.verification_commands ?? [], `groups.${groupName}.loop.verification_commands`);

  return {
    repo,
    allowDirty,
    stageManifestPath,
    agents: { builder: parseAgent('builder'), reviewer: parseAgent('reviewer') },
    coordinator,
    control,
    loop: { maxRounds, verificationCommands },
  };
}

// Fail-closed, exhaustively validated config load (plan §3.7) -- every
// field is checked against its actual domain at load time, the same
// discipline RealEvidenceCollector's reviewer-artifact validation follows
// (a review finding on THAT path: partial/loose validation on a
// security-relevant boundary is worse than an obvious parse error, since
// it lets a malformed value silently reach code that assumes it's
// already valid). `repo` and `stage_manifest` are resolved to absolute,
// canonicalized paths relative to the CONFIG FILE's own directory (never
// the process cwd, which a caller could invoke this from anywhere) --
// `repo` in particular is realpathSync'd here for the same symlink-
// collision reason groupKey.ts's own doc explains.
export function loadConfig(configPath: string): AgentflockConfig {
  const canonicalConfigPath = realpathSync(configPath);
  const raw = load(readFileSync(canonicalConfigPath, 'utf8'));
  if (!raw || typeof raw !== 'object') throw new ConfigError('root document must be an object');
  const doc = raw as Record<string, unknown>;
  const groupsRaw = doc.groups;
  if (!groupsRaw || typeof groupsRaw !== 'object' || Array.isArray(groupsRaw)) {
    throw new ConfigError('"groups" must be an object keyed by group name');
  }
  const configDir = dirname(canonicalConfigPath);
  const groups: Record<string, GroupConfig> = {};
  for (const [name, value] of Object.entries(groupsRaw as Record<string, unknown>)) {
    groups[name] = parseGroup(value, name, configDir);
  }
  const flocksRaw = doc.flocks ?? {};
  if (!flocksRaw || typeof flocksRaw !== 'object' || Array.isArray(flocksRaw)) {
    throw new ConfigError('"flocks" must be an object keyed by flock name');
  }
  const flocks: Record<string, FlockConfig> = {};
  for (const [flockName, value] of Object.entries(flocksRaw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new ConfigError(`flock "${flockName}" must be an object`);
    }
    const members = (value as Record<string, unknown>).groups;
    if (!Array.isArray(members) || members.length === 0 || !members.every(isString)) {
      throw new ConfigError(`flocks.${flockName}.groups must be a non-empty array of group names`);
    }
    if (new Set(members).size !== members.length) {
      throw new ConfigError(`flocks.${flockName}.groups must not contain duplicate group names`);
    }
    for (const member of members) {
      if (!groups[member]) {
        throw new ConfigError(`flocks.${flockName}.groups references unknown group "${member}"`);
      }
    }
    flocks[flockName] = { groups: members as string[] };
  }
  return { configPath: canonicalConfigPath, groups, flocks };
}

export { ConfigError };
