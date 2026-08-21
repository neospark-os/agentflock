import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface DirtyTreeStatus {
  dirty: boolean;
  // Raw `git status --porcelain` lines, for surfacing to the human --
  // deliberately not just a boolean, since "start refused, tree dirty"
  // is useless without saying what's dirty.
  entries: string[];
}

// Plan §3.6: "AgentFlock cannot tell its own agents' changes apart from
// changes the human already had in-flight" -- the standing top-level
// Claude Code safety rule against discarding uncommitted work you didn't
// create, applied structurally to a system that's about to let an AI
// agent edit files unattended. argv-array spawning throughout (execFile,
// never exec) -- repoRoot is the only input and it is passed as `cwd`,
// never interpolated into a command string.
export async function checkDirtyTree(repoRoot: string): Promise<DirtyTreeStatus> {
  const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd: repoRoot });
  const entries = stdout
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  return { dirty: entries.length > 0, entries };
}

export class DirtyTreeError extends Error {
  constructor(public readonly status: DirtyTreeStatus, repoRoot: string) {
    super(
      `refusing to start against a dirty working tree at ${repoRoot} (set allow_dirty: true to override):\n` +
        status.entries.map((e) => `  ${e}`).join('\n')
    );
    this.name = 'DirtyTreeError';
  }
}

// A group refuses to start against a dirty working tree unless
// `allow_dirty: true` is explicitly set in its config (§3.6) -- this is
// the single enforcement point every group-start path must call through,
// so "forgot to check" can't happen at a second call site.
export async function assertCleanOrAllowed(repoRoot: string, allowDirty: boolean): Promise<void> {
  if (allowDirty) return;
  const status = await checkDirtyTree(repoRoot);
  if (status.dirty) {
    throw new DirtyTreeError(status, repoRoot);
  }
}
