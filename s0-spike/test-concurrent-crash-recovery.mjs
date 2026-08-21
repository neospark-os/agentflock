// S0 spike, scenario 2 (plan §4): after a REAL crash (kill -9, OS releases
// the lock), two processes racing to acquire it must never both win. This
// is the specific case the superseded Unix-socket design (rev5) would have
// failed -- its unlink-then-bind sequence had a window two racers could
// both pass through. SQLite's own file locking must not have that window.
//
// CORRECTION 1 (found while first running this spike): the original test
// used `attempt.mjs`, which acquires and immediately releases. That let
// both racers "succeed" sequentially -- B acquires, releases, THEN C
// acquires -- which proves nothing about real contention, since a real
// daemon holds the lock open indefinitely. Both racers now use
// `holder.mjs`, which holds the lock like a real owner would.
//
// CORRECTION 2 (second-round hardening review): the test used to count
// ANY process exit without "LOCKED" as a valid "LOST" -- which would
// silently accept a crash, a permissions error, or a genuine bug as if it
// were ordinary contention, hiding exactly the kind of defect a spike
// exists to surface. A loser now only counts if it reports
// FAILED_TO_ACQUIRE (holder.mjs's label for exhausted-but-genuine
// SQLITE_BUSY/SQLITE_LOCKED contention, per lock.mjs's `.retryable`
// tagging) -- anything else (FATAL_ERROR, an unexplained crash) fails the
// iteration loudly instead of being folded into "lost the race."
//
// CORRECTION 3 (same review): fixed sleeps around SIGKILL can hide
// lifecycle races -- the next iteration's cleanup could run before the OS
// actually finished tearing down the killed process. Now waits on the
// child's real 'exit' event before deleting any files or starting the next
// iteration.
import { spawn } from 'node:child_process';
import { unlinkSync, existsSync } from 'node:fs';

const DB = '/tmp/af-crash-test.sqlite';
const ITERATIONS = 60;

function cleanDb() {
  for (const ext of ['', '-journal', '-wal', '-shm']) {
    if (existsSync(DB + ext)) unlinkSync(DB + ext);
  }
}

function spawnUntilLine(script, args, matchLine, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [script, ...args]);
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timeout waiting for "${matchLine}", got:\n${out}`));
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      out += d.toString();
      if (out.includes(matchLine)) {
        clearTimeout(timer);
        resolve(child);
      }
    });
    child.on('exit', (code) => {
      if (!out.includes(matchLine)) {
        clearTimeout(timer);
        reject(new Error(`exited (code ${code}) before "${matchLine}":\n${out}`));
      }
    });
  });
}

// Kill a child and wait for the OS to actually report it gone -- not a
// fixed sleep, which can race the real teardown.
function killAndAwaitExit(child, signal = 'SIGKILL') {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
    child.kill(signal);
  });
}

// Race a holder against the lock. Resolves with:
//  - {outcome:'WON', child, out}          -- acquired, still holding
//  - {outcome:'LOST', out}                -- reported FAILED_TO_ACQUIRE
//                                             (genuine, exhausted contention)
//  - {outcome:'UNEXPECTED', out, code}    -- anything else: a real defect,
//                                             a crash, or a result the test
//                                             doesn't understand -- never
//                                             silently counted as a loss
function raceHolder(dbPath, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['holder.mjs', dbPath]);
    let out = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`race timed out, out so far:\n${out}`));
      }
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      out += d.toString();
      if (!settled && out.includes('LOCKED')) {
        settled = true;
        clearTimeout(timer);
        resolve({ outcome: 'WON', child, out });
      }
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (out.includes('FAILED_TO_ACQUIRE')) {
        resolve({ outcome: 'LOST', out, code });
      } else {
        resolve({ outcome: 'UNEXPECTED', out, code });
      }
    });
  });
}

async function oneIteration(i) {
  cleanDb();

  const original = await spawnUntilLine('holder.mjs', [DB], 'LOCKED');
  await killAndAwaitExit(original, 'SIGKILL'); // real crash, awaited for real

  const [b, c] = await Promise.all([raceHolder(DB), raceHolder(DB)]);

  const unexpected = [b, c].filter((r) => r.outcome === 'UNEXPECTED');
  if (unexpected.length) {
    console.log(
      `[FAIL] iteration ${i}: UNEXPECTED outcome (not ordinary contention) -- ` +
        `B=${b.outcome}(${JSON.stringify(b.out)}) C=${c.outcome}(${JSON.stringify(c.out)})`
    );
  }

  const winners = [b, c].filter((r) => r.outcome === 'WON');
  const losers = [b, c].filter((r) => r.outcome === 'LOST');
  const exactlyOneWon = winners.length === 1 && losers.length === 1 && unexpected.length === 0;

  if (!exactlyOneWon && !unexpected.length) {
    console.log(
      `[FAIL] iteration ${i}: B=${b.outcome}(${JSON.stringify(b.out)}) ` +
        `C=${c.outcome}(${JSON.stringify(c.out)})`
    );
  }

  // Await real teardown of whichever process(es) are still holding the
  // lock before the next iteration reuses the file.
  for (const r of winners) if (r.child) await killAndAwaitExit(r.child, 'SIGKILL');

  return exactlyOneWon;
}

async function main() {
  console.log(`=== S0 scenario 2: concurrent crash recovery (${ITERATIONS} iterations) ===`);
  let passes = 0;
  for (let i = 0; i < ITERATIONS; i++) {
    const ok = await oneIteration(i);
    if (ok) passes++;
  }
  console.log(`\n${passes}/${ITERATIONS} iterations had exactly one persistent winner`);
  const overall = passes === ITERATIONS;
  console.log(overall ? '=== SCENARIO 2: PASS ===' : '=== SCENARIO 2: FAIL ===');
  process.exit(overall ? 0 : 1);
}

main();
