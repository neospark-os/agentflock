import { DatabaseSync } from 'node:sqlite';

// Ported from s0-spike/lock.mjs, which validated this design against real
// pause (SIGSTOP/SIGCONT) and concurrent-crash (kill -9) scenarios --
// 180/180 clean crash-recovery trials, zero double-acquires in any run.
// See plan §3.2 for why this shape (per-group <group_key>.owner.sqlite,
// held open under BEGIN EXCLUSIVE for the daemon's lifetime) superseded a
// TTL heartbeat lease (unsafe under pause) and a Unix-socket ownership
// scheme (had its own unlink-then-bind crash-recovery race).

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

export interface AcquireResult {
  db: DatabaseSync;
  acquired: true;
}
export interface AcquireFailure {
  db: null;
  acquired: false;
  error: Error;
}

interface SqliteError extends Error {
  errcode?: number;
  retryable?: boolean;
}

function isRetryableContention(err: unknown): boolean {
  const e = err as SqliteError | undefined;
  return !!e && (e.errcode === SQLITE_BUSY || e.errcode === SQLITE_LOCKED);
}

export function tryAcquire(dbPath: string): AcquireResult | AcquireFailure {
  const db = new DatabaseSync(dbPath);
  try {
    // Contention can surface on ANY statement here, not just BEGIN
    // EXCLUSIVE -- a second connection can hit SQLITE_BUSY on the very
    // first PRAGMA if a holder already has the file exclusively locked.
    db.exec('PRAGMA journal_mode=DELETE;');
    db.exec('PRAGMA busy_timeout=0;');
    db.exec('BEGIN EXCLUSIVE;');
    return { db, acquired: true };
  } catch (err) {
    try {
      db.close();
    } catch {
      /* already unusable, ignore */
    }
    return { db: null, acquired: false, error: err as Error };
  }
}

export interface RetryOptions {
  retries?: number;
  delayMs?: number;
}

// A real crash (kill -9) mid-transaction leaves a hot rollback journal on
// disk. Recovering that journal on next open involves SQLite's own internal
// locking, and a momentary collision *during that recovery* -- not real
// ownership contention -- can fail a fresh acquisition attempt that would
// have succeeded a few ms later. This is a liveness gap, not a safety gap:
// it never produced a double-acquire in S0. Only SQLITE_BUSY/SQLITE_LOCKED
// are retried; anything else (corruption, permissions, a bug in our own
// SQL) throws immediately, tagged .retryable = false.
export async function tryAcquireWithRetry(
  dbPath: string,
  { retries = 5, delayMs = 20 }: RetryOptions = {}
): Promise<AcquireResult> {
  let last: AcquireResult | AcquireFailure | undefined;
  for (let i = 0; i <= retries; i++) {
    last = tryAcquire(dbPath);
    if (last.acquired) return last;
    if (!isRetryableContention(last.error)) {
      const err = last.error as SqliteError;
      err.retryable = false;
      throw err;
    }
    if (i < retries) await new Promise((r) => setTimeout(r, delayMs));
  }
  const err = (last as AcquireFailure).error as SqliteError;
  err.retryable = true;
  throw err;
}

export function release(held: AcquireResult): void {
  try {
    held.db.exec('ROLLBACK;');
  } catch {
    /* connection may already be dead (e.g. the process is exiting) */
  }
  try {
    held.db.close();
  } catch {
    /* already closed */
  }
}
