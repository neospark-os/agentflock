import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/journal/Journal.js';
import { RealEvidenceCollector } from '../src/evidence/RealEvidenceCollector.js';
import { publishTurn } from '../src/artifact/publish.js';

const execFileAsync = promisify(execFile);

async function initRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init', '-q'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  writeFileSync(join(dir, 'README.md'), 'init\n');
  await execFileAsync('git', ['add', '.'], { cwd: dir });
  await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

async function setup() {
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-evidence-repo-'));
  const exchangeDir = mkdtempSync(join(tmpdir(), 'af-evidence-exchange-'));
  const dbDir = mkdtempSync(join(tmpdir(), 'af-evidence-db-'));
  const journal = new Journal(join(dbDir, 'run.db'));
  await initRepo(repoRoot);
  return { repoRoot, exchangeDir, dbDir, journal };
}

function teardown(s: Awaited<ReturnType<typeof setup>>): void {
  s.journal.close();
  rmSync(s.repoRoot, { recursive: true, force: true });
  rmSync(s.exchangeDir, { recursive: true, force: true });
  rmSync(s.dbDir, { recursive: true, force: true });
}

// Seeds a fake round-1 reviewer turn as manifest_accepted so
// highestRoundForStage sees round 1 and collect() reads a reviewer
// artifact -- lower-level than driving a full Orchestrator round, since
// this file is unit-testing RealEvidenceCollector specifically.
function seedReviewerTurn(journal: Journal, runId: string, stageId: string, exchangeDir: string, reviewerArtifactJson: string): void {
  const nonce = { runId, stageId, turnId: 'round-1', role: 'reviewer' as const };
  journal.createDispatchPending(nonce, 'review please');
  journal.markDispatched(nonce);
  const published = publishTurn(exchangeDir, nonce, reviewerArtifactJson);
  journal.acceptManifest(nonce, published.manifest, published.contentHash);
}

test('RealEvidenceCollector: pathsTouched reflects the real git diff against HEAD', async () => {
  const s = await setup();
  try {
    writeFileSync(join(s.repoRoot, 'src.ts'), 'changed\n');
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: [],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    const evidence = await collector.collect('run-1', 'A');
    assert.deepEqual(evidence.pathsTouched, ['src.ts']);
    assert.equal(evidence.fileDiffs?.[0]?.excluded, false);
    assert.match(evidence.fileDiffs?.[0]?.diff ?? '', /changed/);
  } finally {
    teardown(s);
  }
});

test('RealEvidenceCollector: an excluded path\'s diff content is withheld, not just the file list', async () => {
  const s = await setup();
  try {
    writeFileSync(join(s.repoRoot, '.env'), 'SECRET=abc123\n');
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: [],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    const evidence = await collector.collect('run-1', 'A');
    assert.deepEqual(evidence.pathsTouched, ['.env'], 'the file is still listed for scope-checking purposes');
    const diff = evidence.fileDiffs?.find((d) => d.path === '.env');
    assert.equal(diff?.excluded, true);
    assert.ok(!diff?.diff.includes('abc123'), 'excluded content never reaches the evidence bundle at all, not just redacted later');
  } finally {
    teardown(s);
  }
});

test('RealEvidenceCollector: verification commands run for real, with real exit codes and captured output', async () => {
  const s = await setup();
  try {
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: [
        { command: 'node', args: ['-e', 'console.log("ok"); process.exit(0)'] },
        { command: 'node', args: ['-e', 'console.error("boom"); process.exit(1)'] },
      ],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    const evidence = await collector.collect('run-1', 'A');
    assert.deepEqual(evidence.verificationExitCodes, [0, 1]);
    assert.match(evidence.verificationResults?.[0]?.output ?? '', /ok/);
    assert.match(evidence.verificationResults?.[1]?.output ?? '', /boom/);
    const event = s.journal.getLifecycleEvents('run-1').find((row) => row.eventType === 'verification_finished');
    assert.deepEqual(event?.detail, { roundIndex: 0, exitCodes: [0, 1], passed: false });
  } finally {
    teardown(s);
  }
});

