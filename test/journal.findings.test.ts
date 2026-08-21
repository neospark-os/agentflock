import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/journal/Journal.js';

function withJournal(fn: (journal: Journal, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'af-findings-'));
  const journal = new Journal(join(dir, 'run.db'));
  try {
    fn(journal, dir);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('matchOrCreateFinding: a brand new finding gets a fresh orchestrator-assigned id', () => {
  withJournal((journal) => {
    const row = journal.matchOrCreateFinding('run-1', 'A', 1, { file: 'src/x.ts', line: 10, rule: 'unhandled-error', severity: 'high', status: 'open' });
    assert.equal(row.findingId, 'F-01');
    assert.equal(row.firstRound, 1);
    assert.equal(row.lastRound, 1);
  });
});

test('matchOrCreateFinding: the SAME finding proposed again in a later round reuses the id, not a new one', () => {
  withJournal((journal) => {
    const first = journal.matchOrCreateFinding('run-1', 'A', 1, { file: 'src/x.ts', line: 10, rule: 'unhandled-error', severity: 'high', status: 'open' });
    const second = journal.matchOrCreateFinding('run-1', 'A', 2, { file: 'src/x.ts', line: 10, rule: 'unhandled-error', severity: 'high', status: 'open' });
    assert.equal(second.findingId, first.findingId);
    assert.equal(second.lastRound, 2, 'last_round advances even though the id stays the same');
  });
});

test('matchOrCreateFinding: a reworded finding at a nearby line (within fuzz) still matches the same id', () => {
  withJournal((journal) => {
    const first = journal.matchOrCreateFinding('run-1', 'A', 1, { file: 'src/x.ts', line: 10, rule: 'unhandled-error', severity: 'high', status: 'open' });
    const nearby = journal.matchOrCreateFinding('run-1', 'A', 2, { file: 'src/x.ts', line: 13, rule: 'unhandled-error', severity: 'medium', status: 'open' });
    assert.equal(nearby.findingId, first.findingId, 'within the fuzz window (5 lines), still the same finding restated');
    assert.equal(nearby.severity, 'medium', 'severity updates to the latest proposal');
  });
});

test('matchOrCreateFinding: a finding far away on the same file gets its OWN id, not conflated with a distant one', () => {
  withJournal((journal) => {
    const first = journal.matchOrCreateFinding('run-1', 'A', 1, { file: 'src/x.ts', line: 10, rule: 'unhandled-error', severity: 'high', status: 'open' });
    const far = journal.matchOrCreateFinding('run-1', 'A', 1, { file: 'src/x.ts', line: 200, rule: 'unhandled-error', severity: 'high', status: 'open' });
    assert.notEqual(far.findingId, first.findingId);
    assert.equal(far.findingId, 'F-02');
  });
});

test('matchOrCreateFinding: a different rule at the same line is a DIFFERENT finding, not the same one', () => {
  withJournal((journal) => {
    const first = journal.matchOrCreateFinding('run-1', 'A', 1, { file: 'src/x.ts', line: 10, rule: 'unhandled-error', severity: 'high', status: 'open' });
    const differentRule = journal.matchOrCreateFinding('run-1', 'A', 1, { file: 'src/x.ts', line: 10, rule: 'type-mismatch', severity: 'high', status: 'open' });
    assert.notEqual(differentRule.findingId, first.findingId);
  });
});

test('matchOrCreateFinding: the same (file, line, rule) in a DIFFERENT stage never collides with another stage\'s finding', () => {
  withJournal((journal) => {
    const stageA = journal.matchOrCreateFinding('run-1', 'A', 1, { file: 'src/x.ts', line: 10, rule: 'unhandled-error', severity: 'high', status: 'open' });
    const stageB = journal.matchOrCreateFinding('run-1', 'B', 1, { file: 'src/x.ts', line: 10, rule: 'unhandled-error', severity: 'high', status: 'open' });
    assert.equal(stageA.findingId, 'F-01');
    assert.equal(stageB.findingId, 'F-01', 'ids are scoped per-stage, so B independently starts its own F-01');
  });
});

test('listFindingsForStage: returns every finding recorded for a stage, in id order', () => {
  withJournal((journal) => {
    journal.matchOrCreateFinding('run-1', 'A', 1, { file: 'src/a.ts', line: 1, rule: 'r1', severity: 'low', status: 'open' });
    journal.matchOrCreateFinding('run-1', 'A', 1, { file: 'src/b.ts', line: 1, rule: 'r2', severity: 'high', status: 'open' });
    const all = journal.listFindingsForStage('run-1', 'A');
    assert.deepEqual(
      all.map((f) => f.findingId),
      ['F-01', 'F-02']
    );
  });
});
