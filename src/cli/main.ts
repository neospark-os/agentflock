#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawn } from 'node:child_process';
import { loadConfig } from '../config/loadConfig.js';
import type { AgentflockConfig, GroupConfig } from '../config/types.js';
import { loadStageManifest } from '../config/loadStageManifest.js';
import { runDoctor, printDoctorReport } from './doctor.js';
import { startWebServer } from '../web/server.js';
import { GroupSupervisor } from '../group/GroupSupervisor.js';
import { HttpCoordinator } from '../coordinator/HttpCoordinator.js';
import { deriveSessionName } from '../session/dedicatedSession.js';
import { groupKey as computeGroupKey } from '../ownership/groupKey.js';
import { controlSocketPathFor, groupStateDir } from '../paths/platformPaths.js';
import { sendControlCommand } from '../control/socket.js';
import { GroupStateReader } from '../web/groupState.js';
import { FlockSupervisor } from '../flock/FlockSupervisor.js';
import { SocketChildGroupControl } from '../flock/SocketChildGroupControl.js';
import { FlockStateReader } from '../flock/FlockStateReader.js';
import { shouldOpenDesktopBrowser } from './browserPolicy.js';

const DEFAULT_CONFIG_RELATIVE_PATH = '.agentflock/config.yaml';

function resolveConfigPath(explicit: string | undefined): string {
  const path = resolve(explicit ?? DEFAULT_CONFIG_RELATIVE_PATH);
  if (!existsSync(path)) {
    throw new Error(`no config file found at ${path} -- pass --config <path>, or create ${DEFAULT_CONFIG_RELATIVE_PATH} in the target repo (see plan §3.7)`);
  }
  return path;
}

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = 'true';
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function requireGroup(config: AgentflockConfig, name: string): GroupConfig {
  const g = config.groups[name];
  if (!g) throw new Error(`no group named "${name}" in this config -- known groups: ${Object.keys(config.groups).join(', ') || '(none)'}`);
  return g;
}

async function cmdDoctor(flags: Record<string, string>): Promise<void> {
  const configPath = resolveConfigPath(flags.config);
  const config = loadConfig(configPath);
  const checks = await runDoctor(config);
  const ok = printDoctorReport(checks);
  if (!ok) {
    console.error('\ndoctor found hard failures above -- fix them before `agentflock up` or `agentflock run`.');
    process.exitCode = 1;
  } else {
    console.log('\nall hard checks passed.');
  }
}

async function openInBrowser(url: string): Promise<void> {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  try {
    spawn(cmd, [url], { stdio: 'ignore', detached: true }).unref();
  } catch {
    // Best-effort only -- the URL is already printed above for a human
    // to open by hand if this fails (e.g. a headless machine with no
    // browser opener at all).
  }
}

// The flag name is deliberately long, scary, and impossible to type by
// accident -- the SAME "explicit, separately-named, opt-in-only" pattern
// HerdrRuntimeOptions.testOnly.forceStandInForTesting and
// GroupRunnerOptions.testOnly.forceStandIn already establish at the
// library layer (see their own docs for why stand-ins must never be
// silently reachable), extended one hop further out to the CLI so an
// end-to-end SUBPROCESS test can exercise the real
// doctor/up/run/approve/restart/resume architecture without dispatching
// a real prompt to a live paid LLM agent from an automated test -- this
// program's own standing policy (see test/runtime.herdr.roundtrip.test.ts's
// "the REAL agent dispatch path" test, which deliberately never sends a
// real agent a real prompt for exactly this reason). No production
// invocation of `agentflock run`/`up` has any reason to ever pass this.
const UNSAFE_TEST_ONLY_FLAG = 'unsafe-test-only-force-stand-in';

