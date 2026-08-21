// S0 item 2 (plan §3.2/§4), REWRITTEN after a third review pass caught that
// the first version mislabeled what it was testing against the plan's own
// three-tier vocabulary:
//
//   - `steer` is pure journal state (a note prepended to a future prompt).
//     It never touches a busy pane and needs NO herdr spike at all. The
//     scenario below is kept as a separate, clearly-labeled informational
//     finding about herdr pty behavior -- it does NOT validate `steer`.
//   - `cancel-turn` asks the agent to wrap up via a PROMPT, not a signal.
//     That's agent-specific and genuinely can't be validated without a
//     real coding agent -- deferred to PR2, not testable here.
//   - `kill` is the only tier this spike can and should validate: the full
//     escalation contract now specified in plan §3.2 -- Ctrl-C, wait,
//     RE-FETCH the current foreground process group (never reuse a
//     pre-Ctrl-C snapshot), validate the target, SIGKILL the group only if
//     something is still genuinely running.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const execFileAsync = promisify(execFile);
const SESSION = 'agentflock-s0-spike';

async function herdr(args) {
  const { stdout } = await execFileAsync('herdr', args);
  return JSON.parse(stdout);
}
async function herdrRun(args) {
  await execFileAsync('herdr', args);
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERTION FAILED: ' + msg);
  console.log('[PASS] ' + msg);
}

async function pollForFile(path, timeoutMs, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return existsSync(path);
}

async function newPane(dir) {
  const wsList = await herdr(['workspace', 'list', '--session', SESSION]);
  const workspaceId = wsList.result.workspaces[0].workspace_id;
  const panes = await herdr(['pane', 'list', '--session', SESSION, '--workspace', workspaceId]);
  const rootPaneId = panes.result.panes[0].pane_id;
  const split = await herdr([
    'pane', 'split', '--session', SESSION, '--pane', rootPaneId,
    '--direction', 'right', '--cwd', dir, '--no-focus',
  ]);
  return split.result.pane.pane_id;
}

async function getForegroundInfo(paneId) {
  const info = await herdr(['pane', 'process-info', '--pane', paneId, '--session', SESSION]);
  const pi = info.result.process_info;
  return {
    shellPid: pi.shell_pid,
    foregroundPgid: pi.foreground_process_group_id,
    foregroundProcesses: pi.foreground_processes,
    // "Settled" == the shell itself is the only foreground entity. Found
    // empirically: for an idle pane, foreground_process_group_id equals
    // shell_pid exactly; a genuinely running command has its own distinct
    // pgid.
    settled: pi.foreground_process_group_id === pi.shell_pid,
  };
}

// Pure STATIC domain validation, testable without a live pane -- does this
// pgid even look like a legitimate, safe target, independent of timing.
// TIGHTENED on third review: the original only rejected pgid EXACTLY 0 or
// EXACTLY 1, which passes through NaN, undefined, negative numbers, floats,
// and strings unexamined -- any of those reaching `process.kill(-pgid,...)`
// is dangerous (e.g. a pgid that's already negative flips sign under the
// unary minus, silently turning "kill this process GROUP" into "signal
// this single arbitrary PID"). Now requires a genuine positive integer.
//
// Staleness/race handling is deliberately NOT this function's job anymore
// -- see killTier below for why re-adding a "currentPaneFpgid" parameter
// here would just reintroduce the P1 bug a review caught: comparing a
// value to itself proves nothing about whether time has passed.
function validatePgidForKill(pgid, { ownPgid = null } = {}) {
  // Number.isInteger accepts values above 2**53 that can no longer be
  // trusted to round-trip exactly through IEEE-754 double arithmetic --
  // herdr's JSON transport is exactly the kind of boundary where a pgid
  // could be silently mangled into an adjacent integer. isSafeInteger is
  // the correct domain check for anything that's about to be handed to a
  // syscall as an exact value.
  if (!Number.isSafeInteger(pgid) || pgid <= 1) {
    return { ok: false, reason: `refusing to signal a non-safe-integer or reserved pgid: ${String(pgid)}` };
  }
  if (ownPgid !== null && pgid === ownPgid) {
    return { ok: false, reason: "refusing to signal AgentFlock's own process group" };
  }
  return { ok: true };
}

