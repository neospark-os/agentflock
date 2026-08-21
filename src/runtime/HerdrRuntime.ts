import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, mkdirSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import type {
  AgentHandle,
  AgentKind,
  AgentState,
  InterruptResult,
  InterruptTier,
  NonceStatus,
  PromptResult,
  Runtime,
  SpawnAgentOptions,
} from './types.js';
import type { Nonce } from '../journal/Journal.js';
import {
  manifestExists,
  manifestPathFor,
  artifactPathFor,
  dispatchReceiptExists,
  dispatchReceiptPathFor,
  writeDispatchReceipt,
  agentOutputPathFor,
} from '../artifact/publish.js';
import { deriveSessionName, assertNotDefaultSession } from '../session/dedicatedSession.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// dist/src/runtime/HerdrRuntime.js -> dist/src/artifact/publish-cli.js
const PUBLISH_CLI_PATH = join(__dirname, '..', 'artifact', 'publish-cli.js');

const execFileAsync = promisify(execFile);

// Plan §3.1: every call parses the JSON reply; IDs only ever come from
// responses. Argument ARRAYS only, never shell string interpolation --
// `execFile` (not `exec`) is what makes that true structurally: Node never
// invokes a shell for these calls, so there is no shell-metacharacter
// surface at all, regardless of what a nonce/pane-id/agent-id happens to
// contain.
async function herdrJson(args: string[]): Promise<any> {
  const { stdout } = await execFileAsync('herdr', args);
  return JSON.parse(stdout);
}

// S0 finding, still true in production: `pane run` (and a few other
// socket-API calls) print nothing on success -- no JSON envelope to parse.
async function herdrRun(args: string[]): Promise<void> {
  await execFileAsync('herdr', args);
}

// `pane run`'s own command argument is, unavoidably, a shell string sent
// into the remote pty (plan §3.1's one documented exception to
// argv-array-only spawning -- herdr's own protocol, not a choice made
// here). Single-quote shell escaping for the pieces of that string that
// are still ours to control (our own paths), so a space or shell
// metacharacter in an install path doesn't break the command.
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// Typed so a caller (GroupRunner.ensureAgents) can distinguish "the
// recorded pane is genuinely gone" -- a real, recoverable event worth
// falling back to a fresh spawn for -- from any OTHER failure
// (reconnectAgent's `agent start` re-run failing transiently, a herdr
// socket timeout, etc.), which must NOT be swallowed into the same
// fallback: silently treating every reconnect failure as "pane vanished"
// risks spawning a genuine duplicate agent for a pane that is still very
// much there. Thrown ONLY for the one case reconnectAgent itself already
// distinguishes (pane_id absent from `pane list`); every other failure
// inside reconnectAgent propagates as a plain Error.
export class PaneNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaneNotFoundError';
  }
}

export interface AgentRecord {
  agentId: string;
  kind: AgentKind;
  paneId: string;
  workspaceId: string;
  // Whether this handle represents a REAL interactive coding-agent pane
  // (started via `herdr agent start`, dispatched via `herdr agent
  // prompt`) or a plain shell pane standing in for one (dispatched via
  // `pane run`, using the same atomic-write exchange protocol the S0
  // spike proved against real herdr). See HerdrRuntime's class doc for
  // why both paths exist and which one is actually verified here.
  real: boolean;
}

