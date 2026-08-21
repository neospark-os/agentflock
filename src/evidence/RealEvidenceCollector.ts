import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Journal } from '../journal/Journal.js';
import { artifactPathFor, manifestExists } from '../artifact/publish.js';
import { pathIsExcluded, DEFAULT_EGRESS_POLICY, type EgressPolicy } from '../security/egress.js';
import { SEVERITY_ORDER } from './types.js';
import type { EvidenceCollector, StageEvidence, Finding, FileDiff, VerificationResult, Severity } from './types.js';

const execFileAsync = promisify(execFile);

const VALID_SEVERITIES = new Set<string>(Object.keys(SEVERITY_ORDER));
const VALID_STATUSES = new Set(['open', 'resolved']);

export interface VerificationCommand {
  command: string;
  args: string[];
}

export interface RealEvidenceCollectorOptions {
  repoRoot: string;
  exchangeDir: string;
  journal: Journal;
  // Review finding ("stage acceptance commands... are not wired into
  // execution"): a plain array applied the SAME commands to every stage,
  // with no way to run stage A's own acceptance_commands only while
  // driving stage A -- a per-stage function (mirroring
  // stageAllowedPaths's existing shape immediately below) lets a caller
  // combine group-level `loop.verification_commands` with a specific
  // stage's own `acceptance_commands`, or return different commands per
  // stage entirely. A plain array is still accepted for every existing
  // caller that doesn't need per-stage differentiation -- applied
  // identically regardless of stageId, the exact prior behavior.
  verificationCommands: VerificationCommand[] | ((stageId: string) => VerificationCommand[]);
  severityThreshold: Severity;
  // Per-stage scope allowlist -- plan §3.7's `paths` field on a stage
  // manifest entry. A function rather than a static map so a caller isn't
  // forced to know every stageId up front.
  stageAllowedPaths: (stageId: string) => string[];
  egressPolicy?: EgressPolicy;
  // Review finding ("verification commands need bounded timeouts and
  // output limits"): an orchestrator-run command a builder/reviewer turn
  // triggers (e.g. a test suite) is not trusted to terminate or to bound
  // its own output -- a hung process would otherwise block this stage's
  // evidence collection, and by extension the whole daemon, indefinitely.
  // Applied identically to every configured command; defaults are
  // deliberately generous (this gates against a genuinely hung process,
  // not a slow-but-legitimate one) rather than tuned per-command.
  verificationTimeoutMs?: number;
  verificationMaxOutputBytes?: number;
}

const DEFAULT_VERIFICATION_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_VERIFICATION_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

// Reviewer-authored structured findings, per plan §3.3's example shape --
// this IS the reviewer's published artifact content (parsed as JSON), not
// a separate sidecar file: the artifact/manifest protocol already gives
// every turn exactly one authoritative published output, so the
// reviewer's "structured findings sidecar" reuses that same channel
// rather than inventing a second one a real agent would also have to
// remember to write.
interface ReviewerArtifact {
  decision: 'CLEAN' | 'needs_changes';
  findings: Array<{ severity: Severity; file: string; line: number; rule: string; message?: string; status?: 'open' | 'resolved' }>;
}

// Review finding ("reviewer artifact validation checks only decision and
// findings being an array"): the previous check let a malformed FINDING --
// an invalid severity string, a missing/non-string file, a non-integer
// line, a missing rule, an invalid status -- straight through to the
// mechanical candidate_clean predicate. computeCandidateClean trusts
// f.severity/f.status as already-valid enum values (it indexes
// SEVERITY_ORDER and compares against 'open' directly); an attacker- or
// bug-controlled reviewer artifact with e.g. severity: "harmless" would
// have SEVERITY_ORDER['harmless'] evaluate to `undefined`, and
// `undefined >= thresholdRank` is always false -- silently defeating the
// severity gate entirely instead of throwing or failing closed. Every
// field of every finding is now validated against its actual domain;
// ANY single malformed finding fails the WHOLE artifact closed (treated
// as unparseable), not just that one finding, since a reviewer that got
// one finding's shape wrong cannot be trusted to have gotten the rest
// right either.
function isValidFinding(f: unknown): f is ReviewerArtifact['findings'][number] {
  if (!f || typeof f !== 'object') return false;
  const r = f as Record<string, unknown>;
  if (typeof r.severity !== 'string' || !VALID_SEVERITIES.has(r.severity)) return false;
  if (typeof r.file !== 'string' || r.file.length === 0) return false;
  if (typeof r.line !== 'number' || !Number.isInteger(r.line) || r.line < 1) return false;
  if (typeof r.rule !== 'string' || r.rule.length === 0) return false;
  if (r.status !== undefined && !VALID_STATUSES.has(r.status as string)) return false;
  if (r.message !== undefined && typeof r.message !== 'string') return false;
  return true;
}

