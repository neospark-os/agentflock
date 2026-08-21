// Long-lived process: acquires the exclusive lock and holds it until killed.
// Prints "LOCKED" once acquired, then "ALIVE" every second so a parent can
// observe it resuming normal operation after SIGCONT.
import { tryAcquireWithRetry } from './lock.mjs';

const dbPath = process.argv[2];

try {
  await tryAcquireWithRetry(dbPath);
} catch (err) {
  if (err.retryable) {
    // Exhausted retries against genuine SQLITE_BUSY/SQLITE_LOCKED -- someone
    // else really does hold this group.
    console.log('FAILED_TO_ACQUIRE ' + err.message);
    process.exit(1);
  }
  // Anything else is a real defect (corruption, permissions, bad SQL) and
  // must be visible as such, not folded into "just contention."
  console.log('FATAL_ERROR ' + err.message);
  process.exit(3);
}

console.log('LOCKED');
setInterval(() => console.log('ALIVE'), 1000);