export interface HerdrRuntimeOptions {
  // The group's own identity hash (src/ownership/groupKey.ts) -- the ONLY
  // thing that determines which herdr session this runtime uses
  // (src/session/dedicatedSession.ts's deriveSessionName). Integrated-PR2
  // fix: a prior version accepted an arbitrary `session` string directly,
  // which meant nothing structurally prevented a caller from pointing a
  // production HerdrRuntime at herdr's default session or a user's own
  // personal one. There is now no field here for a caller to override
  // that with in production; the ONLY override path is `testOnly.session`
  // below, an explicit, separately-named, test-only escape hatch.
  groupKey: string;
  workspaceId: string;
  // Mandatory, canonicalized (via realpathSync) in the constructor -- the
  // real repository every agent pane's `cwd` is set to, so a real agent
  // can actually read/edit the real codebase (integrated-PR2 fix: a prior
  // version pointed every pane's cwd at `exchangeDir` instead, which is
  // fine for a plain-pane stand-in that never touches repo files, but
  // would leave a REAL agent unable to see the repository it's supposed
  // to be working in).
  repoRoot: string;
  // Directory manifest/artifact/dispatch-receipt files land in, via
  // src/artifact/publish.ts's real temp-write-then-rename protocol.
  // Deliberately SEPARATE from repoRoot (never inside the tracked working
  // tree -- plan §3.6) and passed as explicit path arguments to
  // publish-cli.js rather than relied on as any pane's cwd, so it stays
  // correct regardless of what directory an agent's shell is actually
  // sitting in.
  exchangeDir: string;
  // Test-only: an artificial delay (seconds) inserted before a plain-pane
  // "turn" publishes its manifest, so crash/restart tests can reliably
  // land a real process kill in the genuine window between "prompt
  // submitted to the pane" and "manifest appears" -- without this,
  // publishing is fast enough (a Node cold start plus a few filesystem
  // writes) that hitting that window deterministically in a test would
  // otherwise require racing real timing. Never set outside tests.
  artificialDelaySecondsForTesting?: number;
  // Explicit, separately-named test-only escape hatches -- grouped here
  // (rather than as top-level options) so every field a production caller
  // must never set is visually and structurally distinct from the fields
  // production code actually configures. `session`: point at a shared
  // long-lived test session instead of deriving one from groupKey (tests
  // reuse one dedicated session across many runs rather than paying
  // herdr's session-bootstrap cost per test) -- still runs through
  // assertNotDefaultSession, so even a test cannot point this at the
  // user's default session.
  testOnly?: { session?: string };
}

// The real herdr-backed Runtime (plan §3.1) -- the ONE module all herdr
// access goes through. Ported from src/runtime/FakeRuntime.ts's
// filesystem-backed design (real files via src/artifact/publish.ts) and
// from s0-spike/{herdr-roundtrip,herdr-interrupt}.mjs's proven protocol
// (nonce/manifest handoff via `pane run` + atomic rename; the full
// `kill` escalation contract).
//
// SCOPE, stated honestly (mirrors S0 item 3's own "still open" note for
// the coordinator): dispatching to a REAL claude/codex agent
// (`herdr agent start` + `herdr agent prompt`) is implemented below and
// IS exercised as far as starting a real agent and confirming it's
// interactive-ready; sending it a real prompt and observing an actual
// autonomous response remains unverified here, the same class of gap S0
// left open for the coordinator's real-provider endpoint -- dispatching
// a live, unattended LLM a real prompt from an automated test carries
// real cost/safety implications out of scope for CI to trigger itself.
export class HerdrRuntime implements Runtime {
  readonly session: string;
  readonly repoRoot: string;

  constructor(private opts: HerdrRuntimeOptions) {
    this.session = opts.testOnly?.session ?? deriveSessionName(opts.groupKey);
    // Defense in depth: even if a caller somehow constructs this with a
    // testOnly.session override, the derived-or-overridden result is
    // STILL run through the same guard deriveSessionName already applies
    // internally -- there is no code path through this constructor that
    // skips it.
    assertNotDefaultSession(this.session);
    this.repoRoot = realpathSync(opts.repoRoot);
    // Mirrors FakeRuntime's own constructor precedent: the exchange
    // directory is where publish.ts atomically writes artifacts/
    // manifests/receipts -- it must exist before anything writes to it,
    // not be silently assumed by the caller.
    mkdirSync(this.opts.exchangeDir, { recursive: true });
  }

  private agents = new Map<string, AgentRecord>();

