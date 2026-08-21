import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgentflockConfig } from '../config/types.js';
import { assertCleanOrAllowed, DirtyTreeError } from '../security/dirtyTreeGuard.js';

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
    await execFileAsync('herdr', ['--version']);
    return { label: 'herdr on PATH', ok: true, detail: 'found', severity: 'hard' };
  } catch {
    return {
      label: 'herdr on PATH',
      ok: false,
      detail: 'not found -- install herdr first (see https://github.com/ -- brew/curl install command), AgentFlock runs on top of it and cannot install it silently',
      severity: 'hard',
    };
  }
}

async function checkAgentCliOnPath(kind: string): Promise<DoctorCheck> {
  try {
    await execFileAsync(kind, ['--version']);
    return { label: `agent CLI "${kind}" on PATH`, ok: true, detail: 'found', severity: 'soft' };
  } catch {
    return {
      label: `agent CLI "${kind}" on PATH`,
      ok: false,
      detail: `"${kind}" not found on PATH -- a group configured to use it will fail to spawn a real agent (falls back to a plain-pane stand-in only in tests, never in production)`,
      severity: 'soft',
    };
  }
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

// Plan §3.8: "doctor (herdr present? dedicated session reachable and
// distinct from default? integrations installed? agent CLIs on PATH and
// logged in? working tree clean or allow_dirty set?) with offered fixes."
// Every check states, in its own `detail`, what to actually DO about a
// failure -- doctor never silently fixes anything itself (a group config
// choice like allow_dirty is the human's decision, not something a
// doctor command should make on their behalf).
export async function runDoctor(config: AgentflockConfig): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [checkNodeVersion(), await checkHerdrOnPath()];
  const seenAgentKinds = new Set<string>();
  for (const [groupName, group] of Object.entries(config.groups)) {
    checks.push(await checkGroupDirtyTree(groupName, group.repo, group.allowDirty));
    checks.push(checkApiKeyEnv(group.coordinator.apiKeyEnv));
    for (const kind of [group.agents.builder.kind, group.agents.reviewer.kind]) {
      if (!seenAgentKinds.has(kind)) {
        seenAgentKinds.add(kind);
        checks.push(await checkAgentCliOnPath(kind));
      }
    }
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
