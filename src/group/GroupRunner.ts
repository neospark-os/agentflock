import { Journal } from '../journal/Journal.js';
import { Orchestrator, type OrchestratorOptions } from '../orchestrator/Orchestrator.js';
import { HerdrRuntime, PaneNotFoundError } from '../runtime/HerdrRuntime.js';
import type { AgentKind } from '../runtime/types.js';
import type { Coordinator } from '../coordinator/types.js';
import type { EvidenceCollector } from '../evidence/types.js';
import { groupKey as computeGroupKey } from '../ownership/groupKey.js';
import { deriveSessionName, ensureDedicatedSession } from '../session/dedicatedSession.js';
import { journalPathFor, groupStateDir, ensureGroupStateDir } from '../paths/platformPaths.js';
import { Agentflockd } from '../daemon/agentflockd.js';
import { assertAutoModeAllowed } from '../benchmark/autoModeGate.js';
import { readBenchmarkRecord } from '../benchmark/benchmarkStore.js';
import { suiteHash, SUITE_VERSION } from '../benchmark/runRealReplay.js';
import { REPLAY_SUITE } from '../benchmark/replaySuite.js';
import { hashRubricContent } from '../config/rubric.js';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface GroupRunnerOptions {
  // Must already exist on disk -- groupKey() (src/ownership/groupKey.ts)
  // realpathSync's it, the same contract that module already documents.
  configPath: string;
  groupName: string;
  // Mandatory (integrated-PR2 fix -- see HerdrRuntime's own doc): the real
  // repository this group operates on. Canonicalized again inside
  // HerdrRuntime's own constructor; not re-validated here to avoid two
  // slightly different notions of "canonical" disagreeing.
  repoRoot: string;
  allowDirty?: boolean;
  agentKinds: { builder: AgentKind; reviewer: AgentKind };
  coordinator: Coordinator;
  // Completion-plan finding ("do not construct a second production
  // orchestrator over the same journal as a shortcut"): a plain
  // `evidence: EvidenceCollector` instance used to force any caller
  // needing a REAL evidence collector (RealEvidenceCollector needs the
  // group's own journal/exchangeDir, which only exist once start() has
  // produced them) to pass a THROWAWAY placeholder here and build a
  // SEPARATE, real Orchestrator afterward -- leaving GroupRunner's own
  // internal Orchestrator permanently misconfigured and unused, a
  // confusing dead object sharing state with the real one. A factory,
  // called with the REAL journal/runtime once they exist (just before
  // this class's own single Orchestrator is constructed), removes the
  // need for that workaround entirely -- GroupRunner's own
  // `getOrchestrator()` is now always the ONE real, authoritative
  // instance, for every caller.
  evidenceFactory: (journal: Journal, runtime: HerdrRuntime) => EvidenceCollector;
  orchestratorOptions?: OrchestratorOptions;
  // Plan §3.5: "every group starts in shadow mode." GroupRunner (not
  // Orchestrator -- see Orchestrator's own doc for why its neutral
  // default stays 'auto') is where this product policy is actually
  // enforced: orchestratorOptions.mode, if set at all, defaults to
  // 'shadow' here rather than inheriting Orchestrator's own default.
  // Requesting 'auto' explicitly REQUIRES a passing BenchmarkRecord --
  // start() throws otherwise, structurally refusing to construct an
  // Orchestrator in auto mode without one.
  //
  // Review finding ("benchmark record can be fabricated"): a prior version
  // of this option accepted a caller-supplied BenchmarkRecord object
  // directly -- nothing stopped a caller from simply constructing one with
  // whatever pass/fail numbers it wanted. There is no field here for that
  // anymore. The record is instead READ from a benchmark store file
  // (src/benchmark/benchmarkStore.ts) that only ONE code path in this
  // codebase ever writes to: src/benchmark/runRealReplay.ts's
  // runRealReplayAndPersist, which calls the REAL Coordinator against
  // every labelled replay-suite fixture and persists the scored result
  // with full provenance. A caller can point at a DIFFERENT store path (a
  // config choice, not a numbers choice), but cannot inject numbers.
  benchmarkStorePath?: string;
  coordinatorVersion?: string;
  // Review finding ("auto-mode evidence is not bound to the current
  // provider/model/rubric/prompt/suite values"): required alongside
  // benchmarkStorePath/coordinatorVersion whenever a group actually
  // requests 'auto' -- see assertAutoModeAllowed's own `expected` param.
  // `coordinatorProviderModel` is a plain "<provider>/<model>" string (a
  // caller already knows this from its own config, so GroupRunner does
  // not need to know anything about config shapes); `rubricContent` is
  // the rubric's ACTUAL text (already loaded by the caller -- see
  // src/config/rubric.ts) so GroupRunner can hash exactly what the
  // benchmark record itself was hashed against, never a filename alone.
  coordinatorProviderModel?: string;
  rubricContent?: string;
  // Review finding ("the browser cannot approve and resume a normal
  // CLI-started run"): the actual production fix is a persistent
  // supervisor (src/group/GroupSupervisor.ts) that keeps driving a run
  // PAST a pending gate instead of a CLI process exiting the moment it
  // hits one. GroupRunner itself stays ignorant of "driving a stage
  // manifest" (that's the supervisor's job) -- these two hooks are the
  // ONLY thing GroupRunner adds to make that possible: fired AFTER the
  // built-in 'approve'/'reject_verdict' control commands (below) have
  // already recorded the decision durably, so a supervisor can react
  // (re-drive the run) without GroupRunner needing to know what "driving"
  // means. Optional -- a caller with no supervisor (most existing tests)
  // passes neither and nothing changes.
  onApprove?: (runId: string, signature: string) => void;
  onRejectVerdict?: (runId: string, signature: string) => void;
  // Additional named control commands beyond the built-in
  // 'approve'/'reject_verdict'/'stop'/'status' -- GroupSupervisor
  // registers 'start_run'/'set_cadence'/'steer'/'interrupt' here. Kept
  // generic (not individually named fields) so GroupRunner never needs
  // to know what a supervisor's own commands actually do.
  extraCommands?: Record<string, (req: import('../control/socket.js').ControlRequest) => Promise<import('../control/socket.js').ControlResponse> | import('../control/socket.js').ControlResponse>;
  // Explicit, separately-named test-only escape hatches (same pattern as
  // HerdrRuntimeOptions.testOnly) -- grouped so nothing here is reachable
  // by a production caller without deliberately opting in.
  testOnly?: { session?: string; forceStandIn?: boolean };
}