// Finds the FIRST balanced `{...}` substring in `raw` (brace-depth
// tracking that understands JSON string literals, so a `{`/`}` inside a
// quoted string never miscounts) -- a real agent's actual output is
// realistically going to include prose, markdown fences, or (for the
// plain-pane stand-in path -- see this file's own reviewerMutatedTree
// doc) a trailing nonce envelope AFTER the JSON, none of which a strict
// whole-string `JSON.parse` can tolerate. This does not weaken anything
// security-relevant: the surrounding text is never interpreted as
// instructions or executed, only ignored while looking for the one JSON
// object a structured reviewer response is supposed to contain. Returns
// null if no balanced object is found at all.
function extractFirstJsonObjectSubstring(raw: string): string | null {
  const start = raw.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return raw.slice(start, i + 1);
    }
  }
  return null; // never closed -- not a real object, fail closed below
}

function parseReviewerArtifact(raw: string): ReviewerArtifact {
  const candidate = extractFirstJsonObjectSubstring(raw);
  if (candidate) {
    try {
      const parsed = JSON.parse(candidate);
      if (
        parsed &&
        (parsed.decision === 'CLEAN' || parsed.decision === 'needs_changes') &&
        Array.isArray(parsed.findings) &&
        parsed.findings.every(isValidFinding)
      ) {
        return parsed as ReviewerArtifact;
      }
    } catch {
      /* fall through to the safe default below */
    }
  }
  // Never optimistically trust unparseable/malformed reviewer output as
  // CLEAN -- the whole point of a structured sidecar is not taking an
  // agent's word for it; unparseable (or partially-malformed) output is
  // treated exactly like an explicit needs_changes with nothing to act
  // on -- fail closed, not "best-effort accept what parses."
  return { decision: 'needs_changes', findings: [] };
}

// Real evidence collection (plan §3.3): git diff, orchestrator-run
// verification commands with real exit codes, and the reviewer's
// structured findings -- gathered by the orchestrator itself, never
// trusting agent-written prose. This is what candidate_clean's mechanical
// predicate (Orchestrator.computeCandidateClean) actually gets judged
// against once a real coordinator/reviewer pair is running instead of
// FakeEvidenceCollector's canned fixtures.
export class RealEvidenceCollector implements EvidenceCollector {
  private egressPolicy: EgressPolicy;
  // In-memory snapshot of each changed path's CONTENT hash as of the last
  // snapshotBeforeReviewer call, per (runId, stageId) -- deliberately NOT
  // persisted: losing it across a crash means collect() falls back to the
  // fail-closed default (reviewerMutatedTree = true, see below) rather
  // than guessing, which is the same "ambiguous -> assume the less
  // permissive answer" discipline the rest of this codebase already uses
  // for crash reconciliation.
  //
  // Review finding ("reviewer same-file mutations are invisible"): a
  // Set<string> of PATHS only detects a reviewer touching a file the
  // builder had NOT already changed -- a reviewer editing a file the
  // builder already modified (already a member of the snapshot's path
  // set) was invisible, since membership alone can't distinguish "still
  // exactly what the builder left" from "the reviewer further edited
  // this." A Map of path -> content hash lets collect() detect BOTH a
  // brand new path AND a content change on an already-known one.
  private reviewerSnapshots = new Map<string, Map<string, string>>();

  constructor(private opts: RealEvidenceCollectorOptions) {
    this.egressPolicy = opts.egressPolicy ?? DEFAULT_EGRESS_POLICY;
  }

