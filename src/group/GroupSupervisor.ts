import { join } from 'node:path';
import { GroupRunner } from './GroupRunner.js';
import type { StageSpec, RunStageResult } from '../orchestrator/Orchestrator.js';
import { RealEvidenceCollector } from '../evidence/RealEvidenceCollector.js';
import type { Coordinator } from '../coordinator/types.js';
import type { GroupConfig, StageManifestConfig, StageSpecConfig, VerificationCommandConfig } from '../config/types.js';
import { loadRubricContent } from '../config/rubric.js';
import { groupKey as computeGroupKey } from '../ownership/groupKey.js';
import { groupStateDir } from '../paths/platformPaths.js';

export interface GroupSupervisorOptions {
  configPath: string;
  groupName: string;
  group: GroupConfig;
  stageManifest: StageManifestConfig;
  coordinator: Coordinator;
  benchmarkStorePath?: string;
  coordinatorVersion?: string;
  testOnly?: { session?: string; forceStandIn?: boolean };
}

function formatCommandList(commands: VerificationCommandConfig[]): string {
  return commands.map((c) => `\`${c.command} ${c.args.join(' ')}\``).join(', ');
}

// Completion-plan finding ("builder receives the milestone scope,
// allowed paths, acceptance commands..."): formats the full stage
// manifest entry into the text a real agent's prompt actually carries --
// see this function's own call site for why the scope string alone used
// to be all that reached a dispatched prompt.
function formatMilestoneDefinition(stage: StageSpecConfig, group: GroupConfig): string {
  const parts = [stage.scope];
  if (stage.paths.length > 0) parts.push(`Allowed paths for this stage: ${stage.paths.join(', ')}. Changes outside these paths will not be accepted.`);
  const stageCommands = formatCommandList(stage.acceptanceCommands);
  if (stageCommands) parts.push(`This stage's own acceptance commands (must pass): ${stageCommands}.`);
  const groupCommands = formatCommandList(group.loop.verificationCommands);
  if (groupCommands) parts.push(`Group-wide verification commands (must also pass, every round): ${groupCommands}.`);
  return parts.join(' ');
}

// Review finding ("`agentflock run` stops the daemon immediately at a
// human gate... the browser cannot approve and resume a normal
// CLI-started run"): the root cause was architectural, not a missing
// button -- every prior CLI invocation constructed a GroupRunner, drove
// ONE resumeMilestones() call, and stopped it (releasing the ownership
// lock, closing the control socket) the instant that call returned,
// REGARDLESS of whether it returned because the run completed or because
// it hit a gate a human needs minutes (or longer) to act on. By the time
// a human opened the browser, there was nothing left listening on the
// control socket to approve against.
//
// GroupSupervisor is the actual fix: a persistent object that owns a
// GroupRunner for a group's WHOLE lifetime (not one call), wires the
// FULL parsed config into execution (max_rounds, cadence, rubric, and --
// via RealEvidenceCollector's per-stage verificationCommands -- each
// stage's own acceptance_commands, combined with the group-level
// loop.verification_commands), and re-drives a run automatically the
// moment a human approves or disputes a verdict (GroupRunner's
// onApprove/onRejectVerdict hooks) or an operator kicks one off via the
// 'start_run' control command. On start(), it also resumes any run that
// was left incomplete by a previous process's exit or crash -- the
// "restart/resume" half of the same review finding.
export class GroupSupervisor {
  private readonly runner: GroupRunner;
  private stages: StageSpec[];
  private readonly inFlight = new Map<string, Promise<RunStageResult>>();

