import type { CoordinatorProtocol } from '../coordinator/providerProfiles.js';

// Plan §3.7: `.agentflock/config.yaml` in the target repo, plus a
// per-group stage manifest file. These types are the VALIDATED shape --
// see loadConfig.ts/loadStageManifest.ts, which are the only places
// anything here is constructed; nothing in this file trusts a config
// object it didn't itself validate.
export const HERDR_AGENT_KINDS = [
  'pi',
  'claude',
  'codex',
  'gemini',
  'cursor',
  'devin',
  'agy',
  'cline',
  'omp',
  'mastracode',
  'opencode',
  'copilot',
  'kimi',
  'kiro',
  'droid',
  'amp',
  'grok',
  'hermes',
  'kilo',
  'qodercli',
  'maki',
] as const;
// Herdr is the runtime authority. The exported list powers current presets and
// documentation, while config accepts future Herdr kinds and `doctor` checks
// them against the installed binary before any group starts.
export type AgentKindConfig = string;

// Provider names are identifiers, not a transport allowlist. Presets in
// `init` cover common services, while any OpenAI-compatible endpoint can use
// its own stable name (for example `ollama`, `lm-studio`, or `company-gateway`).
export type CoordinatorProvider = string;
export type CoordinatorModeConfig = 'shadow' | 'supervised' | 'auto';
export type CadenceConfig = 'milestone' | 'round' | 'turn';
export type StructuredOutputConfig = 'json_object' | 'none';

export interface VerificationCommandConfig {
  command: string;
  args: string[];
}

export interface GroupConfig {
  // Resolved to an absolute, canonical path at load time -- never the raw
  // (possibly relative) YAML string past loadConfig.ts.
  repo: string;
  allowDirty: boolean;
  // Resolved to an absolute path at load time, same reasoning as repo.
  stageManifestPath: string;
  agents: {
    builder: { kind: AgentKindConfig; command?: string };
    reviewer: { kind: AgentKindConfig; command?: string };
  };
  coordinator: {
    provider: CoordinatorProvider;
    baseUrl: string;
    model: string;
    apiKeyEnv?: string;
    timeoutMs?: number;
    structuredOutput?: StructuredOutputConfig;
    protocol: CoordinatorProtocol;
    reasoningSplit: boolean;
    mode: CoordinatorModeConfig;
    rubric: string;
  };
  control: { cadence: CadenceConfig };
  loop: { maxRounds: number; verificationCommands: VerificationCommandConfig[] };
}

export interface FlockConfig {
  // Child groups are driven concurrently. Their existing per-group
  // milestone/cadence settings remain authoritative; a flock aggregates
  // outcomes and never weakens an individual group's safety gates.
  groups: string[];
}

export interface AgentflockConfig {
  // The config file's own canonical path -- callers need this for
  // groupKey() (src/ownership/groupKey.ts), which hashes it together with
  // the group name.
  configPath: string;
  groups: Record<string, GroupConfig>;
  flocks: Record<string, FlockConfig>;
}

export interface StageSpecConfig {
  id: string;
  scope: string;
  acceptanceCommands: VerificationCommandConfig[];
  paths: string[];
}

export interface StageManifestConfig {
  stages: StageSpecConfig[];
}