export type GroupRunnerStatus = 'stopped' | 'running';

// The ONE production composition root (integrated-PR2 review finding):
// prior PR2 work implemented HerdrRuntime, Agentflockd, the ownership
// lock, and the control socket as independently-tested components, but
// nothing actually wired them together into a single object a real
// deployment could construct and drive end to end. GroupRunner is that
// object -- it owns the daemon (ownership lock + control socket
// lifetime), the durable journal, the herdr runtime, and the
// orchestrator, in that dependency order, and is what a real `agentflock
// up` (PR4/PR5 scope) will eventually construct per configured group.
export class GroupRunner {
  readonly groupKey: string;
  readonly session: string;

  private status: GroupRunnerStatus = 'stopped';
  private daemon: Agentflockd | null = null;
  private journal: Journal | null = null;
  private runtime: HerdrRuntime | null = null;
  private orchestrator: Orchestrator | null = null;

  constructor(private readonly opts: GroupRunnerOptions) {
    this.groupKey = computeGroupKey(opts.configPath, opts.groupName);
    this.session = opts.testOnly?.session ?? deriveSessionName(this.groupKey);
  }

  getStatus(): GroupRunnerStatus {
    return this.status;
  }

  getOrchestrator(): Orchestrator {
    if (!this.orchestrator) throw new Error('GroupRunner: not started -- call start() first');
    return this.orchestrator;
  }

  getJournal(): Journal {
    if (!this.journal) throw new Error('GroupRunner: not started -- call start() first');
    return this.journal;
  }

  getRuntime(): HerdrRuntime {
    if (!this.runtime) throw new Error('GroupRunner: not started -- call start() first');
    return this.runtime;
  }

