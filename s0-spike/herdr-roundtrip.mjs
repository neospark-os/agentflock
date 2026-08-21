// S0 item 1 (plan §4): herdr named-session round-trip and nonce/manifest
// handoff, driven from Node -- the load-bearing assumption underneath
// runtime/herdr.ts (§3.1).
//
// Exercises: a dedicated named session (never the default, per §0's
// ownership boundary), workspace/pane creation, running a "turn" in a pane
// that writes an artifact + completion manifest via the atomic
// temp-write-then-rename protocol from §2, and the orchestrator side
// accepting completion ONLY when the manifest's nonce matches exactly what
// was issued -- not "the file stopped growing" (the heuristic §2 replaced).
//
// No real coding agent is involved -- a plain shell pane stands in for
// "an agent finishing a turn and writing its manifest," which is the right
// scope for validating the herdr mechanics + protocol shape. Testing an
// actual LLM agent's behavior is PR2's job, against real herdr integrations.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const execFileAsync = promisify(execFile);
const SESSION = 'agentflock-s0-spike';

// Per §3.1: argument arrays, never shell string interpolation.
async function herdr(args) {
  const { stdout } = await execFileAsync('herdr', args);
  return JSON.parse(stdout);
}

// Found during S0: `pane run` prints NOTHING on success (silent, exit 0) --
// unlike every other socket-API subcommand tried so far, which emit a JSON
// envelope. The real runtime/herdr.ts adapter needs a non-JSON code path
// for this one call, not a blanket "parse stdout as JSON" wrapper.
async function herdrRun(args) {
  await execFileAsync('herdr', args);
}

async function pollForFile(path, timeoutMs, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return existsSync(path);
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERTION FAILED: ' + msg);
  console.log('[PASS] ' + msg);
}

