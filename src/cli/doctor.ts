import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgentflockConfig, GroupConfig } from '../config/types.js';
import { isBareExecutableName } from '../config/validators.js';
import { assertCleanOrAllowed, DirtyTreeError } from '../security/dirtyTreeGuard.js';
import { createHttpCoordinator } from '../coordinator/createHttpCoordinator.js';
import { resolveProviderProfile } from '../coordinator/providerProfiles.js';

const execFileAsync = promisify(execFile);

export interface DoctorCheck {
  label: string;
  ok: boolean;
  detail: string;
  // A hard failure blocks `up`/`run` outright; a soft one is printed as a
  // warning but does not stop anything -- e.g. a missing coordinator API
  // key blocks real coordinator calls but the group can still be viewed
  // read-only in the web UI.
  severity: 'hard' | 'soft';
}

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 13;
// Diagnostic probes must never leave `agentflock doctor` hanging indefinitely
// when an installed CLI is wedged or waiting for unexpected user input.
const PROCESS_PROBE_OPTIONS = { timeout: 10_000 } as const;

function checkNodeVersion(): DoctorCheck {
  const match = /^v(\d+)\.(\d+)\./.exec(process.version);
  const major = match ? parseInt(match[1]!, 10) : 0;
  const minor = match ? parseInt(match[2]!, 10) : 0;
  const ok = major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
  return {
    label: 'Node.js version',
    ok,
    detail: ok
      ? `${process.version} (>= 22.13 required for node:sqlite without --experimental-sqlite)`
      : `${process.version} is below the required floor -- install Node >= 22.13`,
    severity: 'hard',
  };
}

async function checkHerdrOnPath(): Promise<DoctorCheck> {
  try {
    await execFileAsync('herdr', ['--version'], PROCESS_PROBE_OPTIONS);
    return { label: 'herdr on PATH', ok: true, detail: 'found', severity: 'hard' };
  } catch {
    return {
      label: 'herdr on PATH',
      ok: false,
      detail: 'not found -- install with `brew install herdr`; see https://herdr.dev/docs/install/ for other verified options',
      severity: 'hard',
    };
  }
}

async function checkAgentCliOnPath(kind: string, command: string): Promise<DoctorCheck> {
  // loadConfig enforces this for normal CLI use; repeat the check because
  // runDoctor is exported and may receive a programmatically-built config.
  if (!isBareExecutableName(command)) {
    return {
      label: `agent CLI "${kind}"`,
      ok: false,
      detail: `unsafe executable override "${command}" -- use a bare executable name resolved through PATH`,
      severity: 'hard',
    };
  }
  try {
    await execFileAsync(command, ['--version'], PROCESS_PROBE_OPTIONS);
    return {
      label: `agent CLI "${kind}"`,
      ok: true,
      detail: `executable "${command}" found; launch authentication is verified by Herdr when the agent starts`,
      severity: 'soft',
    };
  } catch {
    return {
      label: `agent CLI "${kind}"`,
      ok: false,
      detail: `executable "${command}" not found on PATH -- install/login to the CLI, or set agents.<role>.command to its executable name`,
      severity: 'soft',
    };
  }
}

async function herdrIntegrationStatuses(): Promise<Map<string, string>> {
  try {
    const { stdout } = await execFileAsync('herdr', ['integration', 'status'], PROCESS_PROBE_OPTIONS);
    const result = new Map<string, string>();
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^([a-z0-9-]+):\s+([^\s(]+)/.exec(line);
      if (match) result.set(match[1]!, match[2]!);
    }
    return result;
  } catch {
    return new Map();
  }
}

async function herdrSupportedAgentKinds(): Promise<Set<string> | null> {
  try {
    const { stdout, stderr } = await execFileAsync('herdr', ['agent', 'start', '--help'], PROCESS_PROBE_OPTIONS);
    const match = /\[possible values:\s*([^\]]+)\]/s.exec(`${stdout}\n${stderr}`);
    if (!match) return null;
    return new Set(match[1]!.split(',').map((value) => value.trim()).filter(Boolean));
  } catch {
    return null;
  }
}

function checkHerdrSupportsKind(kind: string, supported: Set<string> | null): DoctorCheck {
  const ok = supported?.has(kind) ?? false;
  return {
    label: `Herdr agent kind "${kind}"`,
    ok,
    detail: ok
      ? 'supported by the installed Herdr binary'
      : supported
        ? `unsupported by this Herdr version -- choose one of: ${[...supported].join(', ')}`
        : 'could not read supported kinds from `herdr agent start --help`',
    severity: 'hard',
  };
}

function checkHerdrIntegration(kind: string, statuses: Map<string, string>): DoctorCheck | null {
  const status = statuses.get(kind === 'agy' ? 'antigravity-cli' : kind);
  if (!status) return null; // This Herdr build does not expose an installable state hook for the kind.
  const ok = status === 'current';
  return {
    label: `Herdr integration "${kind}"`,
    ok,
    detail: ok ? 'current' : `${status} -- run \`herdr integration install ${kind === 'agy' ? 'antigravity-cli' : kind}\``,
    severity: 'soft',
  };
}