  // Ownership + dirty-tree guard + control socket (Agentflockd), THEN the
  // dedicated herdr session, THEN the journal, THEN the runtime, THEN the
  // orchestrator -- each layer depends on the one before it existing.
  // Agents are NOT spawned here -- see ensureAgents() below, called
  // separately so a caller can inspect durable state (was this group ever
  // started before?) before deciding whether to spawn fresh agents or
  // reconnect existing ones.
  async start(): Promise<void> {
    if (this.status !== 'stopped') {
      throw new Error(`GroupRunner: cannot start from status "${this.status}"`);
    }
    // Checked FIRST, before anything is acquired (the daemon lock, the
    // herdr session, the journal connection) -- a refusal here needs no
    // teardown, the same reasoning Agentflockd.start() already applies to
    // its own dirty-tree guard (run before lock acquisition).
    const requestedMode = this.opts.orchestratorOptions?.mode ?? 'shadow';
    if (requestedMode === 'auto') {
      const record =
        this.opts.benchmarkStorePath && this.opts.coordinatorVersion
          ? readBenchmarkRecord(this.opts.benchmarkStorePath, this.opts.coordinatorVersion)
          : null;
      const expected =
        this.opts.coordinatorProviderModel !== undefined && this.opts.rubricContent !== undefined
          ? {
              providerModel: this.opts.coordinatorProviderModel,
              rubricHash: hashRubricContent(this.opts.rubricContent),
              suiteVersion: SUITE_VERSION,
              suiteHash: suiteHash(REPLAY_SUITE),
            }
          : undefined;
      assertAutoModeAllowed(record, expected);
    }

    this.daemon = new Agentflockd({
      groupKey: this.groupKey,
      repoRoot: this.opts.repoRoot,
      allowDirty: this.opts.allowDirty ?? false,
      // Review finding ("control stop releases ownership without stopping
      // GroupRunner"): whether stop() is reached via an external CLI's
      // control-socket 'stop' command or a direct runner.stop() call, this
      // is the ONE place GroupRunner's own state (journal/runtime/
      // orchestrator, status) is torn down -- see handleDaemonStopped.
      onStopped: () => this.handleDaemonStopped(),
      // PR4: the web UI (a separate process) reaches the live Orchestrator
      // this daemon owns ONLY through these two named control commands --
      // there is no other write path into a running group from outside
      // this process. Both delegate straight to the same Orchestrator
      // methods a same-process caller would use; the daemon process
      // boundary changes nothing about their own safety guarantees
      // (signature staleness checks, atomic recordApprovalDecision, etc.
      // are Orchestrator/Journal concerns, unchanged here).
      commands: {
        approve: (req) => {
          const { runId, signature, editedTaskBody } = req as { runId?: unknown; signature?: unknown; editedTaskBody?: unknown };
          if (typeof runId !== 'string' || typeof signature !== 'string') {
            return { ok: false, error: 'approve requires string "runId" and "signature"' };
          }
          this.getOrchestrator().approve(runId, signature, typeof editedTaskBody === 'string' ? editedTaskBody : null);
          this.opts.onApprove?.(runId, signature);
          return { ok: true };
        },
        reject_verdict: (req) => {
          const { runId, signature, reason } = req as { runId?: unknown; signature?: unknown; reason?: unknown };
          if (typeof runId !== 'string' || typeof signature !== 'string' || typeof reason !== 'string') {
            return { ok: false, error: 'reject_verdict requires string "runId", "signature", and "reason"' };
          }
          this.getOrchestrator().rejectVerdict(runId, signature, reason);
          this.opts.onRejectVerdict?.(runId, signature);
          return { ok: true };
        },
        // Review finding ("the UI lacks the requested control
        // flexibility: cadence switching, temporary turn-level
        // micromanagement"): control.cadence is Journal-backed and
        // restart-safe already (Orchestrator.setCadence) -- this just
        // exposes it over the control socket so the web UI can actually
        // change it on a live run, including a TEMPORARY escalation via
        // revertAtStageId (auto-reverts to milestone once that stage
        // completes, per Orchestrator's own reconcileCadenceReversion).
        set_cadence: (req) => {
          const { runId, cadence, revertAtStageId } = req as { runId?: unknown; cadence?: unknown; revertAtStageId?: unknown };
          if (typeof runId !== 'string' || (cadence !== 'milestone' && cadence !== 'round' && cadence !== 'turn')) {
            return { ok: false, error: 'set_cadence requires string "runId" and cadence one of milestone|round|turn' };
          }
          this.getOrchestrator().setCadence(runId, cadence, typeof revertAtStageId === 'string' ? revertAtStageId : null);
          return { ok: true };
        },
        // Review finding ("...steer-both..."): a human-injected steer
        // note, not only ever a side effect of a coordinator verdict.
        steer: (req) => {
          const { runId, stageId, note } = req as { runId?: unknown; stageId?: unknown; note?: unknown };
          if (typeof runId !== 'string' || typeof stageId !== 'string' || typeof note !== 'string' || note.length === 0) {
            return { ok: false, error: 'steer requires string "runId", "stageId", and a non-empty "note"' };
          }
          this.getOrchestrator().setSteerNote(runId, stageId, note);
          return { ok: true };
        },
        // Review finding ("...cancel-turn, and kill controls"): the
        // three-tier interrupt contract (Runtime.interrupt, plan §3.2)
        // was fully implemented in HerdrRuntime since PR2 but had no
        // control-socket path -- this is that path. 'steer' is
        // deliberately rejected here (it's pure journal state with no
        // runtime call to make -- see Runtime.interrupt's own doc -- use
        // the 'steer' command above instead).
        interrupt: async (req) => {
          const { agentId, tier } = req as { agentId?: unknown; tier?: unknown };
          if (typeof agentId !== 'string' || (tier !== 'cancel-turn' && tier !== 'kill')) {
            return { ok: false, error: 'interrupt requires string "agentId" and tier one of cancel-turn|kill (steer: use the "steer" command instead)' };
          }
          const result = await this.getRuntime().interrupt(agentId, tier);
          return { ok: true, result };
        },
        ...this.opts.extraCommands,
      },
    });
    await this.daemon.start();

    // Review finding ("a partially failed GroupRunner.start() can leave
    // the ownership lock and control socket alive because startup has no
    // rollback"): everything from here on (the dedicated herdr session,
    // the journal file, the herdr workspace lookup, HerdrRuntime's own
    // construction) can genuinely throw -- a herdr socket timeout, a
    // corrupt journal file, `workspace list` failing. Before this fix,
    // any of those left `this.daemon` sitting there holding the
    // ownership lock and the control socket OPEN forever, with `status`
    // never advancing past 'starting' -- Agentflockd's own internal
    // state -- while THIS object's status stayed 'stopped', so a caller
    // had no way to tell the lock was still held, and a retry would fail
    // with "already owned" against a daemon nothing can ever stop
    // (stop() is only reachable through a GroupRunner that thinks it
    // never started). Every failure in this block now stops the daemon
    // (releasing the lock and closing the socket) before rethrowing, so
    // a caller can always retry start() cleanly afterward.
    try {
      await ensureDedicatedSession(this.session);

      ensureGroupStateDir(this.groupKey);
      this.journal = new Journal(journalPathFor(this.groupKey));

      const workspaceId = await this.ensureWorkspace();
      this.runtime = new HerdrRuntime({
        groupKey: this.groupKey,
        workspaceId,
        repoRoot: this.opts.repoRoot,
        exchangeDir: join(groupStateDir(this.groupKey), 'exchange'),
        ...(this.opts.testOnly?.session ? { testOnly: { session: this.opts.testOnly.session } } : {}),
      });

      const evidence = this.opts.evidenceFactory(this.journal, this.runtime);
      this.orchestrator = new Orchestrator(this.journal, this.runtime, this.opts.coordinator, evidence, {
        ...this.opts.orchestratorOptions,
        mode: requestedMode,
        // The SAME rubric content already loaded for the auto-mode
        // provenance check (hashRubricContent, above) -- one field, used
        // for both hashing AND actually reaching the coordinator's real
        // prompts, so they can never silently disagree about what "the
        // rubric" was.
        ...(this.opts.rubricContent !== undefined ? { rubricContent: this.opts.rubricContent } : {}),
      });
    } catch (err) {
      this.journal?.close();
      this.journal = null;
      this.runtime = null;
      this.orchestrator = null;
      await this.daemon.stop().catch(() => {
        /* best-effort rollback -- the original error is what matters */
      });
      this.daemon = null;
      this.status = 'stopped';
      throw err;
    }
    this.status = 'running';
  }

