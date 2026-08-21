// Plan §3.7: `.agentflock/config.yaml` in the target repo, plus a
// per-group stage manifest file. These types are the VALIDATED shape --
// see loadConfig.ts/loadStageManifest.ts, which are the only places
// anything here is constructed; nothing in this file trusts a config
// object it didn't itself validate.
export type AgentKindConfig = 'claude' | 'codex';
export type CoordinatorProvider = 'openrouter' | 'openai' | 'deepseek' | 'minimax';
export type CoordinatorModeConfig = 'shadow' | 'supervised' | 'auto';
export type CadenceConfig = 'milestone' | 'round' | 'turn';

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
  agents: { builder: { kind: AgentKindConfig }; reviewer: { kind: AgentKindConfig } };
  coordinator: {
    provider: CoordinatorProvider;
    baseUrl: string;
    model: string;
    apiKeyEnv: string;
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
