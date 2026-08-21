import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// Plan §0/§3.1: AgentFlock never touches the user's default herdr session.
// Every group runs under a session dedicated to AgentFlock
// (`agentflock-<project-hash>`) with its own socket -- an abort must never
// reach a pane the user split by hand in their own session.
export interface HerdrSessionInfo {
  name: string;
  running: boolean;
  socketPath: string;
  isDefault: boolean;
}

export async function listHerdrSessions(): Promise<HerdrSessionInfo[]> {
  const { stdout } = await execFileAsync('herdr', ['session', 'list', '--json']);
  const parsed = JSON.parse(stdout) as {
    sessions: Array<{ name: string; running: boolean; socket_path: string; default: boolean }>;
  };
  return parsed.sessions.map((s) => ({ name: s.name, running: s.running, socketPath: s.socket_path, isDefault: s.default }));
}

export async function getHerdrSession(name: string): Promise<HerdrSessionInfo | null> {
  const sessions = await listHerdrSessions();
  return sessions.find((s) => s.name === name) ?? null;
}

// Integrated-PR2 fix: session naming used to be a free-form string the
// caller passed to HerdrRuntime, which meant nothing actually enforced
// "every group runs under a session dedicated to AgentFlock" -- a caller
// could construct a HerdrRuntime pointed at the user's default session,
// or any other pre-existing one, and the runtime would happily comply.
// This is the ONE place session names are derived from a group_key, so
// production code has no path to inventing its own. Truncated to 16 hex
// chars (not the full 64-char sha256 group_key) because herdr itself caps
// session names at 64 BYTES total -- "agentflock-" (11) + the full hash
// (64) already exceeds that on its own (confirmed empirically: herdr
// rejects it with "session name cannot be longer than 64 bytes"), the
// same class of path/name-length limit that also forced the control
// socket under the OS temp dir (see src/paths/platformPaths.ts). 16 hex
// chars is 64 bits of entropy -- ample for a session-identity string that
// isn't itself a security boundary (the SQLite ownership lock, keyed on
// the FULL group_key, is what actually decides group ownership).
export function deriveSessionName(groupKey: string): string {
  const name = `agentflock-${groupKey.slice(0, 16)}`;
  assertNotDefaultSession(name);
  return name;
}

// Doctor check (plan §0): "agentflock doctor verifies the dedicated
// session exists and is not the default before doing anything
// destructive." A session literally named "default" is refused outright,
// independent of whatever the caller's config claims -- the ownership
// boundary must hold even against a misconfigured session name.
export function assertNotDefaultSession(sessionName: string): void {
  if (sessionName === 'default') {
    throw new Error(
      `refusing to use herdr's default session for an AgentFlock group -- every group must run under a session ` +
        `dedicated to AgentFlock (e.g. "agentflock-<project-hash>"), never the user's own default session`
    );
  }
}

// Starts the dedicated session's SERVER if it isn't already running, and
// waits until the socket API reports it as running. `herdr --session
// <name>` starts the persistent server first, then attempts to attach a
// TUI client -- in a non-interactive environment (no TTY) the client
// attach fails/panics, but the server it already started is unaffected,
// so that failure is expected and ignored here. Polls rather than
// trusting a fixed delay; production integration tests exercise this
// readiness boundary against a real Herdr session.
export async function ensureDedicatedSession(sessionName: string, timeoutMs = 10_000): Promise<HerdrSessionInfo> {
  assertNotDefaultSession(sessionName);

  const existing = await getHerdrSession(sessionName);
  if (existing?.running) return existing;

  const child = spawn('herdr', ['--session', sessionName], { stdio: 'ignore', detached: true });
  child.unref();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await getHerdrSession(sessionName);
    if (info?.running) return info;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`ensureDedicatedSession: session "${sessionName}" did not report running within ${timeoutMs}ms`);
}
