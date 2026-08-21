// S0 spike, scenario 1 (plan §4): a holder that PAUSES (SIGSTOP) must not
// be treated as dead. A second process's acquisition attempt must fail
// while the holder is stopped, and the holder must still hold its lock
// after SIGCONT -- nothing may have silently taken over while it was frozen.
import { spawn } from 'node:child_process';
import { unlinkSync, existsSync } from 'node:fs';

const DB = '/tmp/af-pause-test.sqlite';
for (const ext of ['', '-journal', '-wal', '-shm']) {
  if (existsSync(DB + ext)) unlinkSync(DB + ext);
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
    child.stderr.on('data', () => {});
    child.on('exit', (code) => {
      if (!out.includes(matchLine)) {
        clearTimeout(timer);
        reject(new Error(`process exited (code ${code}) before "${matchLine}":\n${out}`));
      }
    });
  });
}

function runOnce(script, args) {
  return new Promise((resolve) => {
    const child = spawn('node', [script, ...args]);
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.on('exit', (code) => resolve({ code, out }));
  });
}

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

async function main() {
  console.log('=== S0 scenario 1: pause-safety (SIGSTOP/SIGCONT) ===');

  const holder = await spawnUntilLine('holder.mjs', [DB], 'LOCKED');
  console.log(`[ok] A (pid ${holder.pid}) acquired the lock`);

  process.kill(holder.pid, 'SIGSTOP');
  console.log(`[ok] A SIGSTOP'd`);
  await new Promise((r) => setTimeout(r, 300));

  const attemptWhileStopped = await runOnce('attempt.mjs', [DB]);
  const bFailed = attemptWhileStopped.code === 2 && attemptWhileStopped.out.includes('BUSY');
  console.log(
    bFailed
      ? '[PASS] B could not acquire while A is merely paused (got BUSY, as required)'
      : `[FAIL] B's attempt while A paused returned unexpected result: code=${attemptWhileStopped.code} out=${attemptWhileStopped.out}`
  );

  process.kill(holder.pid, 'SIGCONT');
  console.log(`[ok] A SIGCONT'd`);
  await new Promise((r) => setTimeout(r, 300));

  const attemptAfterResume = await runOnce('attempt.mjs', [DB]);
  const stillHeld = attemptAfterResume.code === 2 && attemptAfterResume.out.includes('BUSY');
  console.log(
    stillHeld
      ? '[PASS] A still holds the lock after resuming -- nothing took over while it was frozen'
      : `[FAIL] Lock state after resume was unexpected: code=${attemptAfterResume.code} out=${attemptAfterResume.out}`
  );

  await killAndAwaitExit(holder, 'SIGTERM');

  const overall = bFailed && stillHeld;
  console.log(overall ? '\n=== SCENARIO 1: PASS ===' : '\n=== SCENARIO 1: FAIL ===');
  process.exit(overall ? 0 : 1);
}

main();