  constructor(private readonly opts: GroupSupervisorOptions) {
    this.stages = opts.stageManifest.stages.map((s) => ({
      stageId: s.id,
      // Filled in once ensureAgents() has run, in start() below -- every
      // stage in a single supervisor-driven run shares the SAME
      // builder/reviewer pair, the same assumption GroupRunner's own
      // ensureAgents() already makes (one builder + one reviewer per
      // group, not per stage).
      agents: { builder: '', reviewer: '' },
      // Completion-plan finding ("builder receives the milestone scope,
      // allowed paths, acceptance commands..."): the scope alone used to
      // be the whole task description -- this is the actual stage
      // manifest content (paths, this stage's own acceptance_commands,
      // AND the group-level verification_commands that also gate every
      // stage) formatted into what a real agent's prompt actually
      // carries, not just what a human reading the YAML would infer.
      taskDescription: formatMilestoneDefinition(s, opts.group),
    }));

    // Computed independently of GroupRunner's own construction (both
    // derive it identically from configPath+groupName -- see
    // groupKey.ts) so the evidenceFactory closure below can build the
    // REAL exchangeDir path before GroupRunner even exists yet.
    const groupKeyForExchangeDir = computeGroupKey(opts.configPath, opts.groupName);
    const exchangeDir = join(groupStateDir(groupKeyForExchangeDir), 'exchange');

    this.runner = new GroupRunner({
      configPath: opts.configPath,
      groupName: opts.groupName,
      repoRoot: opts.group.repo,
      allowDirty: opts.group.allowDirty,
      agentKinds: { builder: opts.group.agents.builder.kind, reviewer: opts.group.agents.reviewer.kind },
      coordinator: opts.coordinator,
      // Completion-plan finding ("do not construct a second production
      // orchestrator over the same journal as a shortcut"): the REAL
      // RealEvidenceCollector is built HERE, inside GroupRunner's own
      // start() (via this factory, called with the real journal/runtime
      // once they exist), so GroupRunner's own single Orchestrator
      // (`this.runner.getOrchestrator()`) is always the one and only
      // authoritative instance this class drives -- no second
      // Orchestrator, no unused placeholder evidence collector.
      evidenceFactory: (journal, runtime) =>
        new RealEvidenceCollector({
          repoRoot: runtime.repoRoot,
          exchangeDir,
          journal,
          // Review finding ("stage acceptance commands... are not wired
          // into execution"): the group-level loop.verification_commands
          // run for EVERY stage; a stage's own acceptance_commands run
          // ADDITIONALLY, only while driving that specific stage.
          verificationCommands: (stageId) => {
            const stage = opts.stageManifest.stages.find((s) => s.id === stageId);
            return [...opts.group.loop.verificationCommands, ...(stage?.acceptanceCommands ?? [])];
          },
          severityThreshold: 'high',
          stageAllowedPaths: (stageId) => opts.stageManifest.stages.find((s) => s.id === stageId)?.paths ?? [],
        }),
      orchestratorOptions: { mode: opts.group.coordinator.mode, maxRounds: opts.group.loop.maxRounds },
      ...(opts.benchmarkStorePath ? { benchmarkStorePath: opts.benchmarkStorePath } : {}),
      ...(opts.coordinatorVersion ? { coordinatorVersion: opts.coordinatorVersion } : {}),
      coordinatorProviderModel: `${opts.group.coordinator.provider}/${opts.group.coordinator.model}`,
      rubricContent: loadRubricContent(opts.group.repo, opts.group.coordinator.rubric),
      // The actual fix for "browser cannot approve and resume": these
      // fire AFTER the control command has already durably recorded the
      // human's decision -- continueRun() re-enters resumeMilestones()
      // for the SAME run, applying it, exactly what used to require a
      // brand new CLI invocation (which was itself impossible, since the
      // daemon that owned the run was already gone).
      onApprove: (runId) => {
        this.continueRun(runId).catch((err) => this.logContinuationError(runId, err));
      },
      onRejectVerdict: (runId) => {
        this.continueRun(runId).catch((err) => this.logContinuationError(runId, err));
      },
      extraCommands: {
        // Kicks off (or, if already in flight, is a harmless no-op --
        // see continueRun's own de-duplication) driving a run. This is
        // what lets `agentflock run` on an ALREADY-running supervisor
        // (started by a separate `agentflock up`) start a run remotely,
        // rather than only ever being able to start one in its own
        // process.
        start_run: async (req) => {
          const { runId } = req as { runId?: unknown };
          if (typeof runId !== 'string' || runId.length === 0) {
            return { ok: false, error: 'start_run requires a non-empty string "runId"' };
          }
          this.continueRun(runId).catch((err) => this.logContinuationError(runId, err));
          return { ok: true, started: true };
        },
        // Abort is a durable run decision, not merely a best-effort
        // Ctrl-C against whichever pane happens to be foreground. Record
        // the intent first, ask both role agents to stop their current
        // work, then settle the run. A concurrently-driving orchestrator
        // observes the same abort flag in its manifest poll/dispatch loop
        // and cannot schedule another turn after this command returns.
        abort_run: async (req) => {
          const { runId, reason } = req as { runId?: unknown; reason?: unknown };
          if (typeof runId !== 'string' || runId.length === 0) {
            return { ok: false, error: 'abort_run requires a non-empty string "runId"' };
          }
          const abortReason = typeof reason === 'string' && reason.length > 0 ? reason : 'human requested run abort';
          const journal = this.runner.getJournal();
          journal.requestRunAbort(runId, abortReason);
          const signalResults = [];
          for (const agent of journal.listAgents()) {
            if (agent.role !== 'builder' && agent.role !== 'reviewer') continue;
            try {
              signalResults.push({ agentId: agent.agentId, result: await this.runner.getRuntime().interrupt(agent.agentId, 'cancel-turn') });
            } catch (err) {
              signalResults.push({ agentId: agent.agentId, error: err instanceof Error ? err.message : String(err) });
            }
          }
          journal.settleRunAborted(runId, abortReason);
          return { ok: true, status: 'aborted', signalResults };
        },
      },
      ...(opts.testOnly ? { testOnly: opts.testOnly } : {}),
    });
  }

