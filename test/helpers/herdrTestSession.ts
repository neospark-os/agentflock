// Shared setup for tests that talk to a REAL herdr binary -- a dedicated
// session, isolated from both the user's default session and from
// s0-spike's own `agentflock-s0-spike` session. All PR2 herdr-integration
// tests share this one session (workspaces/panes are still created fresh
// per test) rather than each spinning up a separate session, since
// starting a session's server has real (if small) overhead.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ensureDedicatedSession } from '../../src/session/dedicatedSession.js';

const execFileAsync = promisify(execFile);

export const TEST_SESSION = 'agentflock-pr2-test';
// HerdrRuntime now derives its session from groupKey and only accepts an
// override via the explicit testOnly.session field -- groupKey is still
// required alongside that override (it's meaningless on its own here
// since the session is overridden, but the constructor's shape doesn't
// special-case "groupKey is unused when testOnly.session is set", so
// tests pass a fixed, recognizable placeholder rather than a real hash).
export const TEST_GROUP_KEY = 'test-group-key-not-a-real-hash';

export async function ensureTestSession(): Promise<void> {
  await ensureDedicatedSession(TEST_SESSION);
}

export async function getOrCreateWorkspace(): Promise<string> {
  const { stdout } = await execFileAsync('herdr', ['workspace', 'list', '--session', TEST_SESSION]);
  const parsed = JSON.parse(stdout);
  const existing = parsed.result.workspaces[0]?.workspace_id;
  if (existing) return existing;
  const { stdout: createdOut } = await execFileAsync('herdr', ['workspace', 'create', '--session', TEST_SESSION]);
  return JSON.parse(createdOut).result.workspace.workspace_id;
}
