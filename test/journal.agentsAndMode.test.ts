// Review findings: (1) the agents table (schema v9) had no constraint
// tying a role to at most one row, and a linear `.find()` scan kept
// returning a STALE row after a role was reassigned; (2) per-run mode
// overrides (supervised-mode demotion to shadow) need to be durable.
// Both are pure Journal-level concerns, tested directly against a real
// SQLite file -- no herdr needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/journal/Journal.js';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'af-journal-agents-'));
  const journal = new Journal(join(dir, 'run.db'));
  return { dir, journal };
}

test('getAgentForRole: returns null when no agent has ever been recorded for a role', () => {
  const { dir, journal } = setup();
  try {
    assert.equal(journal.getAgentForRole('builder'), null);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replaceAgentForRole: reassigning a role to a NEW agentId removes the stale row -- at most one row per role, always', () => {
  const { dir, journal } = setup();
  try {
    journal.replaceAgentForRole('builder', { agentId: 'agent-old', kind: 'claude', paneId: 'w1:p1', workspaceId: 'ws-1', real: false });
    assert.equal(journal.getAgentForRole('builder')?.agentId, 'agent-old');

    // Simulates ensureAgents()'s fallback-to-fresh-spawn path: the old
    // pane is gone, a NEW agentId is recorded for the SAME role.
    journal.replaceAgentForRole('builder', { agentId: 'agent-new', kind: 'claude', paneId: 'w1:p2', workspaceId: 'ws-1', real: false });

    assert.equal(journal.getAgentForRole('builder')?.agentId, 'agent-new', 'getAgentForRole now finds the REPLACEMENT, not the stale row');
    assert.equal(journal.getAgent('agent-old'), null, 'the stale row was actually deleted, not merely shadowed');
    assert.equal(journal.listAgents().filter((a) => a.role === 'builder').length, 1, 'never more than one row per role');
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replaceAgentForRole: re-recording the SAME agentId for a role is an idempotent upsert, not a delete+reinsert churn', () => {
  const { dir, journal } = setup();
  try {
    journal.replaceAgentForRole('reviewer', { agentId: 'agent-1', kind: 'claude', paneId: 'w1:p1', workspaceId: 'ws-1', real: true });
    journal.replaceAgentForRole('reviewer', { agentId: 'agent-1', kind: 'claude', paneId: 'w1:p1', workspaceId: 'ws-1', real: true });
    assert.equal(journal.listAgents().length, 1);
    assert.equal(journal.getAgentForRole('reviewer')?.agentId, 'agent-1');
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('builder and reviewer roles are independent -- reassigning one never touches the other', () => {
  const { dir, journal } = setup();
  try {
    journal.replaceAgentForRole('builder', { agentId: 'b-1', kind: 'claude', paneId: 'w1:p1', workspaceId: 'ws-1', real: false });
    journal.replaceAgentForRole('reviewer', { agentId: 'r-1', kind: 'claude', paneId: 'w1:p2', workspaceId: 'ws-1', real: false });
    journal.replaceAgentForRole('builder', { agentId: 'b-2', kind: 'claude', paneId: 'w1:p3', workspaceId: 'ws-1', real: false });

    assert.equal(journal.getAgentForRole('builder')?.agentId, 'b-2');
    assert.equal(journal.getAgentForRole('reviewer')?.agentId, 'r-1', 'unaffected by the builder reassignment');
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('setModeOverride / getModeOverride: durable per-run demotion, atomic with its own audit event', () => {
  const { dir, journal } = setup();
  try {
    assert.equal(journal.getModeOverride('run-1'), null);
    journal.setModeOverride('run-1', 'shadow', 'a human caught a false-clean');
    assert.equal(journal.getModeOverride('run-1'), 'shadow');
    const events = journal.getAuditEvents('run-1');
    assert.ok(events.some((e) => e.eventType === 'mode_demoted' && e.reason === 'a human caught a false-clean'));

    // Independent per run.
    assert.equal(journal.getModeOverride('run-2'), null);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