  get groupKey(): string {
    return this.runner.groupKey;
  }

  getRunner(): GroupRunner {
    return this.runner;
  }

  getStages(): StageSpec[] {
    return this.stages;
  }

  // TEST/inspection-only: the real Orchestrator this supervisor drives --
  // GroupRunner's OWN single authoritative instance (built with the real
  // evidenceFactory above), never a second one.
  getOrchestratorForTesting() {
    return this.runner.getOrchestrator();
  }

  private logContinuationError(runId: string, err: unknown): void {
    // eslint-disable-next-line no-console
    console.error(`GroupSupervisor: continuing run "${runId}" failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  async start(): Promise<void> {
    await this.runner.start();
    // This process now holds exclusive group ownership, which is the
    // independent proof that any attempt left `running` by the previous
    // owner cannot still be executing. Reconcile those rows before any
    // automatic resume creates a replacement attempt.
    this.runner.getJournal().reconcileInterruptedAttempts();
    const agents = await this.runner.ensureAgents();
    this.stages = this.stages.map((s) => ({ ...s, agents }));

    // Review finding ("...restart/resume"): any run this journal already
    // knows about that never reached its LAST stage's completion is
    // resumed automatically -- not waited on here (a slow/blocked run
    // must not delay start() itself returning), fire-and-forget with the
    // same error logging every other continuation path uses.
    const lastStage = this.stages[this.stages.length - 1];
    if (lastStage) {
      for (const runId of this.runner.getJournal().listAutoResumableRunIds()) {
        if (!this.runner.getJournal().isStageComplete(runId, lastStage.stageId)) {
          this.continueRun(runId).catch((err) => this.logContinuationError(runId, err));
        }
      }
    }
  }

  async stop(): Promise<void> {
    await this.runner.stop();
  }

  // De-duplicated: a second call for a runId already being driven
  // returns the SAME in-flight promise rather than re-entering
  // resumeMilestones concurrently (which would race two calls against
  // the same journal rows -- ensureTurnComplete's idempotence makes that
  // survivable, but there's no reason to ever do it deliberately).
  async continueRun(runId: string): Promise<RunStageResult> {
    const existing = this.inFlight.get(runId);
    if (existing) return existing;
    const promise = this.driveRun(runId).finally(() => this.inFlight.delete(runId));
    this.inFlight.set(runId, promise);
    return promise;
  }

  private async driveRun(runId: string): Promise<RunStageResult> {
    const journal = this.runner.getJournal();
    const admitted = journal.admitRun(runId);
    if (admitted.status === 'completed') return { outcome: 'complete', rounds: 0 };
    if (admitted.status === 'aborted') return { outcome: 'aborted', reason: admitted.terminalReason ?? 'run aborted', rounds: 0 };
    if (admitted.status === 'failed') throw new Error(`run "${runId}" already failed: ${admitted.terminalReason ?? 'no reason recorded'}`);
    if (admitted.abortRequested) {
      journal.settleRunAborted(runId, admitted.terminalReason ?? 'durable abort request reconciled on resume');
      return { outcome: 'aborted', reason: 'durable abort request reconciled on resume', rounds: 0 };
    }

    const attempt = journal.beginRunAttempt(runId);
    const orchestrator = this.runner.getOrchestrator();
    // Review finding ("...cadence... [is] not wired into execution"):
    // applied ONCE, only for a genuinely brand-new run (no turns
    // journaled yet) -- never on a resumed one, so a human's own later
    // `set_cadence` control command is never silently overwritten by the
    // static config value on a later restart/resume.
    const isNewRun = journal.listStageIdsForRun(runId).length === 0;
    if (isNewRun && this.opts.group.control.cadence !== 'milestone') {
      orchestrator.setCadence(runId, this.opts.group.control.cadence);
    }
    try {
      const result = await orchestrator.resumeMilestones(runId, this.stages);
      const stageId = result.gate?.stageId ?? journal.listStageIdsForRun(runId).at(-1) ?? null;
      if (result.outcome === 'complete') {
        journal.finishRunAttempt(runId, attempt.id, 'completed', { stageId });
      } else if (result.outcome === 'pending_approval') {
        journal.finishRunAttempt(runId, attempt.id, 'pending_approval', { stageId });
      } else if (result.outcome === 'aborted') {
        journal.finishRunAttempt(runId, attempt.id, 'aborted', { stageId, reason: result.reason ?? 'durable run abort requested' });
      } else {
        const reason = result.reason ?? 'run requires human reconciliation';
        const ambiguous = /ambiguous|cannot tell|unknown outcome|dispatch_pending/i.test(reason);
        journal.finishRunAttempt(runId, attempt.id, ambiguous ? 'unknown_outcome' : 'waiting_human', { stageId, reason });
      }
      return result;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      journal.finishRunAttempt(runId, attempt.id, 'failed', { reason });
      throw err;
    }
  }
}