// The full production `kill` contract from plan §3.2, run against a real
// pane. `reader`/`sender` are injectable so the race-mitigation below can
// be unit-tested deterministically (see the killTier race test) instead of
// depending on real process timing -- which is exactly the kind of
// flakiness earlier rounds of this spike already got burned by.
async function killTier(paneId, { settleMs = 800, reader = getForegroundInfo, sender = herdrRun } = {}) {
  await sender(['pane', 'send-keys', paneId, 'ctrl+c', '--session', SESSION]);
  await new Promise((r) => setTimeout(r, settleMs));

  const afterCtrlC = await reader(paneId);
  if (afterCtrlC.settled) {
    return { escalated: false, reason: 'settled after Ctrl-C alone' };
  }

  // P1 FIX (third review round): the previous version read process-info
  // ONCE here and then "validated" that single snapshot against itself
  // (`currentPaneFpgid: atKillTime.foregroundPgid` compared to
  // `atKillTime.foregroundPgid`) -- a comparison that can never fail, so
  // it gave no real freshness guarantee. If the process settled in the gap
  // between the busy-check above and the kill below, that code would still
  // fire SIGKILL at a pgid the OS may have already reaped and reassigned
  // to a completely unrelated process. Fixed: a genuinely INDEPENDENT
  // second read, immediately adjacent to the kill call, with its OWN
  // settled check -- if the process finished on its own in that window,
  // abort rather than kill. This narrows the race to the unavoidable
  // minimum (the time between this read and the syscall below); it cannot
  // be fully eliminated without kernel-level pidfd-style primitives that
  // aren't portable across macOS/Linux, and that residual sub-millisecond
  // window is an accepted, documented limit -- not something this fix
  // claims to close completely.
  const atKillTime = await reader(paneId);
  if (atKillTime.settled) {
    return { escalated: false, reason: 'settled between the busy check and the kill decision (race avoided)' };
  }

  // Reviewer finding (fifth review): a busy->settled transition isn't the
  // only unsafe case between the two reads. A busy PGID-A -> busy PGID-B
  // transition -- the foreground process group changing to something else
  // entirely while still non-idle -- means the process we decided to kill
  // is no longer the one actually in the pane. Killing atKillTime's pgid
  // would then be correct BY COINCIDENCE (it happens to target whatever is
  // current), but killing on the strength of a DECISION made against the
  // stale afterCtrlC snapshot would not be. Since the decision to escalate
  // was made off afterCtrlC.foregroundPgid, any change between the two
  // reads invalidates that decision -- abort and let a fresh call
  // re-evaluate against a clean pair of reads, rather than acting on an
  // identity that has already moved once.
  if (atKillTime.foregroundPgid !== afterCtrlC.foregroundPgid) {
    return {
      escalated: false,
      blocked: true,
      reason: `foreground pgid changed between reads (${afterCtrlC.foregroundPgid} -> ${atKillTime.foregroundPgid}); aborting rather than acting on a moved target`,
    };
  }

  const check = validatePgidForKill(atKillTime.foregroundPgid, {
    ownPgid: null, // no real AgentFlock daemon in this spike; PR1's real
                    // implementation fills this in with its own pgid
  });
  if (!check.ok) {
    return { escalated: false, blocked: true, reason: check.reason };
  }

  process.kill(-atKillTime.foregroundPgid, 'SIGKILL');
  return { escalated: true, killedPgid: atKillTime.foregroundPgid };
}

