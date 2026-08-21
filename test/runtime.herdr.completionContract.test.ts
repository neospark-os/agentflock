// Review finding: the completion-contract trailer's shell command line
// used every one of its own paths RAW/unquoted -- correct only by
// accident, on a host with no space or shell metacharacter anywhere in
// its install path, exchange dir, or output path. This is a pure unit
// test against HerdrRuntime's construction + trailer text -- no real
// herdr session needed, since neither touches herdr at all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HerdrRuntime } from '../src/runtime/HerdrRuntime.js';
import { TEST_GROUP_KEY } from './helpers/herdrTestSession.js';
import type { Nonce } from '../src/journal/Journal.js';

test('completion-contract trailer: every AgentFlock-controlled path is shell-quoted, so a space in the exchange dir does not break the command', () => {
  // A directory name containing a space -- exactly the class of path a
  // default macOS home directory ("/Users/Jane Doe/...") can produce.
  const repoRoot = mkdtempSync(join(tmpdir(), 'af-trailer-repo-'));
  const exchangeDir = mkdtempSync(join(tmpdir(), 'af-trailer-exchange with space-'));
  try {
    const runtime = new HerdrRuntime({
      groupKey: TEST_GROUP_KEY,
      workspaceId: 'ws-1',
      repoRoot,
      exchangeDir,
      testOnly: { session: 'agentflock-trailer-unit-test' },
    });
    const nonce: Nonce = { runId: 'run-1', stageId: 'A', turnId: 'round-1', role: 'builder' };
    const trailer = runtime.getCompletionContractTrailerForTesting(nonce);

    // The exchange dir (which contains a space) must appear single-quoted
    // in the command line, not as a bare token that a shell would split.
    assert.match(trailer, new RegExp(`'${exchangeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`), 'exchangeDir is single-quoted in the shell command');
    // A bare, unquoted occurrence of the exchange dir (the pre-fix bug)
    // must not appear anywhere in the trailer.
    assert.ok(!trailer.includes(` ${exchangeDir} `), 'exchangeDir never appears unquoted');
    assert.match(trailer, /--file '/, 'the --file argument path is also quoted');
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(exchangeDir, { recursive: true, force: true });
  }
});
