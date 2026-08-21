import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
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
import { publishTurn, artifactPathFor, manifestPathFor, manifestExists } from '../artifact/publish.js';

function nonceKey(n: Nonce): string {
  return `${n.runId}::${n.stageId}::${n.turnId}::${n.role}`;
}

interface Receipts {
  promptReceived: Record<string, boolean>;
  promptCallCount: number;
}

// Deterministic Runtime double for PR1's engine tests -- no real
// herdr/agent involved, but NOT purely in-memory either. Two things a real
// Runtime must get right are made genuinely real here, not simulated:
//
// 1. Artifacts and manifests are real files on disk, written via the same
//    temp-write-then-rename protocol production code uses
//    (src/artifact/publish.ts) -- checkNonceStatus reads them back off
//    disk, it does not consult an in-memory cache of "what was written."
// 2. State is persisted to a small JSON sidecar (receipts.json) in the
//    SAME directory, not held only in this object's fields. That's what
//    lets a real SIGKILL crash test work: a FakeRuntime constructed in a
//    child process that gets killed, and a second FakeRuntime constructed
//    in the parent pointed at the same directory afterward, see the SAME
//    state -- mirroring how real herdr panes survive an agentflockd crash
//    even though the in-process Runtime object doesn't.
//    (test/orchestrator.sigkill-crash.test.ts is what actually exercises
//    this cross-process property; in-process tests just get a tmpdir per
//    FakeRuntime instance and never need to think about the sidecar.)
export class FakeRuntime implements Runtime {
  private agentCounter = 0;
  private receiptsPath: string;

  // Test control: simulate the runtime confirming prompt receipt or not,
  // independent of whether the "crash" happens before that confirmation
  // is journaled.
  private promptReceiptOverride: boolean | null = null;

  setPromptReceiptOverride(value: boolean | null): void {
    this.promptReceiptOverride = value;
  }

  // When true (the default), a successfully-received prompt immediately
  // produces a manifest for that nonce -- convenient for orchestrator-level
  // tests that only care about state-machine transitions, not manifest
  // timing. Crash-resume tests, which need precise control over exactly
  // when (or whether) a manifest appears relative to a simulated crash,
  // turn this off and call writeManifest explicitly.
  autoRespondManifests = true;

  constructor(private baseDir: string) {
    mkdirSync(baseDir, { recursive: true });
    this.receiptsPath = join(baseDir, 'receipts.json');
    if (!existsSync(this.receiptsPath)) {
      this.saveReceipts({ promptReceived: {}, promptCallCount: 0 });
    }
  }

  private loadReceipts(): Receipts {
    return JSON.parse(readFileSync(this.receiptsPath, 'utf8')) as Receipts;
  }
  private saveReceipts(r: Receipts): void {
    // Same atomic-rename discipline as artifact publication -- a reader
    // (including a fresh FakeRuntime in another process) must never
    // observe a half-written receipts.json.
    const tmp = `${this.receiptsPath}.tmp-${process.pid}-${Date.now()}-${Math.random()}`;
    writeFileSync(tmp, JSON.stringify(r));
    renameSync(tmp, this.receiptsPath);
  }

  // Test-visible so crash tests can assert recover() never triggers an
  // automatic duplicate dispatch (plan §2 point 5). Reads fresh from disk
  // every call so it reflects writes made by OTHER processes too.
  get promptCallCount(): number {
    return this.loadReceipts().promptCallCount;
  }

  async spawnAgent(kind: AgentKind, _opts: SpawnAgentOptions): Promise<AgentHandle> {
    this.agentCounter += 1;
    return { agentId: `${kind}-${this.agentCounter}`, kind };
  }

  async prompt(_agentId: string, _text: string, nonce: Nonce): Promise<PromptResult> {
    const receipts = this.loadReceipts();
    receipts.promptCallCount += 1;
    const received = this.promptReceiptOverride ?? true;
    if (received) {
      receipts.promptReceived[nonceKey(nonce)] = true;
    }
    this.saveReceipts(receipts);
    if (received && this.autoRespondManifests) {
      this.writeManifest(nonce, `auto-generated artifact for ${nonceKey(nonce)}`);
    }
    return { received };
  }

  async waitState(_agentId: string, until: AgentState, _timeoutMs: number): Promise<AgentState> {
    return until;
  }

  async readOutput(_agentId: string): Promise<string> {
    return '';
  }

  async interrupt(_agentId: string, tier: InterruptTier): Promise<InterruptResult> {
    return { tier, escalated: false };
  }

  async checkNonceStatus(nonce: Nonce): Promise<NonceStatus> {
    const receipts = this.loadReceipts();
    const promptReceived = !!receipts.promptReceived[nonceKey(nonce)];
    if (!manifestExists(this.baseDir, nonce)) {
      return { promptReceived, manifest: null, artifactBytes: null };
    }
    const manifest = JSON.parse(readFileSync(manifestPathFor(this.baseDir, nonce), 'utf8'));
    const artifactBytes = readFileSync(artifactPathFor(this.baseDir, nonce));
    return { promptReceived, manifest, artifactBytes };
  }

  // Test helper standing in for "the agent finished its turn and the
  // manifest landed via herdr's atomic temp-write-then-rename" (plan §2)
  // -- now backed by REAL files via src/artifact/publish.ts, not an
  // in-memory object. `declaredHash`, when given, overrides the manifest's
  // content_hash field to something wrong, for tests that need to exercise
  // the mismatch/corruption rejection path.
  writeManifest(nonce: Nonce, artifactContent: string, declaredHash?: string): { manifest: unknown } {
    const published = publishTurn(this.baseDir, nonce, artifactContent);
    if (declaredHash !== undefined && declaredHash !== published.contentHash) {
      const corrupted = { ...published.manifest, content_hash: declaredHash };
      writeFileSync(manifestPathFor(this.baseDir, nonce), JSON.stringify(corrupted));
      return { manifest: corrupted };
    }
    // Mark receipt too -- writeManifest is sometimes called directly by a
    // test (or a resuming parent process) standing in for "the agent
    // finished while nobody was watching," without prompt() ever having
    // run in THIS process.
    const receipts = this.loadReceipts();
    receipts.promptReceived[nonceKey(nonce)] = true;
    this.saveReceipts(receipts);
    return { manifest: published.manifest };
  }
}
