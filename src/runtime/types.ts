import type { Manifest, Nonce } from '../journal/Journal.js';

// Plan §3.1: the ONE neutral interface all herdr access goes through.
// Nothing else in the codebase may shell out to herdr or touch its socket
// -- if herdr ever needs replacing, a second Runtime impl (raw tmux,
// node-pty) is written without touching the orchestrator or coordinator.
// PR1 tests exclusively against FakeRuntime (below); PR2 adds the real
// herdr-backed implementation.

import type { AgentKindConfig } from '../config/types.js';

export type AgentKind = AgentKindConfig;
export type AgentState = 'unknown' | 'working' | 'blocked' | 'idle' | 'done';

export interface AgentHandle {
  agentId: string;
  kind: AgentKind;
}

export interface PromptResult {
  // Whether the runtime confirms herdr accepted the prompt send -- this is
  // the fact journaled as 'dispatched' (plan §2 point 2). It is NOT proof
  // the agent read or acted on it; only the manifest protocol proves that.
  received: boolean;
}

export interface NonceStatus {
  // Live reconciliation primitive (plan §2 point 4): on restart, a turn
  // stuck at dispatch_pending with no journaled 'dispatched' confirmation
  // must be resolved by asking the runtime directly whether the prompt
  // actually landed, rather than guessing or blindly resending.
  promptReceived: boolean;
  manifest: Manifest | null;
  // Raw bytes as they exist on "disk" (the runtime's own record) -- the
  // orchestrator hashes these itself and compares against
  // manifest.content_hash. Never precomputed/shared with the manifest's
  // own hash field; that would just be the self-comparison bug S0 caught
  // twice (artifact-hash check, killTier's pgid check) reappearing here.
  artifactBytes: Buffer | null;
}

export type InterruptTier = 'steer' | 'cancel-turn' | 'kill';

export interface InterruptResult {
  tier: InterruptTier;
  escalated: boolean;
  reason?: string;
}

export interface SpawnAgentOptions {
  pane?: string;
  // Test-only, HerdrRuntime-specific: skip attempting a REAL interactive
  // agent (herdr agent start) even if one is available on PATH, and go
  // straight to the plain-pane stand-in. Other Runtime implementations
  // (FakeRuntime) ignore it. Exists because a live agent CLI being
  // genuinely installed and startable (as it is in this development
  // environment) is not the same thing as it being safe/in-scope for an
  // automated test to dispatch autonomous prompts to -- tests that only
  // need real herdr PANE mechanics (not a real LLM behind them) opt into
  // the stand-in explicitly rather than relying on "no agent CLI is
  // installed" to fall back to it implicitly.
  forceStandInForTesting?: boolean;
}

export interface Runtime {
  spawnAgent(kind: AgentKind, opts: SpawnAgentOptions): Promise<AgentHandle>;
  prompt(agentId: string, text: string, nonce: Nonce): Promise<PromptResult>;
  waitState(agentId: string, until: AgentState, timeoutMs: number): Promise<AgentState>;
  readOutput(agentId: string): Promise<string>; // debug/tail only, never load-bearing (plan §0)
  interrupt(agentId: string, tier: InterruptTier): Promise<InterruptResult>;
  checkNonceStatus(nonce: Nonce): Promise<NonceStatus>;
}
