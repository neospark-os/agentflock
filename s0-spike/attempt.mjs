// Short-lived process: makes an acquisition attempt (through the SAME
// retry-wrapped path production code would use -- per second-round review,
// a probe using a bare single-shot attempt doesn't match real behavior) and
// reports the outcome, then releases and exits. Used to check whether a
// holder still owns the group without becoming a persistent owner itself.
import { tryAcquireWithRetry } from './lock.mjs';

const dbPath = process.argv[2];

try {
  const result = await tryAcquireWithRetry(dbPath);
  console.log('ACQUIRED');
  result.db.exec('ROLLBACK;');
  result.db.close();
  process.exit(0);
} catch (err) {
  if (err.retryable) {
    console.log('BUSY ' + err.message);
    process.exit(2);
  }
  console.log('FATAL_ERROR ' + err.message);
  process.exit(3);
}