async function main() {
  console.log('=== S0 item 2 (revised): kill escalation contract + validator ===');
  const dir = mkdtempSync(join(tmpdir(), 'af-interrupt-'));

  // ---- informational only: herdr pty-input-queuing behavior --------------
  // NOT a validation of production `steer` (see file header). Kept because
  // it's a real, useful fact about herdr, just not evidence for this
  // control's design.
  {
    console.log('\n-- informational: does text sent to a busy pane queue instead of being lost? --');
    const paneId = await newPane(dir);
    const doneMarker = join(dir, 'sleep-done');
    const queuedMarker = join(dir, 'queued-consumed');
    await herdrRun([
      'pane', 'run', '--session', SESSION, paneId,
      `sleep 2 && touch ${doneMarker} && echo SLEEP_FINISHED`,
    ]);
    await new Promise((r) => setTimeout(r, 300));
    await herdrRun(['pane', 'run', '--session', SESSION, paneId, `touch ${queuedMarker}`]);
    const sleepFinished = await pollForFile(doneMarker, 4000);
    assert(sleepFinished, '[info] the busy turn completed on its own schedule, undisrupted by the queued input');
    const queuedConsumed = await pollForFile(queuedMarker, 3000);
    assert(queuedConsumed, '[info] text sent while busy queued and was consumed once the shell was free (not lost)');
    console.log(
      '[info] NOTE: this is a herdr pty property, not a test of the `steer` control -- ' +
        'production steer is journal state, never sent into a busy pane.'
    );
    await herdr(['pane', 'close', paneId, '--session', SESSION]).catch(() => {});
  }

  // ---- validator unit checks (no live pane needed) ------------------------
  {
    console.log('\n-- kill validator: strict numeric domain + safety rail --');
    assert(!validatePgidForKill(0).ok, 'pgid 0 is rejected');
    assert(!validatePgidForKill(1).ok, 'pgid 1 (init) is rejected');
    assert(!validatePgidForKill(555, { ownPgid: 555 }).ok, "AgentFlock's own pgid is rejected");
    assert(validatePgidForKill(777).ok, 'a genuinely valid, non-reserved pgid is accepted');
    // Strict numeric domain (added on third review -- the previous version
    // only rejected pgid EXACTLY 0 or EXACTLY 1, so any of these would
    // have passed straight through into `process.kill(-pgid, ...)`):
    assert(!validatePgidForKill(NaN).ok, 'NaN is rejected');
    assert(!validatePgidForKill(undefined).ok, 'undefined is rejected');
    assert(!validatePgidForKill(-42).ok, 'a negative pgid is rejected -- flipping sign under -pgid would signal a single arbitrary pid instead of a group');
    assert(!validatePgidForKill(4.5).ok, 'a non-integer float is rejected');
    assert(!validatePgidForKill('777').ok, 'a numeric STRING is rejected -- must be a real number, not something that merely coerces');
    assert(!validatePgidForKill(null).ok, 'null is rejected');
    // Reviewer finding: Number.isInteger accepts values beyond 2**53 that
    // can no longer be trusted to round-trip exactly through a JSON/double
    // transport -- exactly herdr's socket API. isSafeInteger is the correct
    // domain. 2**53 itself is NOT safe (Number.MAX_SAFE_INTEGER is
    // 2**53 - 1), so this is a real boundary case, not an arbitrary big
    // number.
    assert(!validatePgidForKill(2 ** 53).ok, 'an integer beyond MAX_SAFE_INTEGER is rejected even though Number.isInteger would have accepted it');
    assert(validatePgidForKill(Number.MAX_SAFE_INTEGER).ok, 'MAX_SAFE_INTEGER itself is still a legal (if absurd) pgid -- the boundary is exact, not off-by-one');
  }

  // ---- killTier race test: settled-between-checks must NOT be killed -----
  // Deterministic, no real process timing involved (real timing is what
  // caused the flakiness earlier rounds of this spike already hit) -- a
  // fake reader hands back "still busy" on the first call and "settled" on
  // the second, simulating a process that finishes on its own in the exact
  // window the old self-comparison bug couldn't see.
  {
    console.log('\n-- killTier: a process that settles between the two reads must NOT be killed --');
    const canned = [
      { settled: false, shellPid: 1, foregroundPgid: 4242 },
      { settled: true, shellPid: 4242, foregroundPgid: 4242 },
    ];
    let readCalls = 0;
    const fakeReader = async () => canned[readCalls++];
    const fakeSender = async () => {};
    let killCalled = false;
    const originalKill = process.kill;
    process.kill = () => {
      killCalled = true;
    };
    let result;
    try {
      result = await killTier('fake-pane', { settleMs: 1, reader: fakeReader, sender: fakeSender });
    } finally {
      process.kill = originalKill;
    }
    assert(readCalls === 2, `killTier performed two INDEPENDENT reads (saw ${readCalls})`);
    assert(!killCalled, 'process.kill was never called -- the second read showing settled correctly aborted the escalation');
    assert(
      result.escalated === false && /race avoided/.test(result.reason || ''),
      'killTier reports the settled-between-checks outcome explicitly, not a silent no-op'
    );
  }

  // ---- killTier race test: busy-PGID-A -> busy-PGID-B must NOT be killed -
  // Reviewer finding (fifth review): the settled check above only catches
  // the process finishing. It misses the case where the foreground process
  // group changes to a DIFFERENT still-busy pgid between the two reads --
  // e.g. the original process exits and something else immediately becomes
  // the pane's foreground group. Escalating in that case would kill a
  // process that was never the one Ctrl-C was sent against, on the strength
  // of a decision made off a now-stale identity.
  {
    console.log('\n-- killTier: foreground pgid changing between reads (still busy) must NOT be killed --');
    const canned = [
      { settled: false, shellPid: 1, foregroundPgid: 4242 }, // afterCtrlC
      { settled: false, shellPid: 1, foregroundPgid: 9999 }, // atKillTime: different pgid, still busy
    ];
    let readCalls = 0;
    const fakeReader = async () => canned[readCalls++];
    const fakeSender = async () => {};
    let killCalled = false;
    const originalKill = process.kill;
    process.kill = () => {
      killCalled = true;
    };
    let result;
    try {
      result = await killTier('fake-pane', { settleMs: 1, reader: fakeReader, sender: fakeSender });
    } finally {
      process.kill = originalKill;
    }
    assert(readCalls === 2, `killTier performed two INDEPENDENT reads (saw ${readCalls})`);
    assert(!killCalled, 'process.kill was never called -- a changed pgid between reads correctly aborted the escalation');
    assert(
      result.escalated === false && result.blocked === true && /changed between reads/.test(result.reason || ''),
      'killTier reports the pgid-changed outcome explicitly, distinct from the settled-race outcome'
    );
  }

  // ---- kill scenario 1: well-behaved process settles on Ctrl-C alone ----
  // (this replaces the old, mislabeled "cancel-turn" scenario -- it is the
  // positive no-escalation case the kill contract needs: Ctrl-C already
  // worked, so re-fetching afterward must show `settled`, and SIGKILL must
  // never fire.)
  {
    console.log('\n-- kill scenario 1: Ctrl-C alone settles a well-behaved process (no escalation) --');
    const paneId = await newPane(dir);
    const scriptPath = join(dir, 'graceful.sh');
    const startedMarker = join(dir, 'graceful-started');
    writeFileSync(
      scriptPath,
      `#!/bin/bash\n` +
        `trap 'exit 0' INT\n` +
        `touch ${startedMarker}\n` +
        `echo GRACEFUL_STARTED\n` +
        `while true; do sleep 0.2; done\n`
    );
    chmodSync(scriptPath, 0o755);

    await herdrRun(['pane', 'run', '--session', SESSION, paneId, scriptPath]);
    const started = await pollForFile(startedMarker, 5000);
    assert(started, 'script reached its trap-registration line before we try to interrupt it');

    const preKill = await getForegroundInfo(paneId);
    assert(!preKill.settled, 'confirmed something is genuinely running before Ctrl-C');

    const result = await killTier(paneId);
    assert(result.escalated === false && !result.blocked, 'kill contract did NOT escalate to SIGKILL');
    assert(result.reason === 'settled after Ctrl-C alone', 'kill contract correctly attributes this to Ctrl-C alone settling it');

    const postKill = await getForegroundInfo(paneId);
    assert(postKill.settled, 'pane is genuinely back to an idle shell after Ctrl-C -- nothing left running');

    await herdr(['pane', 'close', paneId, '--session', SESSION]).catch(() => {});
  }

  // ---- kill scenario 2: stubborn process needs the full escalation -------
  {
    console.log('\n-- kill scenario 2: a process ignoring SIGINT needs the SIGKILL-group escalation --');
    const paneId = await newPane(dir);
    const scriptPath = join(dir, 'stubborn.sh');
    const stillAliveMarker = join(dir, 'stubborn-tick');
    writeFileSync(
      scriptPath,
      `#!/bin/bash\n` +
        `trap '' INT\n` + // deliberately ignores SIGINT
        `echo STUBBORN_STARTED\n` +
        `i=0\n` +
        `while true; do i=$((i+1)); echo $i > ${stillAliveMarker}; sleep 0.2; done\n`
    );
    chmodSync(scriptPath, 0o755);

    await herdrRun(['pane', 'run', '--session', SESSION, paneId, scriptPath]);
    const tickAppeared = await pollForFile(stillAliveMarker, 5000);
    assert(tickAppeared, 'stubborn process is running and ticking');

    const result = await killTier(paneId);
    assert(result.escalated === true, 'kill contract escalated to SIGKILL, as it must for a SIGINT-ignoring process');
    assert(!!result.killedPgid, `kill contract targeted a real, validated pgid (${result.killedPgid})`);

    await new Promise((r) => setTimeout(r, 400));
    const postKill = await getForegroundInfo(paneId);
    assert(postKill.settled, 'pane is genuinely idle after the SIGKILL escalation -- the stubborn process is actually gone');

    await herdr(['pane', 'close', paneId, '--session', SESSION]).catch(() => {});
  }

  rmSync(dir, { recursive: true, force: true });
  console.log('\n=== S0 ITEM 2 (revised): PASS ===');
  console.log('cancel-turn remains unverified -- agent-specific, requires a real agent, deferred to PR2.');
}

main().catch((err) => {
  console.error('\n=== S0 ITEM 2: FAIL ===');
  console.error(err);
  process.exit(1);
});