function buildSupervisor(configPath: string, groupName: string, group: GroupConfig, flags: Record<string, string>): GroupSupervisor {
  const apiKey = process.env[group.coordinator.apiKeyEnv];
  if (!apiKey) throw new Error(`$${group.coordinator.apiKeyEnv} is not set -- export it before running (see \`agentflock doctor\`)`);
  const stageManifest = loadStageManifest(group.stageManifestPath);
  const coordinator = new HttpCoordinator({ baseUrl: group.coordinator.baseUrl, apiKey, model: group.coordinator.model });
  const groupKey = computeGroupKey(configPath, groupName);
  const forceStandIn = flags[UNSAFE_TEST_ONLY_FLAG] === 'true';
  return new GroupSupervisor({
    configPath,
    groupName,
    group,
    stageManifest,
    coordinator,
    ...(forceStandIn ? { testOnly: { forceStandIn: true } } : {}),
    // Review finding ("auto-mode evidence is not bound to the current...
    // values"): a real benchmark store, keyed by "<provider>/<model>" --
    // both GroupRunner's own provenance check (always applied) and this
    // lookup key derive from the SAME group.coordinator fields, so they
    // can never silently disagree. Lives under this group's own state
    // dir (journal/exchange's own directory), never inside the tracked
    // repo -- `.agentflock/` IN the repo is reserved for static config
    // only (plan §3.6's filesystem-safety note); a generated benchmark
    // record is runtime data, exactly the class of thing that must stay
    // out of `git add -A`'s reach.
    benchmarkStorePath: join(groupStateDir(groupKey), 'benchmarks.json'),
    coordinatorVersion: `${group.coordinator.provider}/${group.coordinator.model}`,
  });
}