test('RealEvidenceCollector: reviewer decision and findings come from the reviewer\'s ACTUAL published artifact, with orchestrator-assigned ids', async () => {
  const s = await setup();
  try {
    seedReviewerTurn(
      s.journal,
      'run-1',
      'A',
      s.exchangeDir,
      JSON.stringify({
        decision: 'needs_changes',
        findings: [{ severity: 'high', file: 'src/x.ts', line: 42, rule: 'unhandled-error', message: 'no catch block' }],
      })
    );
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: [],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    const evidence = await collector.collect('run-1', 'A');
    assert.equal(evidence.reviewerDecision, 'needs_changes');
    assert.equal(evidence.findings.length, 1);
    assert.equal(evidence.findings[0]?.id, 'F-01');
    assert.equal(evidence.findings[0]?.file, 'src/x.ts');
  } finally {
    teardown(s);
  }
});

test('RealEvidenceCollector: a malformed/unparseable reviewer artifact is treated as needs_changes, never optimistically CLEAN', async () => {
  const s = await setup();
  try {
    seedReviewerTurn(s.journal, 'run-1', 'A', s.exchangeDir, 'not json at all, just prose claiming everything looks great');
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: [],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    const evidence = await collector.collect('run-1', 'A');
    assert.equal(evidence.reviewerDecision, 'needs_changes');
    assert.deepEqual(evidence.findings, []);
  } finally {
    teardown(s);
  }
});

// Completion-plan finding: the plain-pane stand-in path echoes back its
// own FULL PROMPT (task body + nonce envelope, by design -- see
// Orchestrator's composeEnvelope/assemblePrompt doc) as the reviewer's
// "artifact" -- meaning a real reviewer JSON payload will always have a
// trailing envelope after it, which strict whole-string JSON.parse can
// never tolerate. This proves the fix: the FIRST balanced JSON object is
// extracted and parsed, trailing (or leading) non-JSON content ignored.
test('RealEvidenceCollector: a JSON object followed by trailing non-JSON content (e.g. a nonce envelope) still parses -- the first balanced object is extracted', async () => {
  const s = await setup();
  try {
    seedReviewerTurn(
      s.journal,
      'run-1',
      'A',
      s.exchangeDir,
      `${JSON.stringify({ decision: 'CLEAN', findings: [] })}\nnonce: {"runId":"run-1","stageId":"A","turnId":"round-1","role":"reviewer"}\n[reviewer turn]`
    );
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: [],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    const evidence = await collector.collect('run-1', 'A');
    assert.equal(evidence.reviewerDecision, 'CLEAN');
  } finally {
    teardown(s);
  }
});

test('RealEvidenceCollector: prose with no JSON object anywhere still fails closed to needs_changes', async () => {
  const s = await setup();
  try {
    seedReviewerTurn(s.journal, 'run-1', 'A', s.exchangeDir, 'everything looks great, no issues found, all clear!');
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: [],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    const evidence = await collector.collect('run-1', 'A');
    assert.equal(evidence.reviewerDecision, 'needs_changes');
  } finally {
    teardown(s);
  }
});

test('RealEvidenceCollector: reviewerMutatedTree is false when only the builder\'s (pre-snapshot) changes exist', async () => {
  const s = await setup();
  try {
    writeFileSync(join(s.repoRoot, 'builder-change.ts'), 'builder wrote this\n');
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: [],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    await collector.snapshotBeforeReviewer('run-1', 'A');
    const evidence = await collector.collect('run-1', 'A');
    assert.equal(evidence.reviewerMutatedTree, false);
  } finally {
    teardown(s);
  }
});

test('RealEvidenceCollector: reviewerMutatedTree is true when a NEW file changes after the snapshot -- the reviewer\'s own turn introduced it', async () => {
  const s = await setup();
  try {
    writeFileSync(join(s.repoRoot, 'builder-change.ts'), 'builder wrote this\n');
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: [],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    await collector.snapshotBeforeReviewer('run-1', 'A');
    // Simulates the reviewer's own turn editing a file it was only
    // supposed to report on.
    writeFileSync(join(s.repoRoot, 'reviewer-should-not-touch.ts'), 'reviewer wrote this\n');
    const evidence = await collector.collect('run-1', 'A');
    assert.equal(evidence.reviewerMutatedTree, true);
  } finally {
    teardown(s);
  }
});