function checkApiKeyEnv(envVar: string): DoctorCheck {
  const ok = !!process.env[envVar] && process.env[envVar]!.length > 0;
  return {
    label: `coordinator API key ($${envVar})`,
    ok,
    detail: ok ? 'set' : `$${envVar} is not set -- the coordinator cannot be called until it is (export it before running)`,
    severity: 'soft',
  };
}

function checkCoordinatorCompatibility(groupName: string, group: GroupConfig): DoctorCheck {
  const profile = resolveProviderProfile(group.coordinator.provider);
  const source = profile ? `${profile.displayName} capability profile` : 'custom provider contract';
  return {
    label: `group "${groupName}": coordinator protocol`,
    ok: true,
    detail: `${group.coordinator.protocol}; ${source}; structured_output=${group.coordinator.structuredOutput ?? 'json_object'}; reasoning_split=${group.coordinator.reasoningSplit}`,
    severity: 'soft',
  };
}

async function checkCoordinatorConnection(groupName: string, group: GroupConfig): Promise<DoctorCheck> {
  const apiKey = group.coordinator.apiKeyEnv ? process.env[group.coordinator.apiKeyEnv] : undefined;
  if (group.coordinator.apiKeyEnv && !apiKey) {
    return {
      label: `group "${groupName}": coordinator connection`,
      ok: false,
      detail: `$${group.coordinator.apiKeyEnv} is missing`,
      severity: 'hard',
    };
  }
  try {
    const coordinator = createHttpCoordinator(group.coordinator, apiKey);
    await coordinator.round(
      'Connectivity check. Return only this JSON object: {"context":"round","decision":"continue","reasons":["connection ok"],"rubric_scores":{"connectivity":1}}',
    );
    return { label: `group "${groupName}": coordinator connection`, ok: true, detail: 'valid schema response received', severity: 'hard' };
  } catch (err) {
    return {
      label: `group "${groupName}": coordinator connection`,
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
      severity: 'hard',
    };
  }
}

async function checkGroupDirtyTree(groupName: string, repo: string, allowDirty: boolean): Promise<DoctorCheck> {
  try {
    await assertCleanOrAllowed(repo, allowDirty);
    return { label: `group "${groupName}": working tree`, ok: true, detail: allowDirty ? 'allow_dirty is set' : 'clean', severity: 'hard' };
  } catch (err) {
    if (err instanceof DirtyTreeError) {
      return {
        label: `group "${groupName}": working tree`,
        ok: false,
        detail: `dirty (${err.message}) -- commit/stash first, or set allow_dirty: true in config.yaml if this is intentional`,
        severity: 'hard',
      };
    }
    return { label: `group "${groupName}": working tree`, ok: false, detail: err instanceof Error ? err.message : String(err), severity: 'hard' };
  }
}

// Plan §3.8: doctor verifies the runtime, integrations, CLI executables,
// repository state, and coordinator prerequisites with actionable fixes.
// Every check states, in its own `detail`, what to actually DO about a
// failure -- doctor never silently fixes anything itself (a group config
// choice like allow_dirty is the human's decision, not something a
// doctor command should make on their behalf).
export async function runDoctor(config: AgentflockConfig, options: { checkProviders?: boolean } = {}): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [checkNodeVersion(), await checkHerdrOnPath()];
  const integrationStatuses = await herdrIntegrationStatuses();
  const supportedAgentKinds = await herdrSupportedAgentKinds();
  const seenAgentCommands = new Set<string>();
  const seenIntegrationKinds = new Set<string>();
  for (const [groupName, group] of Object.entries(config.groups)) {
    checks.push(await checkGroupDirtyTree(groupName, group.repo, group.allowDirty));
    checks.push(checkCoordinatorCompatibility(groupName, group));
    if (group.coordinator.apiKeyEnv) checks.push(checkApiKeyEnv(group.coordinator.apiKeyEnv));
    for (const agent of [group.agents.builder, group.agents.reviewer]) {
      const kind = agent.kind;
      const command = agent.command ?? kind;
      if (!seenAgentCommands.has(command)) {
        seenAgentCommands.add(command);
        checks.push(await checkAgentCliOnPath(kind, command));
      }
      if (!seenIntegrationKinds.has(kind)) {
        seenIntegrationKinds.add(kind);
        checks.push(checkHerdrSupportsKind(kind, supportedAgentKinds));
        const integration = checkHerdrIntegration(kind, integrationStatuses);
        if (integration) checks.push(integration);
      }
    }
    if (options.checkProviders) checks.push(await checkCoordinatorConnection(groupName, group));
  }
  return checks;
}

export function printDoctorReport(checks: DoctorCheck[]): boolean {
  let hardFailure = false;
  for (const c of checks) {
    const icon = c.ok ? '✔' : c.severity === 'hard' ? '✖' : '⚠';
    // eslint-disable-next-line no-console
    console.log(`${icon} ${c.label}: ${c.detail}`);
    if (!c.ok && c.severity === 'hard') hardFailure = true;
  }
  return !hardFailure;
}