async function main() {
  console.log('=== S0 item 1: herdr named-session round-trip + nonce/manifest handoff ===');

  // --- dedicated session, never the default ------------------------------
  const sessions = await herdr(['session', 'list', '--json']);
  const named = sessions.sessions.find((s) => s.name === SESSION);
  assert(named && named.running, `dedicated session "${SESSION}" exists and is running (not the default)`);
  assert(
    named.socket_path !== '/Users/spark110/.config/herdr/herdr.sock',
    'dedicated session has its own socket, distinct from the default session socket'
  );

  // --- workspace/pane -----------------------------------------------------
  const exchangeDir = mkdtempSync(join(tmpdir(), 'af-roundtrip-'));
  const wsList = await herdr(['workspace', 'list', '--session', SESSION]);
  let workspaceId = wsList.result.workspaces[0]?.workspace_id;
  if (!workspaceId) {
    const created = await herdr(['workspace', 'create', '--session', SESSION, '--cwd', exchangeDir]);
    workspaceId = created.result.workspace.workspace_id;
  }
  assert(!!workspaceId, `have a workspace to work in (${workspaceId})`);

  const panes = await herdr(['pane', 'list', '--session', SESSION, '--workspace', workspaceId]);
  const rootPaneId = panes.result.panes[0].pane_id;

  const split = await herdr([
    'pane', 'split', '--session', SESSION,
    '--pane', rootPaneId, '--direction', 'right',
    '--cwd', exchangeDir, '--no-focus',
  ]);
  const paneId = split.result.pane.pane_id;
  assert(!!paneId, `split a fresh pane for the "turn" (${paneId})`);

  // --- the nonce/manifest protocol (plan §2) ------------------------------
  const nonce = {
    run_id: 'run-s0-' + Date.now(),
    stage_id: 'A',
    turn_id: 'turn-1',
    role: 'builder',
  };
  const artifactPath = join(exchangeDir, 'build.md');
  const manifestPath = join(exchangeDir, 'build.manifest.json');
  const artifactContent = '# Stage A build summary\n\nDid the thing. Verified with `true`.\n';
  const artifactHash = createHash('sha256').update(artifactContent).digest('hex');

  // Shell out the "agent's" turn exactly as §2 specifies: write to a temp
  // path, atomically rename into place, for BOTH the artifact and the
  // manifest -- a manifest torn mid-write is exactly the ambiguous state
  // this protocol exists to rule out (rev3's fix), so it gets the same
  // treatment as the artifact.
  const manifest = { ...nonce, content_hash: artifactHash, schema_version: 1 };
  // Found during S0: embedding LITERAL newlines inside a single-quoted
  // argument to `pane run` sends raw newline bytes through the pty mid-
  // command, which bash's interactive line editor treats as real Enter
  // keypresses -- it drops into a `quote>` continuation prompt rather than
  // buffering the whole string as one shell token. The command still
  // eventually completes correctly, but it's a fragile, non-representative
  // way to move multi-line content through a pane (a real coding agent
  // doesn't type file contents through an interactive shell prompt either).
  // Fixed by keeping the command on one logical line: escape `\n` as the
  // two-character sequence and let `printf '%b'` interpret it, rather than
  // shipping raw newline bytes through the terminal.
  const cmd =
    `printf '%b' ${shQuote(escapeForPrintfB(artifactContent))} > .build.md.tmp && mv .build.md.tmp build.md && ` +
    `printf '%s' ${shQuote(JSON.stringify(manifest))} > .build.manifest.json.tmp && ` +
    `mv .build.manifest.json.tmp build.manifest.json && echo TURN_DONE`;

  await herdrRun(['pane', 'run', '--session', SESSION, paneId, cmd]);

  // MAJOR FINDING during S0: originally this step used `pane wait-output`
  // matching "TURN_DONE" as the completion signal -- and it produced a
  // reliable FALSE POSITIVE. `pane run` sends the whole command line to the
  // pty; the terminal echoes input text the instant it's received, before
  // the shell has executed anything. Since the sentinel `echo TURN_DONE`
  // is itself literal text inside the command being sent, "TURN_DONE"
  // appears in the pane's rendered buffer as soon as the command is typed
  // -- not once it's actually finished running. `wait-output`'s own docs
  // say it searches "the selected snapshot immediately, including existing
  // output" -- it has no way to distinguish echoed input from real output.
  // Every run of the original version raced this and failed the file
  // check that followed.
  //
  // This is exactly the failure mode plan §2 already argues against:
  // "Terminal reads are lossy... never load-bearing for correctness."
  // The fix isn't a workaround for a herdr quirk, it's using the actual
  // designed mechanism -- poll for the manifest FILE, not terminal text.
  // `pane wait-output` remains useful for live-tail/debugging (kept below,
  // non-blocking), but it is never the completion gate.
  const manifestAppeared = await pollForFile(manifestPath, 10000);
  assert(manifestAppeared, 'manifest file appeared on disk within timeout (polled, not terminal-matched)');

  try {
    const tail = await herdr([
      'pane', 'wait-output', paneId,
      '--match', 'TURN_DONE', '--timeout', '500', '--session', SESSION,
    ]);
    void tail; // debug/live-tail only, per §2 -- never gates correctness
  } catch { /* fine if it already scrolled past by the time we check */ }
  assert(existsSync(artifactPath), 'artifact file exists on disk after the turn');
  assert(existsSync(manifestPath), 'manifest file exists on disk after the turn');

  const observed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const nonceMatches =
    observed.run_id === nonce.run_id &&
    observed.stage_id === nonce.stage_id &&
    observed.turn_id === nonce.turn_id &&
    observed.role === nonce.role;
  assert(nonceMatches, 'observed manifest nonce matches EXACTLY what the orchestrator issued');

  // FOUND on second review: this used to compare observed.content_hash
  // against `artifactHash`, a value computed Node-side from the SAME
  // in-memory string that was later embedded in the manifest -- both sides
  // of that comparison trace back to one computation, so it could never
  // meaningfully fail. It proved nothing about what actually landed on
  // disk. Fixed to independently hash the REAL bytes read back from
  // build.md, matching what a real orchestrator has to do -- it can't
  // trust an agent's self-reported hash, only verify against the artifact
  // it can actually read.
  const actualFileBytes = readFileSync(artifactPath);
  const actualFileHash = createHash('sha256').update(actualFileBytes).digest('hex');
  assert(
    actualFileHash === artifactHash,
    'the ACTUAL bytes on disk hash to what was expected (sanity: our own write path is correct)'
  );
  const hashMatches = observed.content_hash === actualFileHash;
  assert(hashMatches, 'manifest content_hash matches the ACTUAL artifact bytes read from disk, not a value both sides trivially shared');

  // Negative case: a manifest with the WRONG nonce must NOT be accepted --
  // this is what "not just file-stopped-growing" is actually for.
  const wrongNonce = { ...nonce, turn_id: 'turn-2' };
  const wrongNonceMatches =
    observed.run_id === wrongNonce.run_id &&
    observed.turn_id === wrongNonce.turn_id;
  assert(!wrongNonceMatches, 'a manifest for a DIFFERENT turn_id is correctly rejected as non-matching');

  // Negative case for the hash check itself: prove it actually catches
  // corruption, not just that it agrees when everything is fine. Without
  // this, a hash comparison that was silently broken (e.g. comparing a
  // value to itself again by accident) would still show green.
  writeFileSync(artifactPath, actualFileBytes.toString('utf8') + '\nCORRUPTED AFTER THE FACT\n');
  const corruptedBytes = readFileSync(artifactPath);
  const corruptedHash = createHash('sha256').update(corruptedBytes).digest('hex');
  assert(
    corruptedHash !== observed.content_hash,
    'deliberately corrupting the file on disk is correctly detected as a hash mismatch'
  );

  // --- cleanup -------------------------------------------------------------
  await herdr(['pane', 'close', paneId, '--session', SESSION]).catch(() => {});
  rmSync(exchangeDir, { recursive: true, force: true });

  console.log('\n=== S0 ITEM 1: PASS ===');
}

function shQuote(s) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function escapeForPrintfB(s) {
  return s.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

main().catch((err) => {
  console.error('\n=== S0 ITEM 1: FAIL ===');
  console.error(err);
  process.exit(1);
});
