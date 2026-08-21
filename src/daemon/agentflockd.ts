import { tryAcquireWithRetry, release, type AcquireResult } from '../ownership/lock.js';
import { startControlServer, type ControlServer, type ControlRequest, type ControlResponse } from '../control/socket.js';
import { ensureGroupStateDir, ownerLockPathFor, controlSocketPathFor } from '../paths/platformPaths.js';
import { assertCleanOrAllowed } from '../security/dirtyTreeGuard.js';

// Plan §1/§3.2: "AgentFlock is a daemon, not a CLI-that-exits." This is
// the minimal PR2-scope daemon: acquire the per-group ownership lock for
// the daemon's lifetime, serve the control channel (status/stop at
// minimum), and release the lock cleanly on stop -- the lifetime wiring
// PR2's exit criteria actually needs (crash-resume proven against a REAL
// daemon process, not just direct calls to the runtime). The web UI,
// orchestrator wiring, and the rest of the CLI (logs/attach) are later
// PRs (§4); this class exists so ownership-lock lifetime and the control
// socket are exercised together, honestly, not simulated separately.
export interface AgentflockdOptions {
  groupKey: string;
  // Plan §3.6: "a group refuses to start against a dirty working tree
  // unless allow_dirty: true is explicitly set." repoRoot is optional
  // ONLY so the daemon class itself stays testable without a real repo
  // (see daemon.agentflockd.test.js's lifecycle tests, which don't need
  // a git repo to prove lock/socket wiring) -- any real group-start call
  // site is expected to always pass it. When omitted, the guard is
  // skipped entirely rather than silently passing, and this is
  // deliberately NOT the same thing as allowDirty: true (which would run
  // the check and permit dirt) -- see start()'s comment.
  repoRoot?: string;
  allowDirty?: boolean;
  onStatus?: () => Record<string, unknown>;
  // Review finding: a control-socket 'stop' command (an external CLI
  // process telling THIS daemon to stop) used to release the ownership
  // lock and close the control socket without any way for an in-process
  // owner (GroupRunner) to find out its journal/runtime/orchestrator are
  // now dangling above a daemon that no longer owns anything. Invoked as
  // the LAST step of stop() -- after the lock is genuinely released --
  // regardless of whether stop() was reached via the control channel or a
  // direct call, so a caller (GroupRunner) can tear down its own state
  // through exactly one code path either way.
  onStopped?: () => void;
  // PR4: named additional control commands beyond the built-in 'status'/
  // 'stop', keyed by command name. Agentflockd itself knows nothing about
  // orchestration -- GroupRunner (the only real caller) registers
  // 'approve'/'reject_verdict' here (see GroupRunner.start()) so the web
  // UI's control-socket client can reach the SAME live Orchestrator
  // instance the daemon already owns in-process, without this class
  // needing any orchestration-specific knowledge of its own. A handler
  // that throws is caught and turned into a normal `{ok:false}` response
  // -- the control channel across a Unix socket must never surface an
  // uncaught exception as a dropped connection with no explanation.
  commands?: Record<string, (req: ControlRequest) => Promise<ControlResponse> | ControlResponse>;
}

export type DaemonStatus = 'starting' | 'running' | 'stopping' | 'stopped';

export class Agentflockd {
  private lock: AcquireResult | null = null;
  private control: ControlServer | null = null;
  private status: DaemonStatus = 'stopped';
  private readonly startedAt = Date.now();

  constructor(private readonly opts: AgentflockdOptions) {}

  getStatus(): DaemonStatus {
    return this.status;
  }

  // Acquires the ownership lock FIRST -- only the process that genuinely
  // owns the group is allowed to open the control channel that can issue
  // commands against it. A daemon that lost the ownership race (another
  // instance already running for this group) throws here rather than
  // silently starting a second control channel nobody should be talking
  // to.
  async start(): Promise<void> {
    if (this.status !== 'stopped') {
      throw new Error(`agentflockd: cannot start from status "${this.status}"`);
    }
    this.status = 'starting';
    // The dirty-tree guard runs FIRST, before even attempting the
    // ownership lock -- a group that refuses to start on safety grounds
    // shouldn't contend for (and momentarily hold, then release) a lock
    // another legitimate daemon might be waiting on.
    if (this.opts.repoRoot) {
      try {
        await assertCleanOrAllowed(this.opts.repoRoot, this.opts.allowDirty ?? false);
      } catch (err) {
        this.status = 'stopped';
        throw err;
      }
    }
    ensureGroupStateDir(this.opts.groupKey);
    try {
      this.lock = await tryAcquireWithRetry(ownerLockPathFor(this.opts.groupKey));
    } catch (err) {
      // Lost the ownership race (or a genuine SQLite error) -- leave the
      // daemon in a clean, restartable 'stopped' state rather than stuck
      // in 'starting' forever. A caller must be able to tell "this
      // instance never became owner" apart from "this instance owns the
      // group and is running," and retry start() again later if it
      // chooses to.
      this.status = 'stopped';
      throw err;
    }
    try {
      this.control = await startControlServer(controlSocketPathFor(this.opts.groupKey), (req) => this.handleControl(req));
    } catch (err) {
      // Ownership acquired but the control channel failed to bind --
      // fail closed by releasing the lock rather than leaving a daemon
      // that owns the group but nobody can reach.
      release(this.lock);
      this.lock = null;
      this.status = 'stopped';
      throw err;
    }
    this.status = 'running';
  }

  private async handleControl(req: ControlRequest): Promise<ControlResponse> {
    switch (req.command) {
      case 'status':
        return {
          ok: true,
          status: this.status,
          uptimeMs: Date.now() - this.startedAt,
          ...(this.opts.onStatus?.() ?? {}),
        };
      case 'stop':
        // Fire-and-forget from the handler's point of view: the response
        // is sent (closing this connection) before shutdown completes,
        // since `stop()` closes the very control server this handler is
        // running inside of.
        setImmediate(() => {
          this.stop().catch(() => {
            /* best-effort on the way out */
          });
        });
        return { ok: true, stopping: true };
      default: {
        const handler = this.opts.commands?.[req.command];
        if (!handler) return { ok: false, error: `unknown control command: ${req.command}` };
        try {
          return await handler(req);
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
    }
  }

  // Ownership-lock release is the last thing that happens, deliberately
  // ordered after the control server closes -- while stopping, the
  // control socket should stop accepting new commands before the lock
  // (the actual ownership proof) is given up, so there is no window where
  // a new command could be accepted against a group this process no
  // longer holds.
  async stop(): Promise<void> {
    if (this.status === 'stopped' || this.status === 'stopping') return;
    this.status = 'stopping';
    if (this.control) {
      await this.control.close();
      this.control = null;
    }
    if (this.lock) {
      release(this.lock);
      this.lock = null;
    }
    this.status = 'stopped';
    this.opts.onStopped?.();
  }
}