  private key(runId: string, stageId: string): string {
    // Review finding: this used to interpolate a LITERAL NUL byte between
    // runId and stageId -- invisible in most editors/diffs but real in
    // the file's actual bytes, which is exactly why `git`/`file` reported
    // this source file itself as binary rather than text. A plain,
    // visible separator that can never appear inside a runId/stageId's
    // own safeSegment-sanitized character set (see src/artifact/publish.ts)
    // is used instead.
    return `${runId}:${stageId}`;
  }

  // Content hash of a path's CURRENT state in the working tree -- absence
  // (deleted, or never existed) is a distinct sentinel string that can
  // never collide with a real sha256 hex digest, so "the file used to
  // exist and now doesn't" is itself detected as a mutation, not silently
  // treated as "nothing to compare, must be unchanged."
  private hashFileContent(path: string): string {
    try {
      return createHash('sha256').update(readFileSync(join(this.opts.repoRoot, path))).digest('hex');
    } catch {
      return '<absent>';
    }
  }

  async snapshotBeforeReviewer(runId: string, stageId: string): Promise<void> {
    const files = await this.changedFiles();
    const hashes = new Map<string, string>();
    for (const f of files) hashes.set(f, this.hashFileContent(f));
    this.reviewerSnapshots.set(this.key(runId, stageId), hashes);
  }