  private async ensureWorkspace(): Promise<string> {
    const { stdout } = await execFileAsync('herdr', ['workspace', 'list', '--session', this.session]);
    const parsed = JSON.parse(stdout);
    const existing = parsed.result.workspaces[0]?.workspace_id as string | undefined;
    if (existing) return existing;
    const { stdout: created } = await execFileAsync('herdr', ['workspace', 'create', '--session', this.session]);
    return JSON.parse(created).result.workspace.workspace_id as string;
  }

  // Integrated-PR2 fix: "agent mappings survive daemon and herdr restart."
  // Checks the durable registry (Journal.agents, schema v9) for an
  // existing agent in this role FIRST -- if one is recorded, reconnects
  // it (HerdrRuntime.reconnectAgent: same pane, same agentId, a fresh
  // `agent start` underneath if it was a real agent, since herdr itself
  // does not preserve the live process across its own server restart --
  // see HerdrRuntime's reconnectAgent doc) rather than spawning a brand
  // new one under a different identity. Only spawns fresh when nothing is
  // durably recorded yet (this group's first ever start) OR the recorded
  // pane genuinely no longer exists (reconnectAgent throws; caught here
  // and treated as "start fresh" rather than propagating, since a lost
  // pane is a real but recoverable event, not a fatal one).
  async ensureAgents(): Promise<{ builder: string; reviewer: string }> {
    const journal = this.getJournal();
    const runtime = this.getRuntime();
    const roles: Array<'builder' | 'reviewer'> = ['builder', 'reviewer'];
    const result: { builder: string; reviewer: string } = { builder: '', reviewer: '' };

    for (const role of roles) {
      // Review finding: this used to be `listAgents().find(a => a.role
      // === role)`, a linear scan over an UNORDERED-by-role list ordered
      // created_at ASC -- after a role was ever reassigned (see
      // replaceAgentForRole below), the OLDEST (stale) row for that role
      // would still be found first, forever. getAgentForRole relies on the
      // schema v11 unique partial index instead: there is structurally at
      // most one row per role to find.
      const existing = journal.getAgentForRole(role);
      let agentId: string;
      if (existing) {
        try {
          const handle = await runtime.reconnectAgent({
            agentId: existing.agentId,
            kind: existing.kind as AgentKind,
            paneId: existing.paneId,
            workspaceId: existing.workspaceId,
            real: existing.real,
          });
          agentId = handle.agentId;
        } catch (err) {
          // Review finding ("use typed pane-absent handling only"): a
          // BLANKET catch here used to treat every reconnect failure --
          // including a transient herdr socket error, or `agent start`
          // genuinely failing on a pane that's still there -- as "the pane
          // vanished, spawn a replacement." That risks spawning a genuine
          // DUPLICATE agent while the original pane (and any real agent
          // process attached to it) is still alive. Only PaneNotFoundError
          // -- reconnectAgent's own typed signal for the one case that
          // actually means "gone, recoverable by spawning fresh" -- is
          // caught here; anything else propagates and fails this call
          // closed, exactly like every other fail-closed discipline in
          // this codebase.
          if (!(err instanceof PaneNotFoundError)) throw err;
          const handle = await runtime.spawnAgent(
            this.opts.agentKinds[role],
            this.opts.testOnly?.forceStandIn ? { forceStandInForTesting: true } : {}
          );
          agentId = handle.agentId;
        }
      } else {
        const handle = await runtime.spawnAgent(
          this.opts.agentKinds[role],
          this.opts.testOnly?.forceStandIn ? { forceStandInForTesting: true } : {}
        );
        agentId = handle.agentId;
      }
      const record = runtime.getAgentRecordForRegistry(agentId);
      // Review finding: replaceAgentForRole (not recordAgent) is what
      // actually enforces "at most one row per role" transactionally --
      // recordAgent alone upserts on agent_id only, which would leave a
      // stale DIFFERENT agent_id row for this role sitting behind (and,
      // pre-schema-v11, violating no constraint at all).
      journal.replaceAgentForRole(role, { agentId: record.agentId, kind: record.kind, paneId: record.paneId, workspaceId: record.workspaceId, real: record.real });
      result[role] = agentId;
    }
    return result;
  }

