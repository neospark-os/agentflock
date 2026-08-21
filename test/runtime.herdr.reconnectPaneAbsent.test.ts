// Review finding ("ensureAgents() catches every reconnect failure and
// assumes the pane vanished -- use typed pane-absent handling only"): the
// fix relies on reconnectAgent throwing a SPECIFIC, typed error
// (PaneNotFoundError) for the one case that genuinely means "gone,
// recoverable by spawning fresh" -- this proves that contract directly,
// against a REAL herdr session, rather than asserting on GroupRunner's
// own catch logic indirectly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HerdrRuntime, PaneNotFoundError } from '../src/runtime/HerdrRuntime.js';
import { ensureTestSession, getOrCreateWorkspace, TEST_SESSION, TEST_GROUP_KEY } from './helpers/herdrTestSession.js';

test('reconnectAgent: a pane id that genuinely does not exist in the session throws PaneNotFoundError specifically', async () => {
  await ensureTestSession();
  const workspaceId = await getOrCreateWorkspace();
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-reconnect-absent-repo-'));
  const exchangeDir = mkdtempSync(join(tmpdir(), 'af-reconnect-absent-exchange-'));
  const runtime = new HerdrRuntime({
    groupKey: TEST_GROUP_KEY,
    workspaceId,
    repoRoot,
    exchangeDir,
    testOnly: { session: TEST_SESSION },
  });
  try {
    await assert.rejects(
      () =>
        runtime.reconnectAgent({
          agentId: 'agent-never-existed',
          kind: 'claude',
          paneId: 'w99:p99-definitely-not-a-real-pane',
          workspaceId,
          real: false,
        }),
      (err: unknown) => {
        assert.ok(err instanceof PaneNotFoundError, 'the specific typed error, not a generic Error, so a caller can distinguish this from any other failure');
        return true;
      }
    );
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(exchangeDir, { recursive: true, force: true });
  }
});