  // `git diff --name-only HEAD` only reports TRACKED files -- a brand new
  // file an agent creates is untracked and invisible to it entirely,
  // which would silently drop exactly the kind of change a builder's
  // turn is most likely to make. `git status --porcelain` (the same
  // primitive src/security/dirtyTreeGuard.ts already uses) sees staged,
  // unstaged, AND untracked changes -- porcelain's status codes occupy
  // the first two columns, the path starts at column 4.
  private async changedFiles(): Promise<string[]> {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd: this.opts.repoRoot });
    return stdout
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0)
      .map((line) => line.slice(3).trim());
  }

  private async isUntracked(path: string): Promise<boolean> {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--', path], { cwd: this.opts.repoRoot });
    return stdout.startsWith('??');
  }

  private async diffForFile(path: string): Promise<string> {
    if (await this.isUntracked(path)) {
      // `git diff HEAD` never shows an untracked file at all (it isn't in
      // HEAD or the index) -- `--no-index` against /dev/null produces a
      // normal unified diff representing "every line is new" without
      // touching the index (no `git add` side effect during evidence
      // collection). `--no-index` exits 1 when it finds a difference
      // (the expected, successful case here, same convention as `diff -u`)
      // -- only a genuinely unexpected exit code should surface as an
      // error.
      try {
        const { stdout } = await execFileAsync('git', ['diff', '--no-index', '--', '/dev/null', path], { cwd: this.opts.repoRoot });
        return stdout;
      } catch (err) {
        const e = err as { code?: number; stdout?: string };
        if (e.code === 1 && typeof e.stdout === 'string') return e.stdout;
        throw err;
      }
    }
    const { stdout } = await execFileAsync('git', ['diff', 'HEAD', '--', path], { cwd: this.opts.repoRoot });
    return stdout;
  }

  private async runVerificationCommands(stageId: string): Promise<VerificationResult[]> {
    const timeout = this.opts.verificationTimeoutMs ?? DEFAULT_VERIFICATION_TIMEOUT_MS;
    const maxBuffer = this.opts.verificationMaxOutputBytes ?? DEFAULT_VERIFICATION_MAX_OUTPUT_BYTES;
    const commands = typeof this.opts.verificationCommands === 'function' ? this.opts.verificationCommands(stageId) : this.opts.verificationCommands;
    const results: VerificationResult[] = [];
    for (const vc of commands) {
      try {
        const { stdout, stderr } = await execFileAsync(vc.command, vc.args, { cwd: this.opts.repoRoot, timeout, maxBuffer });
        results.push({ command: vc.command, args: vc.args, exitCode: 0, output: `${stdout}${stderr}` });
      } catch (err) {
        const e = err as { code?: number; signal?: string; killed?: boolean; stdout?: string; stderr?: string };
        // `execFile`'s own `timeout` option kills the process on expiry and
        // reports it via `killed`/`signal`, not a numeric exit code -- and
        // exceeding `maxBuffer` throws an ERR_CHILD_PROCESS_STDIO_MAXBUFFER
        // whose `.code` is that STRING, not a process exit code either.
        // Both must read as a distinct, honest "did not complete cleanly"
        // outcome (exitCode 124, the same convention the `timeout(1)`
        // coreutil uses) -- not silently coerced to the generic exitCode 1
        // fallback below, which would make a genuinely hung/runaway
        // verification command indistinguishable from an ordinary test
        // failure in the evidence a coordinator/human later reads.
        const timedOutOrOverflowed = e.killed === true || e.signal != null || (e as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
        results.push({
          command: vc.command,
          args: vc.args,
          exitCode: timedOutOrOverflowed ? 124 : typeof e.code === 'number' ? e.code : 1,
          output: timedOutOrOverflowed
            ? `${e.stdout ?? ''}${e.stderr ?? ''}\n[verification command did not complete normally within ${timeout}ms / ${maxBuffer} bytes -- terminated]`
            : `${e.stdout ?? ''}${e.stderr ?? ''}`,
        });
      }
    }
    return results;
  }

  async collect(runId: string, stageId: string): Promise<StageEvidence> {
    const round = this.opts.journal.highestRoundForStage(runId, stageId);
    const pathsTouched = await this.changedFiles();

    const fileDiffs: FileDiff[] = [];
    for (const path of pathsTouched) {
      const excluded = pathIsExcluded(path, this.egressPolicy.excludedPathGlobs);
      fileDiffs.push({
        path,
        excluded,
        diff: excluded ? `[excluded: "${path}" matches an egress-excluded path pattern -- content withheld]` : await this.diffForFile(path),
      });
    }

    const verificationResults = await this.runVerificationCommands(stageId);
    const verificationExitCodes = verificationResults.map((r) => r.exitCode);
    this.opts.journal.recordVerificationFinished(runId, stageId, round, verificationExitCodes);

    const reviewerNonce = { runId, stageId, turnId: `round-${round}`, role: 'reviewer' as const };
    let reviewerDecision: 'CLEAN' | 'needs_changes' = 'needs_changes';
    let findings: Finding[] = [];
    if (round > 0 && manifestExists(this.opts.exchangeDir, reviewerNonce)) {
      const raw = readFileSync(artifactPathFor(this.opts.exchangeDir, reviewerNonce), 'utf8');
      const parsed = parseReviewerArtifact(raw);
      reviewerDecision = parsed.decision;
      findings = parsed.findings.map((f) => {
        const row = this.opts.journal.matchOrCreateFinding(runId, stageId, round, {
          file: f.file,
          line: f.line,
          rule: f.rule,
          severity: f.severity,
          status: f.status ?? 'open',
        });
        return {
          id: row.findingId,
          severity: row.severity as Severity,
          status: row.status,
          file: row.file,
          line: row.line,
          rule: row.rule,
          ...(f.message !== undefined ? { message: f.message } : {}),
        };
      });
    }

    // Fail-closed default: no snapshot recorded (never called, or lost
    // across a restart) means "cannot tell" -- treated as mutated rather
    // than assumed innocent, consistent with every other ambiguous-crash
    // default in this codebase (never let an inability to verify pass as
    // a clean result). Beyond that: a NEW path not in the snapshot at all
    // is a mutation, same as before -- but now ALSO a path that WAS in the
    // snapshot whose CONTENT has since changed (the reviewer editing a
    // file the builder already touched, invisible to a path-membership-only
    // check -- see the review finding on `reviewerSnapshots`'s own doc).
    const snapshot = this.reviewerSnapshots.get(this.key(runId, stageId));
    let reviewerMutatedTree = !snapshot;
    if (snapshot) {
      for (const p of pathsTouched) {
        if (!snapshot.has(p) || this.hashFileContent(p) !== snapshot.get(p)) {
          reviewerMutatedTree = true;
          break;
        }
      }
    }

    return {
      reviewerDecision,
      verificationExitCodes,
      findings,
      severityThreshold: this.opts.severityThreshold,
      pathsTouched,
      allowedPaths: this.opts.stageAllowedPaths(stageId),
      reviewerMutatedTree,
      fileDiffs,
      verificationResults,
    };
  }
}