  // Ordered shutdown: the daemon (control socket + ownership lock) closes
  // last, after the journal connection -- mirrors Agentflockd's own
  // "control channel stops accepting commands before ownership is given
  // up" ordering one level out (nothing should be able to reach this
  // group's control channel while its journal is already closed
  // underneath it).
  async stop(): Promise<void> {
    if (this.status === 'stopped') return;
    if (this.daemon) {
      // daemon.stop() invokes onStopped (handleDaemonStopped, below) as
      // its own last step, AFTER the ownership lock is genuinely
      // released -- that single callback is what actually tears down
      // journal/runtime/orchestrator and flips status, so this explicit
      // stop() call and an external CLI's control-socket 'stop' command
      // (review finding: "control stop releases ownership without
      // stopping GroupRunner") go through the identical teardown, not two
      // different ones that can drift out of sync.
      await this.daemon.stop();
    } else {
      this.handleDaemonStopped();
    }
  }

  // The one and only place GroupRunner's own in-process state is torn
  // down -- called from Agentflockd's onStopped hook, which fires
  // regardless of whether stop() was reached because THIS object called
  // it, or because a control-socket 'stop' command from another process
  // told the daemon to stop itself. Idempotent: a caller that already
  // tore down (status already 'stopped') gets a harmless no-op, so it's
  // safe for both stop() and the callback to potentially reach this in
  // either order.
  private handleDaemonStopped(): void {
    if (this.status === 'stopped') return;
    this.journal?.close();
    this.journal = null;
    this.runtime = null;
    this.orchestrator = null;
    this.daemon = null;
    this.status = 'stopped';
  }
}
