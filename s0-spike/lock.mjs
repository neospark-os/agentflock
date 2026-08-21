import { DatabaseSync } from 'node:sqlite';

// SQLite result codes for genuine contention -- the only cases worth
// retrying. Anything else (corruption, permissions, a programming error in
// our own SQL) must propagate, not be silently retried into a false "busy".
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

function isRetryableContention(err) {
  return err && (err.errcode === SQLITE_BUSY || err.errcode === SQLITE_LOCKED);
}

export function tryAcquire(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    // Contention can surface on ANY statement here, not just BEGIN
    // EXCLUSIVE -- a second connection can hit SQLITE_BUSY on the very
    // first PRAGMA if a holder already has the file exclusively locked.
    // Found empirically during S0; the plan's prose didn't say which
    // statement throws, so the whole sequence must be guarded.
    db.exec('PRAGMA journal_mode=DELETE;');
    db.exec('PRAGMA busy_timeout=0;');
    db.exec('BEGIN EXCLUSIVE;');
    return { db, acquired: true };
  } catch (err) {
    try { db.close(); } catch { /* already unusable, ignore */ }
    return { db: null, acquired: false, error: err };
  }
}

// Found during S0: a real crash (kill -9) mid-transaction leaves a hot
// rollback journal on disk. SQLite's own hot-journal recovery on next open
// involves internal locking, and a momentary collision *during that
// recovery* -- not real ownership contention -- can fail BOTH racers, not
// just the loser. This is a liveness gap, not a safety gap: it never
// produced a double-acquire in any run, only an occasional spurious
// double-failure right after a crash. A few short retries absorbs the
// recovery window without reintroducing anything TTL-like.
//
// Hardened per second-round review: only SQLITE_BUSY/SQLITE_LOCKED are
// retried. Any other error (corruption, permissions, a bug in our own SQL)
// throws immediately, tagged .retryable = false, so a caller never mistakes
// a real defect for ordinary contention. Retries exhausted on genuine
// contention throws too, tagged .retryable = true, so callers can tell
// "this really is just busy" apart from "something is actually broken."
export async function tryAcquireWithRetry(dbPath, { retries = 5, delayMs = 20 } = {}) {
  let last;
  for (let i = 0; i <= retries; i++) {
    last = tryAcquire(dbPath);
    if (last.acquired) return last;
    if (!isRetryableContention(last.error)) {
      const err = last.error || new Error('acquisition failed with no error object');
      err.retryable = false;
      throw err;
    }
    if (i < retries) await new Promise((r) => setTimeout(r, delayMs));
  }
  const err = last.error || new Error('exhausted retries with no error object');
  err.retryable = true;
  throw err;
}