// Review finding ("`agentflock up` starts only the web server... the
// browser cannot approve and resume a normal CLI-started run"): `up` now
// starts (or, if another process already owns a given group's ownership
// lock, simply skips starting a SECOND daemon for it -- the web UI still
// shows its real state read-only via the control socket/journal, exactly
// as before) a real, persistent GroupSupervisor for EVERY configured
// group, then serves the web UI against the SAME config -- so the web
// server's control-socket calls (approve/reject/steer/etc.) reach these
// SAME supervisor instances, not a separate, disconnected process.
async function cmdUp(flags: Record<string, string>): Promise<void> {
  const configPath = resolveConfigPath(flags.config);
  const config = loadConfig(configPath);
  const checks = await runDoctor(config);
  const ok = printDoctorReport(checks);
  if (!ok) {
    console.error('\ndoctor found hard failures above -- fix them before continuing.');
    process.exitCode = 1;
    return;
  }

  const supervisors: GroupSupervisor[] = [];
  for (const [groupName, group] of Object.entries(config.groups)) {
    try {
      const supervisor = buildSupervisor(configPath, groupName, group, flags);
      await supervisor.start();
      supervisors.push(supervisor);
      console.log(`group "${groupName}": started (session ${supervisor.getRunner().session}).`);
    } catch (err) {
      // A group whose ownership lock is already held by another process
      // (a previous `up`, or a `run` still in the foreground) is NOT an
      // error here -- this instance simply does not own it, and the web
      // UI below still shows its real state read-only through the
      // control socket/journal. Any OTHER failure (bad config, dirty
      // tree, missing API key) is reported but does not abort starting
      // the remaining groups.
      console.log(`group "${groupName}": not started here (${err instanceof Error ? err.message : String(err)}) -- may already be running elsewhere.`);
    }
  }

  const flockSupervisors: FlockSupervisor[] = [];
  const childControl = new SocketChildGroupControl(config);
  for (const [flockName, flock] of Object.entries(config.flocks)) {
    try {
      const supervisor = new FlockSupervisor({ configPath, flockName, groups: flock.groups, control: childControl });
      await supervisor.start();
      flockSupervisors.push(supervisor);
      console.log(`flock "${flockName}": coordinator started for [${flock.groups.join(', ')}].`);
    } catch (err) {
      console.log(`flock "${flockName}": not started here (${err instanceof Error ? err.message : String(err)}) -- may already be running elsewhere.`);
    }
  }

  const port = flags.port ? parseInt(flags.port, 10) : undefined;
  const handle = await startWebServer({ configPath, ...(port !== undefined ? { port } : {}) });
  console.log(`\nAgentFlock web UI running at http://${handle.hostname}:${handle.port}/`);
  console.log(`Open this URL (token is single-use, expires in 10 minutes):\n  ${handle.bootstrapUrl}\n`);
  if (shouldOpenDesktopBrowser(flags)) await openInBrowser(handle.bootstrapUrl);

  await new Promise<void>((resolvePromise) => {
    const shutdown = () => {
      Promise.all([handle.close(), ...flockSupervisors.map((s) => s.stop()), ...supervisors.map((s) => s.stop())])
        .catch(() => {})
        .finally(() => resolvePromise());
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

async function cmdFlock(positional: string[], flags: Record<string, string>): Promise<void> {
  const flockName = positional[0];
  if (!flockName) throw new Error('usage: agentflock flock <flock> [--run-id id] [--config path]');
  const configPath = resolveConfigPath(flags.config);
  const config = loadConfig(configPath);
  const flock = config.flocks[flockName];
  if (!flock) throw new Error(`no flock named "${flockName}" in this config -- known flocks: ${Object.keys(config.flocks).join(', ') || '(none)'}`);
  const runId = flags['run-id'] ?? `flock-${Date.now()}`;
  const flockKey = computeGroupKey(configPath, `flock:${flockName}`);
  const response = await sendControlCommand(controlSocketPathFor(flockKey), { command: 'start_flock', runId }).catch((err) => {
    throw new Error(`flock coordinator is not running; start \`agentflock up --no-open true\` first (${err instanceof Error ? err.message : String(err)})`);
  });
  if (!response.ok) throw new Error(response.error);
  console.log(`flock "${flockName}" launched parent run "${runId}" across [${flock.groups.join(', ')}].`);
}

async function cmdFlockStatus(positional: string[], flags: Record<string, string>): Promise<void> {
  const flockName = positional[0];
  if (!flockName) throw new Error('usage: agentflock flock-status <flock> [runId] [--config path]');
  const config = loadConfig(resolveConfigPath(flags.config));
  if (!config.flocks[flockName]) throw new Error(`no flock named "${flockName}" in this config`);
  const reader = new FlockStateReader(config);
  const runId = positional[1];
  if (runId) {
    const view = reader.runView(flockName, runId);
    console.log(view ? JSON.stringify(view, null, 2) : `no recorded flock run "${runId}".`);
    return;
  }
  console.log(JSON.stringify({ summary: await reader.summary(flockName), runIds: reader.listRunIds(flockName) }, null, 2));
}

// Review finding ("`agentflock run` stops the daemon immediately at a
// human gate"): if this group is NOT already owned by another process,
// `run` starts its OWN persistent GroupSupervisor (plus an embedded web
// UI, so a human can open a browser against THIS SAME process to
// approve/reject) and kicks off the requested run -- then stays alive
// (like `up`) until Ctrl-C, so a pending gate can genuinely be approved
// later, not just observed and abandoned. If the group IS already owned
// elsewhere (a separate `agentflock up`, most likely), `run` instead
// sends 'start_run' to that ALREADY-running supervisor over the control
// socket and exits immediately -- the run continues in that other
// process, exactly plan §3.8's "web/CLI actions must address that same
// persistent instance."
async function cmdRun(positional: string[], flags: Record<string, string>): Promise<void> {
  const groupName = positional[0];
  if (!groupName) throw new Error('usage: agentflock run <group> [--config path] [--run-id id] [--port N]');
  const configPath = resolveConfigPath(flags.config);
  const config = loadConfig(configPath);
  const group = requireGroup(config, groupName);
  const runId = flags['run-id'] ?? `run-${Date.now()}`;
  const groupKey = computeGroupKey(configPath, groupName);

  const alreadyRunning = await sendControlCommand(controlSocketPathFor(groupKey), { command: 'status' }, 500)
    .then(() => true)
    .catch(() => false);

  if (alreadyRunning) {
    const res = await sendControlCommand(controlSocketPathFor(groupKey), { command: 'start_run', runId });
    if (res.ok) {
      console.log(`group "${groupName}" is already running elsewhere -- kicked off run "${runId}" on that instance. Use the web UI (\`agentflock up\`) to approve/monitor it.`);
    } else {
      console.error(`start_run failed: ${(res as { error: string }).error}`);
      process.exitCode = 1;
    }
    return;
  }

  const supervisor = buildSupervisor(configPath, groupName, group, flags);
  await supervisor.start();
  try {
    console.log(`group "${groupName}": started (session ${supervisor.getRunner().session}). Kicking off run "${runId}".`);
    supervisor.continueRun(runId).catch((err) => {
      console.error(`run "${runId}" failed: ${err instanceof Error ? err.message : String(err)}`);
    });

    const port = flags.port ? parseInt(flags.port, 10) : undefined;
    const handle = await startWebServer({ configPath, ...(port !== undefined ? { port } : {}) });
    console.log(`\nAgentFlock web UI running at http://${handle.hostname}:${handle.port}/`);
    console.log(`Open this URL to inspect/approve this run (token is single-use, expires in 10 minutes):\n  ${handle.bootstrapUrl}\n`);
    if (shouldOpenDesktopBrowser(flags)) await openInBrowser(handle.bootstrapUrl);

    await new Promise<void>((resolvePromise) => {
      const shutdown = () => {
        Promise.all([handle.close(), supervisor.stop()])
          .catch(() => {})
          .finally(() => resolvePromise());
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
  } catch (err) {
    await supervisor.stop().catch(() => {});
    throw err;
  }
}

async function cmdStop(positional: string[], flags: Record<string, string>): Promise<void> {
  const groupName = positional[0];
  if (!groupName) throw new Error('usage: agentflock stop <group> [--config path]');
  const configPath = resolveConfigPath(flags.config);
  const config = loadConfig(configPath);
  requireGroup(config, groupName);
  const groupKey = computeGroupKey(configPath, groupName);
  try {
    const res = await sendControlCommand(controlSocketPathFor(groupKey), { command: 'stop' });
    console.log(res.ok ? `group "${groupName}" is stopping.` : `stop failed: ${(res as { error: string }).error}`);
  } catch (err) {
    console.log(`group "${groupName}" does not appear to be running (${err instanceof Error ? err.message : String(err)}).`);
  }
}

async function cmdAbort(positional: string[], flags: Record<string, string>): Promise<void> {
  const groupName = positional[0];
  const runId = positional[1];
  if (!groupName || !runId) throw new Error('usage: agentflock abort <group> <runId> [--reason text] [--config path]');
  const configPath = resolveConfigPath(flags.config);
  const config = loadConfig(configPath);
  requireGroup(config, groupName);
  const groupKey = computeGroupKey(configPath, groupName);
  const res = await sendControlCommand(controlSocketPathFor(groupKey), {
    command: 'abort_run',
    runId,
    reason: flags.reason ?? 'aborted from CLI',
  });
  if (!res.ok) throw new Error((res as { error: string }).error);
  console.log(`run "${runId}" for group "${groupName}" is durably aborted.`);
}

async function cmdStatus(positional: string[], flags: Record<string, string>): Promise<void> {
  const groupName = positional[0];
  if (!groupName) throw new Error('usage: agentflock status <group> [--config path]');
  const configPath = resolveConfigPath(flags.config);
  const config = loadConfig(configPath);
  requireGroup(config, groupName);
  const groupKey = computeGroupKey(configPath, groupName);
  try {
    const res = await sendControlCommand(controlSocketPathFor(groupKey), { command: 'status' });
    console.log(JSON.stringify(res, null, 2));
  } catch (err) {
    console.log(`group "${groupName}" is not running (${err instanceof Error ? err.message : String(err)}).`);
  }
}

// Plan §3.6: "the UI can never answer an agent's own interactive prompt
// -- it shows the blocked pane's tail and tells you to attach via `herdr
// session attach agentflock-<hash>`." This command IS that instruction,
// executed rather than just printed -- attaches interactively to the
// group's real dedicated herdr session.
async function cmdAttach(positional: string[], flags: Record<string, string>): Promise<void> {
  const groupName = positional[0];
  if (!groupName) throw new Error('usage: agentflock attach <group> [--config path]');
  const configPath = resolveConfigPath(flags.config);
  const config = loadConfig(configPath);
  requireGroup(config, groupName);
  const groupKey = computeGroupKey(configPath, groupName);
  const session = deriveSessionName(groupKey);
  console.log(`attaching to herdr session "${session}" (Ctrl-b d to detach, same as herdr itself)...`);
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn('herdr', ['session', 'attach', session], { stdio: 'inherit' });
    child.on('exit', () => resolvePromise());
    child.on('error', reject);
  });
}

// Honest scope note: there is no persistent process-log file anywhere in
// this codebase yet (Agentflockd runs with `logger: false`) -- this
// surfaces the group's durable AUDIT TRAIL instead (cadence changes,
// approvals, automatic transitions, demotions), which is real and
// durable, but is not the same thing as raw stdout/stderr capture. Stated
// here rather than silently pretending this is full process logging.
async function cmdLogs(positional: string[], flags: Record<string, string>): Promise<void> {
  const groupName = positional[0];
  const runId = positional[1];
  if (!groupName || !runId) throw new Error('usage: agentflock logs <group> <runId> [--config path]');
  const configPath = resolveConfigPath(flags.config);
  const config = loadConfig(configPath);
  requireGroup(config, groupName);
  const reader = new GroupStateReader(config);
  const run = reader.runView(groupName, runId);
  if (!run) {
    console.log(`no recorded run "${runId}" for group "${groupName}".`);
    return;
  }
  console.log(`audit trail for run "${runId}" (this is the durable decision log, not raw process output):`);
  for (const e of run.auditEvents) {
    console.log(`  [${new Date(e.createdAt).toISOString()}] ${e.eventType} (${e.actor})${e.reason ? `: ${e.reason}` : ''}`);
  }
  console.log(`lifecycle: ${run.lifecycle.status}${run.lifecycle.terminalReason ? ` (${run.lifecycle.terminalReason})` : ''}`);
  for (const e of run.lifecycleEvents) {
    console.log(`  [${new Date(e.createdAt).toISOString()}] ${e.eventType} (${e.actor}) ${JSON.stringify(e.detail)}`);
  }
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;
  const { positional, flags } = parseFlags(rest);
  switch (command) {
    case 'doctor':
      return cmdDoctor(flags);
    case 'up':
      return cmdUp(flags);
    case 'run':
      return cmdRun(positional, flags);
    case 'flock':
      return cmdFlock(positional, flags);
    case 'flock-status':
      return cmdFlockStatus(positional, flags);
    case 'stop':
      return cmdStop(positional, flags);
    case 'abort':
      return cmdAbort(positional, flags);
    case 'status':
      return cmdStatus(positional, flags);
    case 'attach':
      return cmdAttach(positional, flags);
    case 'logs':
      return cmdLogs(positional, flags);
    default:
      console.log(
        [
          'agentflock <command>',
          '',
          '  doctor              check prerequisites (herdr, Node version, per-group repo/CLI/API-key state)',
          '  up                  start (or reconnect to) every configured group\'s persistent supervisor + the web UI',
          '  run <group>         start (or remotely kick off, if already running elsewhere) a real run for one group',
          '  flock <flock>       launch one durable parent run across all configured child groups',
          '  flock-status <name> show aggregate and per-child durable flock state',
          '  stop <group>        stop a running group\'s daemon',
          '  abort <group> <run> durably abort one run without stopping the group',
          '  status <group>      print a running group\'s daemon status',
          '  attach <group>      attach interactively to the group\'s dedicated herdr session',
          '  logs <group> <run>  print the durable audit trail for one run',
          '',
          'All commands accept --config <path> (default: .agentflock/config.yaml in the current directory).',
          'The web URL is printed by default; pass --open true to explicitly open it in your desktop browser.',
        ].join('\n')
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