test('RealEvidenceCollector: reviewerMutatedTree is true when the reviewer edits a file the BUILDER already changed -- same path, different content', async () => {
  const s = await setup();
  try {
    writeFileSync(join(s.repoRoot, 'shared.ts'), 'builder version\n');
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: [],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    await collector.snapshotBeforeReviewer('run-1', 'A');
    // The reviewer further edits the SAME file the builder already
    // touched -- still a member of the snapshot's path set, which a
    // path-membership-only check (the pre-fix bug) would miss entirely.
    writeFileSync(join(s.repoRoot, 'shared.ts'), 'reviewer overwrote this\n');
    const evidence = await collector.collect('run-1', 'A');
    assert.equal(evidence.reviewerMutatedTree, true, 'content-hash comparison catches a same-path mutation a path-set check would miss');
  } finally {
    teardown(s);
  }
});

test('RealEvidenceCollector: a reviewer artifact with an invalid finding field (bad severity) is rejected wholesale, not partially trusted', async () => {
  const s = await setup();
  try {
    seedReviewerTurn(
      s.journal,
      'run-1',
      'A',
      s.exchangeDir,
      JSON.stringify({
        decision: 'CLEAN',
        findings: [{ severity: 'harmless', file: 'src/x.ts', line: 1, rule: 'r' }],
      })
    );
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: [],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    const evidence = await collector.collect('run-1', 'A');
    // An invalid severity must never silently defeat the severity gate
    // (SEVERITY_ORDER['harmless'] is undefined, and `undefined >= n` is
    // always false) -- the whole artifact fails closed to needs_changes.
    assert.equal(evidence.reviewerDecision, 'needs_changes');
    assert.deepEqual(evidence.findings, []);
  } finally {
    teardown(s);
  }
});

test('RealEvidenceCollector: a reviewer artifact with a non-integer line number is rejected, not coerced', async () => {
  const s = await setup();
  try {
    seedReviewerTurn(
      s.journal,
      'run-1',
      'A',
      s.exchangeDir,
      JSON.stringify({ decision: 'needs_changes', findings: [{ severity: 'high', file: 'src/x.ts', line: 1.5, rule: 'r' }] })
    );
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: [],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    const evidence = await collector.collect('run-1', 'A');
    assert.deepEqual(evidence.findings, []);
  } finally {
    teardown(s);
  }
});

test('RealEvidenceCollector: a hung verification command is terminated at the configured timeout, reported as exitCode 124, not left to block forever', async () => {
  const s = await setup();
  try {
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: [{ command: 'node', args: ['-e', 'setTimeout(() => {}, 60000)'] }],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
      verificationTimeoutMs: 200,
    });
    const evidence = await collector.collect('run-1', 'A');
    assert.equal(evidence.verificationExitCodes[0], 124, 'a timed-out command is reported distinctly, not conflated with an ordinary failure');
    assert.match(evidence.verificationResults?.[0]?.output ?? '', /did not complete normally/);
  } finally {
    teardown(s);
  }
});

test('RealEvidenceCollector: reviewerMutatedTree fails CLOSED (true) when no snapshot was ever taken, rather than assuming innocence', async () => {
  const s = await setup();
  try {
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: [],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    const evidence = await collector.collect('run-1', 'A');
    assert.equal(evidence.reviewerMutatedTree, true, 'no snapshot to compare against -- ambiguity resolves to the less permissive answer');
  } finally {
    teardown(s);
  }
});

// Review finding ("stage acceptance commands... are not wired into
// execution"): verificationCommands can now be a per-stage FUNCTION, not
// just one static array applied identically to every stage -- proves
// stage A gets ONLY its own configured command, not stage B's.
test('RealEvidenceCollector: verificationCommands as a per-stage function runs ONLY that stage\'s own configured commands', async () => {
  const s = await setup();
  try {
    const collector = new RealEvidenceCollector({
      repoRoot: s.repoRoot,
      exchangeDir: s.exchangeDir,
      journal: s.journal,
      verificationCommands: (stageId) =>
        stageId === 'A'
          ? [{ command: 'node', args: ['-e', 'console.log("stage-A-ran"); process.exit(0)'] }]
          : [{ command: 'node', args: ['-e', 'console.log("stage-B-ran"); process.exit(0)'] }],
      severityThreshold: 'high',
      stageAllowedPaths: () => ['**'],
    });
    const evidenceA = await collector.collect('run-1', 'A');
    assert.match(evidenceA.verificationResults?.[0]?.output ?? '', /stage-A-ran/);

    const evidenceB = await collector.collect('run-1', 'B');
    assert.match(evidenceB.verificationResults?.[0]?.output ?? '', /stage-B-ran/);
  } finally {
    teardown(s);
  }
});