  async spawnAgent(kind: AgentKind, opts: SpawnAgentOptions): Promise<AgentHandle> {
    const panes = await herdrJson(['pane', 'list', '--session', this.session, '--workspace', this.opts.workspaceId]);
    const rootPaneId = panes.result.panes[0].pane_id as string;
    const split = await herdrJson([
      'pane',
      'split',
      '--session',
      this.session,
      '--pane',
      rootPaneId,
      '--direction',
      'right',
      '--cwd',
      this.repoRoot,
      '--no-focus',
    ]);
    const paneId = split.result.pane.pane_id as string;

    // herdr's own agent-name rule: lowercase letters/digits/-/_ only, 1-32
    // chars -- a pane id like "w1:p6" fails it outright (the colon), so
    // the name we choose has to be sanitized, not just derived. Reused as
    // OUR agentId too (not just herdr's), so there is exactly one
    // identifier per agent, valid everywhere it's used (as the TARGET for
    // `agent prompt`/`agent wait` as well as our own Runtime map key).
    const agentId = `${kind}_${paneId.toLowerCase().replace(/[^a-z0-9_]/g, '_')}`.slice(0, 32);

    // Integrated-PR2 fix: a stand-in used to be reachable WITHOUT the
    // caller ever opting in, because a genuine `herdr agent start`
    // failure in "production mode" (forceStandInForTesting not set)
    // silently fell back to `real = false` instead of surfacing the
    // failure. That made "stand-ins are impossible without an explicit
    // test-only option" false in practice: any environment lacking an
    // authenticated agent CLI would silently downgrade every group to
    // plain-pane stand-ins with no error, no signal, nothing distinguishing
    // it from a genuine production deployment. Now: forceStandInForTesting
    // is the ONLY path to a stand-in -- when it's not set, a real-agent
    // start failure THROWS (fail closed) instead of downgrading.
    let real = false;
    if (opts.forceStandInForTesting) {
      real = false;
    } else {
      // A just-split pane needs a moment to settle to an interactive shell
      // prompt before `agent start` will accept it (it refuses with
      // "agent_pane_busy" otherwise) -- poll actual readiness rather than
      // guessing a fixed delay, the exact discipline S0 already learned
      // the hard way for pane timing.
      await this.waitForShellReady(paneId, 5000);
      // Found empirically: `process-info` reporting the pane as settled
      // is necessary but not always SUFFICIENT -- herdr's own internal
      // agent-lifecycle bookkeeping for a just-split pane can still
      // briefly report "agent_pane_busy" even once the shell itself has
      // genuinely settled. A short bounded retry (not a longer fixed
      // delay) absorbs that gap the same way S0's ownership-lock retry
      // absorbed a hot-rollback-journal recovery window: real, measured,
      // narrow, and not a substitute for the real readiness check above.
      let lastErr: unknown;
      let started = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await herdrRun(['agent', 'start', agentId, '--kind', kind, '--pane', paneId, '--session', this.session]);
          started = true;
          break;
        } catch (err) {
          lastErr = err;
          const message = err instanceof Error ? err.message : String(err);
          if (!message.includes('agent_pane_busy')) break;
          await new Promise((r) => setTimeout(r, 150));
        }
      }
      if (!started) {
        throw new Error(
          `HerdrRuntime.spawnAgent: failed to start a REAL "${kind}" agent in pane ${paneId} and forceStandInForTesting was not set ` +
            `-- refusing to silently fall back to a plain-pane stand-in in what is presumed to be a production call. ` +
            `Pass { forceStandInForTesting: true } explicitly if a stand-in is genuinely intended (tests only). ` +
            `Underlying error: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
        );
      }
      real = true;
    }

    const record: AgentRecord = { agentId, kind, paneId, workspaceId: this.opts.workspaceId, real };
    this.agents.set(agentId, record);
    return { agentId, kind };
  }

  // Integrated-PR2 addition: durable restart survival. herdr itself only
  // preserves PANE TOPOLOGY (pane ids, cwd) across its own server
  // restart -- confirmed empirically, not assumed: the process running
  // inside a pane, and any `herdr agent start` registration bound to it,
  // do NOT survive (a fresh shell/no agent registration is what's there
  // after restart, same pane id). A caller (GroupRunner) that persisted
  // this agent's record durably (Journal.recordAgent) before a crash
  // calls this after restart to reconstitute the SAME logical identity:
  // verifies the pane still exists, and for a real agent, re-runs `agent
  // start` under the SAME name in the SAME pane (a genuine reconnect, not
  // a new agent) before this runtime will accept prompts against it
  // again. Throws (fail closed) if the pane itself is gone -- silently
  // spawning a replacement under the same agentId would violate the "same
  // identity" contract this exists to provide.
  async reconnectAgent(record: { agentId: string; kind: AgentKind; paneId: string; workspaceId: string; real: boolean }): Promise<AgentHandle> {
    const panes = await herdrJson(['pane', 'list', '--session', this.session, '--workspace', record.workspaceId]);
    const stillExists = (panes.result.panes as Array<{ pane_id: string }>).some((p) => p.pane_id === record.paneId);
    if (!stillExists) {
      throw new PaneNotFoundError(
        `HerdrRuntime.reconnectAgent: pane ${record.paneId} (agent ${record.agentId}) no longer exists in session "${this.session}" -- ` +
          `cannot reconnect this agent identity; a caller that wants to continue must spawn a genuinely new agent instead`
      );
    }
    if (record.real) {
      await this.waitForShellReady(record.paneId, 5000);
      await herdrRun(['agent', 'start', record.agentId, '--kind', record.kind, '--pane', record.paneId, '--session', this.session]);
    }
    this.agents.set(record.agentId, { ...record });
    return { agentId: record.agentId, kind: record.kind };
  }

  // Test/inspection-only: the current durable-shape record for an agent
  // this runtime instance knows about (freshly spawned or reconnected),
  // for a caller (GroupRunner) to persist via Journal.recordAgent.
  getAgentRecordForRegistry(agentId: string): AgentRecord {
    return this.requireAgent(agentId);
  }

  private requireAgent(agentId: string): AgentRecord {
    const record = this.agents.get(agentId);
    if (!record) {
      throw new Error(`HerdrRuntime: unknown agentId "${agentId}" -- it was never returned by this runtime's spawnAgent/reconnectAgent`);
    }
    return record;
  }

  // The completion-contract trailer appended to EVERY real-agent prompt --
  // integrated-PR2 fix for a genuine gap: a prior version sent a real
  // agent's prompt text as-is, with no instruction anywhere about the
  // artifact/manifest protocol the orchestrator actually waits on. A real
  // agent had no way to know it was ever supposed to publish anything --
  // "the production agent workflow" could not have completed even in
  // principle. This trailer is appended by the RUNTIME, after whatever
  // task text the orchestrator assembled (which itself already spliced
  // the nonce envelope at a fixed position, per Orchestrator's own
  // composeEnvelope/assemblePrompt) -- one further, equally fixed layer
  // out, with no code path for edited/steered text to touch it. Asks the
  // agent to write its own output through its normal editing tools (a
  // file), not to hand-compute a base64 argument -- see publish-cli.ts's
  // --file mode, added specifically for this.
  // Integrated-PR2-continuation fix: the shell command line handed to the
  // agent was built from RAW, unquoted paths (`node ${PATH} ${dir} ...
  // --file ${outputPath}`) -- correct only by accident, on a host with no
  // space or shell metacharacter anywhere in its install path, exchange
  // dir, or output path. A default macOS home directory alone
  // ("/Users/Jane Doe/...") breaks this outright: the agent's shell would
  // see `--file /Users/Jane` as one argument and `Doe/...agent-output.md`
  // as a second, unrelated one. Every one of OUR OWN paths in this command
  // -- the same class this file's own shQuote() already exists to protect
  // (see prompt()'s plain-pane path) -- must be quoted here too; the nonce
  // is a base64 string with no shell metacharacters by construction and is
  // left unquoted deliberately, matching prompt()'s own precedent.
  private completionContractTrailer(nonce: Nonce): string {
    const outputPath = agentOutputPathFor(this.opts.exchangeDir, nonce);
    const nonceB64 = Buffer.from(JSON.stringify(nonce), 'utf8').toString('base64');
    return (
      `\n\n---\n` +
      `AgentFlock completion contract (do this exactly, as your FINAL action):\n` +
      `1. Write your complete output/summary for this turn to this exact file path:\n` +
      `   ${outputPath}\n` +
      `2. Then run exactly this shell command:\n` +
      `   node ${shQuote(PUBLISH_CLI_PATH)} ${shQuote(this.opts.exchangeDir)} ${nonceB64} --file ${shQuote(outputPath)}\n` +
      `Do not consider this turn complete until that command has been run.\n`
    );
  }

  async prompt(agentId: string, text: string, nonce: Nonce): Promise<PromptResult> {
    const record = this.requireAgent(agentId);

    if (record.real) {
      const fullPrompt = `${text}${this.completionContractTrailer(nonce)}`;
      try {
        await herdrRun(['agent', 'prompt', record.agentId, fullPrompt, '--session', this.session]);
      } catch {
        return { received: false };
      }
      // Integrated-PR2 fix: this receipt is what makes checkNonceStatus's
      // promptReceived mean something real for the "prompt accepted
      // before the journal's 'dispatched' write lands" crash window
      // (recover()'s dispatch_pending branch) -- previously that field
      // was defined as "a manifest exists," which in this exact window is
      // essentially always false regardless of whether the prompt
      // actually landed, so reconciliation could never distinguish
      // "genuinely received, still working" from "never sent." Written
      // AFTER herdr confirms acceptance, same as the journal's own
      // 'dispatched' write -- a residual crash window between herdr
      // confirming and this write completing is the same honest,
      // undeliverable-exactly-once gap plan §2 already accepts, not a new
      // one; the point is giving reconciliation a REAL, independent
      // receipt to check instead of none at all.
      writeDispatchReceipt(this.opts.exchangeDir, nonce);
      return { received: true };
    }

    // Plain-pane stand-in path (S0-proven): dispatch through a REAL herdr
    // `pane run`, not a synchronous Node-side write -- the whole point is
    // exercising real herdr pane mechanics and real asynchronous timing
    // (the command is submitted to the pane and completes on ITS OWN
    // schedule, exactly like a real agent's turn would), which is what
    // makes the crash/restart reconciliation tests meaningful. The pane
    // runs a tiny Node CLI (src/artifact/publish-cli.ts) that calls the
    // SAME real publishTurn production code -- atomicity and hashing stay
    // centralized in one implementation, not reimplemented in shell. The
    // dispatch receipt is written by the PANE ITSELF as the literal FIRST
    // action of the command (before the artificial delay, before
    // publish-cli runs) -- fully decoupled from whatever happens to our
    // own process afterward, a strictly stronger guarantee than the
    // real-agent path's own (necessarily) self-written receipt above.
    const nonceB64 = Buffer.from(JSON.stringify(nonce), 'utf8').toString('base64');
    const contentB64 = Buffer.from(text, 'utf8').toString('base64');
    const delay = this.opts.artificialDelaySecondsForTesting;
    const delayPrefix = delay && delay > 0 ? `sleep ${delay} && ` : '';
    const receiptPath = dispatchReceiptPathFor(this.opts.exchangeDir, nonce);
    const cmd = `touch ${shQuote(receiptPath)} && ${delayPrefix}${shQuote(process.execPath)} ${shQuote(PUBLISH_CLI_PATH)} ${shQuote(this.opts.exchangeDir)} ${nonceB64} ${contentB64}`;
    try {
      await herdrRun(['pane', 'run', '--session', this.session, record.paneId, cmd]);
      return { received: true };
    } catch {
      return { received: false };
    }
  }

  async waitState(agentId: string, until: AgentState, timeoutMs: number): Promise<AgentState> {
    const record = this.requireAgent(agentId);
    if (!record.real) {
      // A plain pane has no herdr-tracked agent state -- report it as
      // settled immediately rather than blocking on a state herdr can
      // never produce for a non-agent pane.
      return until;
    }
    const result = await herdrJson([
      'agent',
      'wait',
      record.agentId,
      '--until',
      until,
      '--timeout',
      String(timeoutMs),
      '--session',
      this.session,
    ]);
    return (result.result?.state as AgentState) ?? 'unknown';
  }

  async readOutput(agentId: string): Promise<string> {
    // Debug/tail only (plan §0) -- never load-bearing for correctness.
    const record = this.requireAgent(agentId);
    try {
      const { stdout } = await execFileAsync('herdr', ['pane', 'read', record.paneId, '--session', this.session]);
      return stdout;
    } catch {
      return '';
    }
  }

  async interrupt(agentId: string, tier: InterruptTier): Promise<InterruptResult> {
    const record = this.requireAgent(agentId);

    if (tier === 'steer') {
      // Plan §3.2: steer is pure journal state, prepended to the next
      // prompt -- it never touches the runtime at all. A caller routing
      // 'steer' through here is a caller mistake, not something this
      // runtime has any action to take.
      return { tier, escalated: false, reason: 'steer is durable journal state and never reaches the runtime' };
    }

    if (tier === 'cancel-turn') {
      // Plan §3.2: graceful, agent-specific -- ask the agent to wrap up
      // via a normal prompt, not a signal. Genuinely requires a REAL
      // agent to mean anything (a plain shell pane has nothing to
      // interpret the request); unverified end-to-end here for the same
      // reason prompt()'s real-agent path is (see class doc).
      if (!record.real) {
        return { tier, escalated: false, reason: 'cancel-turn has no meaning for a plain (non-agent) pane' };
      }
      try {
        await herdrRun(['agent', 'prompt', record.agentId, 'please stop here and summarize what you have', '--session', this.session]);
        return { tier, escalated: false };
      } catch (err) {
        return { tier, escalated: false, reason: `cancel-turn prompt failed: ${err instanceof Error ? err.message : String(err)}` };
      }
    }

    // 'kill': the full escalation contract, ported directly from
    // s0-spike/herdr-interrupt.mjs, verified there 26/26 checks across
    // five review rounds (including the self-comparison-bug fixes) --
    // Ctrl-C, wait, RE-FETCH the CURRENT foreground pgid (never the
    // pre-Ctrl-C snapshot), abort if it changed between the two
    // independent reads, validate against a strict safe-integer domain,
    // SIGKILL the validated group.
    return this.killTier(record.paneId);
  }

  private async getForegroundInfo(paneId: string): Promise<{ shellPid: number; foregroundPgid: number; settled: boolean }> {
    const info = await herdrJson(['pane', 'process-info', '--pane', paneId, '--session', this.session]);
    const pi = info.result.process_info;
    return {
      shellPid: pi.shell_pid,
      foregroundPgid: pi.foreground_process_group_id,
      settled: pi.foreground_process_group_id === pi.shell_pid,
    };
  }

  private async waitForShellReady(paneId: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const info = await this.getForegroundInfo(paneId);
        if (info.settled) return;
      } catch {
        // process-info can transiently fail immediately after a split;
        // keep polling until the deadline.
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  private validatePgidForKill(pgid: number): { ok: boolean; reason?: string } {
    if (!Number.isSafeInteger(pgid) || pgid <= 1) {
      return { ok: false, reason: `refusing to signal a non-safe-integer or reserved pgid: ${String(pgid)}` };
    }
    return { ok: true };
  }

  private async killTier(paneId: string, settleMs = 800): Promise<InterruptResult> {
    await herdrRun(['pane', 'send-keys', paneId, 'ctrl+c', '--session', this.session]);
    await new Promise((r) => setTimeout(r, settleMs));

    const afterCtrlC = await this.getForegroundInfo(paneId);
    if (afterCtrlC.settled) {
      return { tier: 'kill', escalated: false, reason: 'settled after Ctrl-C alone' };
    }

    // Genuinely independent second read, immediately before acting --
    // see s0-spike/herdr-interrupt.mjs for why a single fetch "validated"
    // against itself was the exact bug an earlier review round caught.
    const atKillTime = await this.getForegroundInfo(paneId);
    if (atKillTime.settled) {
      return { tier: 'kill', escalated: false, reason: 'settled between the busy check and the kill decision (race avoided)' };
    }
    if (atKillTime.foregroundPgid !== afterCtrlC.foregroundPgid) {
      return {
        tier: 'kill',
        escalated: false,
        reason: `foreground pgid changed between reads (${afterCtrlC.foregroundPgid} -> ${atKillTime.foregroundPgid}); aborting rather than acting on a moved target`,
      };
    }

    const check = this.validatePgidForKill(atKillTime.foregroundPgid);
    if (!check.ok) {
      return { tier: 'kill', escalated: false, reason: check.reason ?? 'pgid failed validation' };
    }

    process.kill(-atKillTime.foregroundPgid, 'SIGKILL');
    return { tier: 'kill', escalated: true };
  }

  // Integrated-PR2 fix: promptReceived used to be DEFINED as "the manifest
  // exists," which conflates two very different facts -- "the prompt was
  // delivered" (fast, near-instant) and "the turn finished" (slow, depends
  // on real work completing). That made the exact ambiguous window
  // recover() exists to resolve (prompt accepted, but the crash landed
  // before the journal's OWN 'dispatched' write) effectively
  // unrecoverable in practice: the manifest essentially never exists yet
  // in that narrow window, so reconciliation always guessed "not
  // received" even when it genuinely was, forcing an unnecessary
  // WAITING_HUMAN escalation instead of the real reconciliation plan §2
  // point 4 describes. Now: a manifest is still definitive proof (a
  // completed turn obviously means the prompt was received); short of
  // that, the durable dispatch-receipt file (written independently of the
  // manifest -- see prompt()'s two paths above) is checked as a genuine,
  // separate signal.
  async checkNonceStatus(nonce: Nonce): Promise<NonceStatus> {
    if (manifestExists(this.opts.exchangeDir, nonce)) {
      const manifest = JSON.parse(readFileSync(manifestPathFor(this.opts.exchangeDir, nonce), 'utf8'));
      const artifactBytes = readFileSync(artifactPathFor(this.opts.exchangeDir, nonce));
      return { promptReceived: true, manifest, artifactBytes };
    }
    if (dispatchReceiptExists(this.opts.exchangeDir, nonce)) {
      return { promptReceived: true, manifest: null, artifactBytes: null };
    }
    return { promptReceived: false, manifest: null, artifactBytes: null };
  }

  async closePane(agentId: string): Promise<void> {
    const record = this.agents.get(agentId);
    if (!record) return;
    await herdrJson(['pane', 'close', record.paneId, '--session', this.session]).catch(() => {});
    this.agents.delete(agentId);
  }

  // TEST-ONLY escape hatch: runs an arbitrary raw command in an agent's
  // pane, bypassing the nonce/manifest protocol entirely. Used only to set
  // up kill-tier test scenarios (a script that gracefully handles Ctrl-C,
  // or one that deliberately ignores it) -- production code never calls
  // this, since every real dispatch goes through prompt()'s protocol-aware
  // path.
  async runRawCommandForTesting(agentId: string, command: string): Promise<void> {
    const record = this.requireAgent(agentId);
    await herdrRun(['pane', 'run', '--session', this.session, record.paneId, command]);
  }

  async getForegroundInfoForTesting(agentId: string) {
    const record = this.requireAgent(agentId);
    return this.getForegroundInfo(record.paneId);
  }

  // TEST-ONLY: whether spawnAgent actually got a real interactive agent
  // running (herdr agent start succeeded) versus falling back to a plain
  // shell pane. Lets tests assert on which path was actually exercised
  // rather than assuming one or the other.
  isRealAgentForTesting(agentId: string): boolean {
    return this.requireAgent(agentId).real;
  }

  // TEST-ONLY: the completion-contract trailer text, without needing a
  // real agent pane -- lets a unit test assert on the actual shell command
  // line it builds (review finding: it broke on a path containing a
  // space, e.g. a default macOS home directory) without paying for a real
  // herdr round-trip.
  getCompletionContractTrailerForTesting(nonce: Nonce): string {
    return this.completionContractTrailer(nonce);
  }
}
