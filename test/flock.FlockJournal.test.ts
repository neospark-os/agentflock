import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FlockJournal } from '../src/flock/FlockJournal.js';

function withJournal(fn: (journal: FlockJournal) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'af-flock-journal-'));
  const journal = new FlockJournal(join(dir, 'flock.db'));
  return Promise.resolve(fn(journal)).finally(() => {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
}

test('FlockJournal: admission creates stable parent/child identities and an identical retry is idempotent', async () => {
  await withJournal((journal) => {
    journal.admitRun('release-1', 'release', ['api', 'web']);
    journal.admitRun('release-1', 'release', ['api', 'web']);
    assert.deepEqual(
      journal.listChildren('release-1').map((child) => ({ group: child.groupName, runId: child.childRunId })),
      [
        { group: 'api', runId: 'release-1::api' },
        { group: 'web', runId: 'release-1::web' },
      ]
    );
    assert.equal(journal.getEvents('release-1').filter((event) => event.eventType === 'flock_accepted').length, 1);
    assert.throws(() => journal.admitRun('release-1', 'different', ['api', 'web']), /different definition/);
    assert.throws(() => journal.admitRun('release-1', 'release', ['api']), /different definition/);
  });
});

test('FlockJournal: dispatch claims are compare-and-swap, so only one concurrent driver can send a child run', async () => {
  await withJournal((journal) => {
    journal.admitRun('release-2', 'release', ['api']);
    const claims = [journal.claimChildDispatch('release-2', 'api'), journal.claimChildDispatch('release-2', 'api')];
    assert.deepEqual(claims, [true, false]);
    assert.equal(journal.getEvents('release-2').filter((event) => event.eventType === 'child_dispatch_pending').length, 1);
    journal.markChildDispatched('release-2', 'api');
    assert.equal(journal.listChildren('release-2')[0]?.dispatchStatus, 'dispatched');
  });
});

test('FlockJournal: aggregate status is completed only when every child is explicitly completed', async () => {
  await withJournal((journal) => {
    journal.admitRun('release-3', 'release', ['api', 'web']);
    journal.markRunning('release-3');
    journal.updateChildStatus('release-3', 'api', 'completed', null);
    assert.equal(journal.getRun('release-3')?.status, 'running');
    journal.updateChildStatus('release-3', 'web', 'pending_approval', null);
    assert.equal(journal.getRun('release-3')?.status, 'pending_approval');
    journal.updateChildStatus('release-3', 'web', 'completed', null);
    assert.equal(journal.getRun('release-3')?.status, 'completed');
    assert.equal(journal.getEvents('release-3').at(-1)?.eventType, 'flock_settled');
  });
});

test('FlockJournal: unknown child outcome dominates and never becomes optimistic completion', async () => {
  await withJournal((journal) => {
    journal.admitRun('release-4', 'release', ['api', 'web']);
    journal.markRunning('release-4');
    journal.updateChildStatus('release-4', 'api', 'completed', null);
    assert.equal(journal.claimChildDispatch('release-4', 'web'), true);
    journal.markDispatchUnknown('release-4', 'web', 'controller crashed across dispatch boundary');
    assert.equal(journal.getRun('release-4')?.status, 'unknown_outcome');
    assert.match(journal.getRun('release-4')?.terminalReason ?? '', /unknown outcome/);
    assert.equal(journal.getRun('release-4')?.settledAt, null, 'unknown is visible and non-terminal, awaiting human reconciliation');
    assert.throws(() => journal.markRunning('release-4'), /cannot enter running from unknown_outcome/);
  });
});

test('FlockJournal: terminal child state is monotonic and cannot be replaced by a stale observer', async () => {
  await withJournal((journal) => {
    journal.admitRun('release-5', 'release', ['api', 'web']);
    journal.markRunning('release-5');
    journal.updateChildStatus('release-5', 'api', 'completed', null);
    assert.throws(() => journal.updateChildStatus('release-5', 'api', 'running', null), /already terminal/);
    assert.equal(journal.listChildren('release-5').find((child) => child.groupName === 'api')?.runStatus, 'completed');
  });
});
