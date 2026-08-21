import { mkdirSync } from 'node:fs';
import { homedir, platform, tmpdir } from 'node:os';
import { join } from 'node:path';

// Plan §3.2/§3.8: ONE canonical location for AgentFlock's durable runtime
// state, decided (not "XDG state OR .git/agentflock/" -- the latter breaks
// down for a group whose repo is itself a git worktree). Linux: XDG state
// dir (or its documented default, ~/.local/state, when $XDG_STATE_HOME is
// unset). macOS: ~/Library/Application Support, the platform's own
// equivalent of XDG state -- there is no XDG env var to honour on macOS,
// so this is NOT "XDG state on both platforms," it's "the platform's own
// state-directory convention on each," which is what the plan text itself
// specifies.
export function stateRoot(): string {
  if (platform() === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'agentflock');
  }
  const xdgState = process.env.XDG_STATE_HOME;
  const base = xdgState && xdgState.length > 0 ? xdgState : join(homedir(), '.local', 'state');
  return join(base, 'agentflock');
}

// One directory per group, named by its group_key (already a path-safe
// sha256 hex string -- see src/ownership/groupKey.ts -- never the raw
// user-typed group name).
export function groupStateDir(groupKey: string): string {
  return join(stateRoot(), groupKey);
}

export function journalPathFor(groupKey: string): string {
  return join(groupStateDir(groupKey), 'journal.db');
}

// Deliberately a SEPARATE file from journalPathFor -- see src/ownership/lock.ts's
// own header comment: mixing lock-holding and data-writing in one
// connection would mean every journal write contends with the exclusive
// lock it's supposed to just be proving, for no benefit.
export function ownerLockPathFor(groupKey: string): string {
  return join(groupStateDir(groupKey), 'owner.sqlite');
}

// The CLI<->daemon control channel (§3.2's "still exists, but only as the
// control channel" note) -- a Unix domain socket on macOS/Linux. Windows
// named-pipe support is explicitly NOT verified (plan §4's S0 exit note:
// "this machine is macOS only... re-run before shipping Windows support"),
// so this returns a \\.\pipe\ path shape on win32 for forward-compatibility
// but nothing in this codebase has exercised it.
//
// Deliberately NOT under stateRoot(): sockaddr_un's sun_path is capped at
// ~104 bytes on macOS (confirmed empirically -- `listen()` fails EINVAL,
// not ENAMETOOLONG, so it's easy to miss in a length check that only
// guards the obvious error code), and stateRoot()'s own path
// ("~/Library/Application Support/agentflock/<64-char group_key
// sha256>/control.sock") already exceeds that on its own. The socket is
// not durable state -- unlike the journal or the ownership lock, nothing
// about it needs to survive in a human-findable, permanent location -- so
// it lives under the OS temp dir instead, keyed by a SHORTENED prefix of
// the group_key (16 hex chars = 64 bits, ample collision resistance for a
// control-channel path that isn't itself a security boundary -- the
// SQLite ownership lock is what actually decides ownership, per §3.2).
export function controlSocketPathFor(groupKey: string): string {
  const shortKey = groupKey.slice(0, 16);
  if (platform() === 'win32') {
    return `\\\\.\\pipe\\agentflock-${shortKey}`;
  }
  return join(tmpdir(), 'agentflock', `${shortKey}.sock`);
}

export function ensureGroupStateDir(groupKey: string): string {
  const dir = groupStateDir(groupKey);
  mkdirSync(dir, { recursive: true });
  return dir;
}
