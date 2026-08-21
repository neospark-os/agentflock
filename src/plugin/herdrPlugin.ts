import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';

export const PLUGIN_ID = 'neospark.agentflock';

interface HerdrWorktreeContext {
  checkout_path?: unknown;
}

export interface HerdrPluginContext {
  workspace_id?: unknown;
  workspace_cwd?: unknown;
  focused_pane_cwd?: unknown;
  worktree?: HerdrWorktreeContext | null;
}

function requireDirectory(candidate: unknown, label: string): string | undefined {
  if (candidate === undefined || candidate === null || candidate === '') return undefined;
  if (typeof candidate !== 'string' || !isAbsolute(candidate)) {
    throw new Error(`${label} must be an absolute path`);
  }
  const normalized = resolve(candidate);
  if (!existsSync(normalized) || !statSync(normalized).isDirectory()) {
    throw new Error(`${label} does not name an existing directory: ${normalized}`);
  }
  return normalized;
}

export function parseHerdrContext(raw: string | undefined): HerdrPluginContext {
  if (!raw) throw new Error('HERDR_PLUGIN_CONTEXT_JSON is missing; invoke this command through Herdr');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('HERDR_PLUGIN_CONTEXT_JSON is not valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('HERDR_PLUGIN_CONTEXT_JSON must contain an object');
  }
  return value as HerdrPluginContext;
}

export function workspaceCwdFromContext(context: HerdrPluginContext): string {
  const workspaceCwd = requireDirectory(context.workspace_cwd, 'workspace_cwd');
  if (workspaceCwd) return workspaceCwd;
  const worktreeCwd = requireDirectory(context.worktree?.checkout_path, 'worktree.checkout_path');
  if (worktreeCwd) return worktreeCwd;
  const paneCwd = requireDirectory(context.focused_pane_cwd, 'focused_pane_cwd');
  if (paneCwd) return paneCwd;
  throw new Error('Herdr did not provide a workspace, worktree, or focused-pane directory');
}

export function controlPaneArgs(context: HerdrPluginContext, cwd: string): string[] {
  const args = [
    'plugin', 'pane', 'open',
    '--plugin', PLUGIN_ID,
    '--entrypoint', 'control',
    '--placement', 'tab',
    '--cwd', cwd,
    '--focus',
  ];
  if (typeof context.workspace_id === 'string' && context.workspace_id.length > 0) {
    args.splice(args.length - 1, 0, '--workspace', context.workspace_id);
  }
  return args;
}

function pluginRoot(): string {
  const injected = process.env.HERDR_PLUGIN_ROOT;
  if (injected) return resolve(injected);
  return resolve(fileURLToPath(new URL('../../../', import.meta.url)));
}

function run(command: string, args: string[], cwd: string): SpawnSyncReturns<Buffer> {
  return spawnSync(command, args, { cwd, env: process.env, stdio: 'inherit' });
}

function exitFrom(result: SpawnSyncReturns<Buffer>, command: string): never {
  if (result.error) throw new Error(`${command} failed to start: ${result.error.message}`);
  process.exit(result.status ?? 1);
}

export function agentflockArgs(command: 'doctor' | 'up', cwd: string): string[] {
  return [join(pluginRoot(), 'bin', 'agentflock.js'), command, '--config', join(cwd, '.agentflock', 'config.yaml')];
}

export function main(argv = process.argv.slice(2), env = process.env): void {
  const command = argv[0];
  if (!command || !['doctor', 'open-control', 'control'].includes(command)) {
    throw new Error('usage: herdrPlugin.js doctor | open-control | control');
  }

  if (command === 'control') {
    const cwd = process.cwd();
    exitFrom(run(process.execPath, agentflockArgs('up', cwd), cwd), 'agentflock up');
  }

  const context = parseHerdrContext(env.HERDR_PLUGIN_CONTEXT_JSON);
  const cwd = workspaceCwdFromContext(context);
  if (command === 'doctor') {
    exitFrom(run(process.execPath, agentflockArgs('doctor', cwd), cwd), 'agentflock doctor');
  }

  const herdr = env.HERDR_BIN_PATH || 'herdr';
  exitFrom(run(herdr, controlPaneArgs(context, cwd), cwd), 'herdr plugin pane open');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`AgentFlock Herdr plugin: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
