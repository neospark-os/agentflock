import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate, applyMigrations, CURRENT_SCHEMA_VERSION, type Migration } from '../src/journal/schema.js';
import { Journal } from '../src/journal/Journal.js';

function version(db: DatabaseSync): number | null {
  const row = db.prepare(`SELECT value FROM schema_meta WHERE key = 'version'`).get() as { value: string } | undefined;
  return row ? parseInt(row.value, 10) : null;
}

test('migrate: a fresh database is stamped with the current schema version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-migrate-fresh-'));
  try {
    const db = new DatabaseSync(join(dir, 'run.db'));
    migrate(db);
    assert.equal(version(db), CURRENT_SCHEMA_VERSION);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrate: running it twice on an already-current database is idempotent (no error, version unchanged)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-migrate-idempotent-'));
  try {
    const db = new DatabaseSync(join(dir, 'run.db'));
    migrate(db);
    assert.equal(version(db), CURRENT_SCHEMA_VERSION);
    assert.doesNotThrow(() => migrate(db));
    assert.equal(version(db), CURRENT_SCHEMA_VERSION, 'a second migrate() call is a no-op, not a re-application');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrate: a database manually created at v1 (no steer_notes table, no index) is upgraded to the current version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-migrate-upgrade-'));
  try {
    const db = new DatabaseSync(join(dir, 'run.db'));
    // Recreate exactly what a real v1 database looked like, WITHOUT going
    // through migrate() -- this is the genuine "old schema in the wild"
    // case, not just re-running the current migrate() twice on a fresh DB.
    db.exec(`
      CREATE TABLE turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL, stage_id TEXT NOT NULL, turn_id TEXT NOT NULL, role TEXT NOT NULL,
        status TEXT NOT NULL, prompt TEXT NOT NULL, manifest_json TEXT, content_hash TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(run_id, stage_id, turn_id, role)
      );
      CREATE TABLE verdicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL, stage_id TEXT NOT NULL, round_index INTEGER NOT NULL,
        context TEXT NOT NULL, decision TEXT NOT NULL, reasons_json TEXT NOT NULL, rubric_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE waiting_human (
        run_id TEXT NOT NULL, stage_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, stage_id)
      );
      CREATE TABLE stage_complete (
        run_id TEXT NOT NULL, stage_id TEXT NOT NULL, completed_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, stage_id)
      );
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('version', '1');
    `);
    // Put a real row in, pre-migration, to prove the upgrade doesn't
    // discard existing data.
    db.prepare(
      `INSERT INTO turns (run_id, stage_id, turn_id, role, status, prompt, created_at, updated_at)
       VALUES ('run-x', 'A', 'round-1', 'builder', 'dispatched', 'do the thing', 1, 1)`
    ).run();

    assert.equal(version(db), 1);
    const indexesBefore = db.prepare(`PRAGMA index_list('turns')`).all() as Array<{ name: string }>;
    assert.equal(indexesBefore.some((i) => i.name === 'idx_turns_run_stage'), false, 'sanity: the v2 index genuinely does not exist yet');

    migrate(db);

    assert.equal(version(db), CURRENT_SCHEMA_VERSION, 'migrate() brought the v1 database up to the current version');
    const indexesAfter = db.prepare(`PRAGMA index_list('turns')`).all() as Array<{ name: string }>;
    assert.equal(indexesAfter.some((i) => i.name === 'idx_turns_run_stage'), true, 'the v2 index now exists');
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<{ name: string }>;
    assert.ok(tables.some((t) => t.name === 'steer_notes'), 'the v2 steer_notes table now exists');

    const preserved = db.prepare(`SELECT * FROM turns WHERE run_id = 'run-x'`).get() as any;
    assert.ok(preserved, 'the pre-migration row survived the upgrade');
    assert.equal(preserved.status, 'dispatched');
    const backfilledRun = db.prepare(`SELECT status FROM runs WHERE run_id = 'run-x'`).get() as { status: string } | undefined;
    assert.equal(backfilledRun?.status, 'accepted', 'v13 admits historical work for reconciliation instead of guessing a terminal outcome');

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Journal: constructing it against an existing v1-only database transparently migrates it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-migrate-journal-'));
  try {
    const dbPath = join(dir, 'run.db');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL, stage_id TEXT NOT NULL, turn_id TEXT NOT NULL, role TEXT NOT NULL,
        status TEXT NOT NULL, prompt TEXT NOT NULL, manifest_json TEXT, content_hash TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(run_id, stage_id, turn_id, role)
      );
      CREATE TABLE verdicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL, stage_id TEXT NOT NULL, round_index INTEGER NOT NULL,
        context TEXT NOT NULL, decision TEXT NOT NULL, reasons_json TEXT NOT NULL, rubric_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE waiting_human (
        run_id TEXT NOT NULL, stage_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, stage_id)
      );
      CREATE TABLE stage_complete (
        run_id TEXT NOT NULL, stage_id TEXT NOT NULL, completed_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, stage_id)
      );
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('version', '1');
    `);
    raw.close();

    // Journal's constructor calls migrate() -- steer note support (a v2
    // feature) must work immediately even though the file predates it.
    const journal = new Journal(dbPath);
    assert.doesNotThrow(() => journal.setSteerNote('run-y', 'A', 'a durable note'));
    assert.equal(journal.getSteerNote('run-y', 'A'), 'a durable note');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrate: a v3 database with an already-APPROVED pending_approval row is backfilled into the new approvals table, not lost', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-migrate-v3-approved-'));
  try {
    const dbPath = join(dir, 'run.db');
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, stage_id TEXT NOT NULL,
        turn_id TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL, prompt TEXT NOT NULL,
        manifest_json TEXT, content_hash TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(run_id, stage_id, turn_id, role));
      CREATE TABLE verdicts (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, stage_id TEXT NOT NULL,
        round_index INTEGER NOT NULL, context TEXT NOT NULL, decision TEXT NOT NULL, reasons_json TEXT NOT NULL,
        rubric_json TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE waiting_human (run_id TEXT NOT NULL, stage_id TEXT NOT NULL, reason TEXT NOT NULL,
        created_at INTEGER NOT NULL, PRIMARY KEY (run_id, stage_id));
      CREATE TABLE stage_complete (run_id TEXT NOT NULL, stage_id TEXT NOT NULL, completed_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, stage_id));
      CREATE TABLE steer_notes (run_id TEXT NOT NULL, stage_id TEXT NOT NULL, note TEXT NOT NULL,
        created_at INTEGER NOT NULL, PRIMARY KEY (run_id, stage_id));
      CREATE TABLE cadence (run_id TEXT PRIMARY KEY, cadence TEXT NOT NULL, revert_at_stage_id TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE pending_approval (run_id TEXT PRIMARY KEY, gate_kind TEXT NOT NULL, stage_id TEXT NOT NULL,
        signature TEXT NOT NULL, status TEXT NOT NULL, detail_json TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('version', '3');
    `);
    // run-approved: a gate the human had ALREADY approved under the old
    // mutable-status design, never consumed before the upgrade.
    raw
      .prepare(
        `INSERT INTO pending_approval (run_id, gate_kind, stage_id, signature, status, detail_json, created_at, updated_at)
         VALUES ('run-approved', 'turn', 'A', 'turn:A:round-1:builder', 'approved', '{"turnId":"round-1","role":"builder"}', 100, 200)`
      )
      .run();
    // run-pending: a gate that was showing but never actually approved --
    // must NOT be backfilled as if it had been.
    raw
      .prepare(
        `INSERT INTO pending_approval (run_id, gate_kind, stage_id, signature, status, detail_json, created_at, updated_at)
         VALUES ('run-pending', 'turn', 'A', 'turn:A:round-1:builder', 'pending', '{"turnId":"round-1","role":"builder"}', 100, 100)`
      )
      .run();
    raw.close();

    const journal = new Journal(dbPath); // constructor runs migrate()

    const approved = journal.getApproval('run-approved', 'turn:A:round-1:builder');
    assert.ok(approved, 'the pre-upgrade approval survived the migration -- the human does not have to approve it again');
    assert.equal(approved!.gateKind, 'turn');
    assert.equal(approved!.stageId, 'A');
    assert.equal(approved!.editedTaskBody, null, 'a v3 row never supported task-body editing, so this must be null, not fabricated');
    assert.equal(approved!.reviewedTaskBodyHash, null, 'v3 never tracked a reviewed-task-body hash either -- null, not fabricated');
    assert.equal(approved!.approvedPromptHash, null, 'nor an approved-prompt hash -- that column did not exist until v6');
    assert.equal(approved!.approvedAt, 200, 'carries forward the v3 row\'s own updated_at as the approval timestamp');

    const pending = journal.getApproval('run-pending', 'turn:A:round-1:builder');
    assert.equal(pending, null, 'a merely-pending (never approved) v3 row must NOT be backfilled as an approval');

    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Shared DDL for a real, already-stamped-v4 database (the exact shape v4's
// own migration produces -- edited_prompt/approved_at only, no hash
// columns, no v5/v6/v7 objects at all). Factored out so both migration
// tests below build the SAME real starting state, not two different
// approximations of it.
function createV4Database(dbPath: string): DatabaseSync {
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, stage_id TEXT NOT NULL,
      turn_id TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL, prompt TEXT NOT NULL,
      manifest_json TEXT, content_hash TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(run_id, stage_id, turn_id, role));
    CREATE INDEX idx_turns_run_stage ON turns(run_id, stage_id);
    CREATE TABLE verdicts (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, stage_id TEXT NOT NULL,
      round_index INTEGER NOT NULL, context TEXT NOT NULL, decision TEXT NOT NULL, reasons_json TEXT NOT NULL,
      rubric_json TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE waiting_human (run_id TEXT NOT NULL, stage_id TEXT NOT NULL, reason TEXT NOT NULL,
      created_at INTEGER NOT NULL, PRIMARY KEY (run_id, stage_id));
    CREATE TABLE stage_complete (run_id TEXT NOT NULL, stage_id TEXT NOT NULL, completed_at INTEGER NOT NULL,
      PRIMARY KEY (run_id, stage_id));
    CREATE TABLE steer_notes (run_id TEXT NOT NULL, stage_id TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL, PRIMARY KEY (run_id, stage_id));
    CREATE TABLE cadence (run_id TEXT PRIMARY KEY, cadence TEXT NOT NULL, revert_at_stage_id TEXT, updated_at INTEGER NOT NULL);
    CREATE TABLE pending_approval (run_id TEXT PRIMARY KEY, gate_kind TEXT NOT NULL, stage_id TEXT NOT NULL,
      signature TEXT NOT NULL, status TEXT NOT NULL, detail_json TEXT NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    -- The REAL v4 shape: edited_prompt/approved_at only, no hash columns yet.
    CREATE TABLE approvals (run_id TEXT NOT NULL, signature TEXT NOT NULL, gate_kind TEXT NOT NULL,
      stage_id TEXT NOT NULL, edited_prompt TEXT, approved_at INTEGER NOT NULL, PRIMARY KEY (run_id, signature));
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO schema_meta (key, value) VALUES ('version', '4');
  `);
  return raw;
}

test('migrate: a database ALREADY STAMPED v4 -- an UN-EDITED approved row (the safe case) survives migration verbatim', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-migrate-v4-unedited-'));
  try {
    const dbPath = join(dir, 'run.db');
    const raw = createV4Database(dbPath);
    raw
      .prepare(
        `INSERT INTO approvals (run_id, signature, gate_kind, stage_id, edited_prompt, approved_at)
         VALUES ('run-v4-unedited', 'turn:A:round-1:builder', 'turn', 'A', NULL, 555)`
      )
      .run();
    raw.close();

    const journal = new Journal(dbPath); // constructor runs migrate(): v4 -> v5 -> v6 -> v7

    const approved = journal.getApproval('run-v4-unedited', 'turn:A:round-1:builder');
    assert.ok(approved, 'an approval that was never edited is safe under the new design regardless of schema shape, so it survives');
    assert.equal(approved!.editedTaskBody, null);
    assert.equal(approved!.reviewedTaskBodyHash, null, 'the v5 column did not exist when this row was written -- null, not fabricated');
    assert.equal(approved!.approvedPromptHash, null, 'nor the v6 column');
    assert.equal(approved!.approvedAt, 555, 'the original approval timestamp is untouched');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrate: a database ALREADY STAMPED v4 -- an EDITED row holding a REAL legacy full prompt (own embedded envelope) is invalidated by v7, forcing re-review', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-migrate-v4-legacy-edit-'));
  try {
    const dbPath = join(dir, 'run.db');
    const raw = createV4Database(dbPath);
    // P1 FIX: this is what a REAL v4/v5-era edited_prompt actually looked
    // like -- under the pre-v6 design, "editing" meant overriding the
    // WHOLE assembled prompt, envelope included. A prior version of this
    // test used an arbitrary string here, which never exercised the real
    // failure mode (a legacy value that, if naively reinterpreted as a
    // v6+ task body, would get a SECOND envelope spliced onto it by
    // assemblePrompt).
    const legacyNonceLine = `nonce: ${JSON.stringify({ runId: 'run-v4-legacy-edit', stageId: 'A', turnId: 'round-1', role: 'builder' })}`;
    const legacyFullPrompt = `please only touch the ledger schema\n${legacyNonceLine}\n[builder turn]`;
    raw
      .prepare(
        `INSERT INTO approvals (run_id, signature, gate_kind, stage_id, edited_prompt, approved_at)
         VALUES ('run-v4-legacy-edit', 'turn:A:round-1:builder', 'turn', 'A', ?, 555)`
      )
      .run(legacyFullPrompt);
    raw.close();

    const journal = new Journal(dbPath); // constructor runs migrate(): v4 -> v5 -> v6 -> v7

    const approved = journal.getApproval('run-v4-legacy-edit', 'turn:A:round-1:builder');
    assert.equal(
      approved,
      null,
      'the legacy edited row is INVALIDATED (deleted), not carried forward as a v6+ task body -- reinterpreting it would splice a second envelope onto an already-complete legacy prompt'
    );

    const events = journal.getAuditEvents('run-v4-legacy-edit');
    const invalidated = events.find((e) => e.eventType === 'approval_invalidated');
    assert.ok(invalidated, 'the invalidation itself is recorded permanently, not silent');
    assert.equal(invalidated!.actor, 'system');
    assert.match(invalidated!.reason ?? '', /re-review/);
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrate: a database ALREADY STAMPED v4 (v4\'s own backfill never re-runs) with an approved pending_approval row and ZERO approvals rows -- v8 recovers it, not just carries forward what v4 already caught', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-migrate-v4-already-stamped-loss-'));
  try {
    const dbPath = join(dir, 'run.db');
    const raw = createV4Database(dbPath); // schema_meta version already = '4'
    // The exact broken state: a real approval was granted while this
    // database was ALREADY running v4 code (the pending_approval row was
    // flipped to 'approved'), but the corresponding `approvals` row was
    // never written -- exactly the "approval durable in one place but not
    // the other" class of bug the append-only table exists to prevent.
    // Because schema_meta already says '4', `applyMigrations`'s
    // `migration.version > current` check skips v4's own up() entirely on
    // this database -- its backfill, which ONLY runs while upgrading FROM
    // BELOW v4, never gets a chance to see this row.
    raw
      .prepare(
        `INSERT INTO pending_approval (run_id, gate_kind, stage_id, signature, status, detail_json, created_at, updated_at)
         VALUES ('run-v4-already-stamped', 'turn', 'A', 'turn:A:round-1:builder', 'approved', '{"turnId":"round-1","role":"builder"}', 100, 777)`
      )
      .run();
    const approvalsCountBefore = (raw.prepare(`SELECT COUNT(*) as c FROM approvals`).get() as any).c;
    assert.equal(approvalsCountBefore, 0, 'sanity: reproducing the EXACT broken state -- zero rows in approvals before migration, despite a real granted approval sitting in pending_approval');
    raw.close();

    const journal = new Journal(dbPath); // constructor runs migrate(): v4 -> v5 -> v6 -> v7 -> v8

    const approved = journal.getApproval('run-v4-already-stamped', 'turn:A:round-1:builder');
    assert.ok(approved, 'v8 recovers the approval that v4\'s own (non-re-running) backfill could never see on an already-stamped-v4 database');
    assert.equal(approved!.gateKind, 'turn');
    assert.equal(approved!.stageId, 'A');
    assert.equal(approved!.editedTaskBody, null, 'pending_approval never stored edited content on its own -- there is nothing to recover but an un-edited decision, the safe case');
    assert.equal(approved!.reviewedTaskBodyHash, null);
    assert.equal(approved!.approvedPromptHash, null);
    assert.equal(approved!.approvedAt, 777, 'carries forward the pending_approval row\'s own updated_at as the approval timestamp');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrate: v8\'s backfill is idempotent -- a database where v4\'s OWN backfill already recovered the row is unaffected by v8 running too', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-migrate-v8-idempotent-'));
  try {
    const dbPath = join(dir, 'run.db');
    // This time the database starts BELOW v4 (v3), so v4's own up() DOES
    // run and its backfill DOES fire -- proving v8 is a safe no-op
    // afterward, not a second conflicting recovery attempt.
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, stage_id TEXT NOT NULL,
        turn_id TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL, prompt TEXT NOT NULL,
        manifest_json TEXT, content_hash TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(run_id, stage_id, turn_id, role));
      CREATE TABLE verdicts (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, stage_id TEXT NOT NULL,
        round_index INTEGER NOT NULL, context TEXT NOT NULL, decision TEXT NOT NULL, reasons_json TEXT NOT NULL,
        rubric_json TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE waiting_human (run_id TEXT NOT NULL, stage_id TEXT NOT NULL, reason TEXT NOT NULL,
        created_at INTEGER NOT NULL, PRIMARY KEY (run_id, stage_id));
      CREATE TABLE stage_complete (run_id TEXT NOT NULL, stage_id TEXT NOT NULL, completed_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, stage_id));
      CREATE TABLE steer_notes (run_id TEXT NOT NULL, stage_id TEXT NOT NULL, note TEXT NOT NULL,
        created_at INTEGER NOT NULL, PRIMARY KEY (run_id, stage_id));
      CREATE TABLE cadence (run_id TEXT PRIMARY KEY, cadence TEXT NOT NULL, revert_at_stage_id TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE pending_approval (run_id TEXT PRIMARY KEY, gate_kind TEXT NOT NULL, stage_id TEXT NOT NULL,
        signature TEXT NOT NULL, status TEXT NOT NULL, detail_json TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('version', '3');
    `);
    raw
      .prepare(
        `INSERT INTO pending_approval (run_id, gate_kind, stage_id, signature, status, detail_json, created_at, updated_at)
         VALUES ('run-v3-to-v8', 'turn', 'A', 'turn:A:round-1:builder', 'approved', '{"turnId":"round-1","role":"builder"}', 100, 999)`
      )
      .run();
    raw.close();

    const journal = new Journal(dbPath); // v3 -> v4 (backfills) -> v5 -> v6 -> v7 -> v8 (no-op for this row)

    const approved = journal.getApproval('run-v3-to-v8', 'turn:A:round-1:builder');
    assert.ok(approved, 'the row v4\'s own backfill already recovered is still present');
    assert.equal(approved!.approvedAt, 999, 'v8 did not clobber the timestamp v4 already wrote -- ON CONFLICT DO NOTHING made it a true no-op');
    assert.equal(journal.getApprovalHistory('run-v3-to-v8').length, 1, 'exactly one row, not a duplicate from v8 re-inserting');
    journal.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('applyMigrations: future-version safety -- refuses to open a database from a NEWER build rather than silently proceeding', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-migrate-future-'));
  try {
    const db = new DatabaseSync(join(dir, 'run.db'));
    db.exec(`CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    db.prepare(`INSERT INTO schema_meta (key, value) VALUES ('version', ?)`).run(String(CURRENT_SCHEMA_VERSION + 1));

    const noopMigrations: Migration[] = [{ version: 1, up: () => {} }];
    assert.throws(
      () => applyMigrations(db, noopMigrations, CURRENT_SCHEMA_VERSION),
      /newer than this build supports/,
      'a database stamped with a version ahead of what this build knows must be refused, not silently treated as already-migrated'
    );
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('applyMigrations: a migration that throws partway through is rolled back, not left half-applied', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-migrate-rollback-'));
  try {
    const db = new DatabaseSync(join(dir, 'run.db'));

    const brokenMigrations: Migration[] = [
      {
        version: 1,
        up: (d) => {
          d.exec(`CREATE TABLE probe (id INTEGER PRIMARY KEY);`);
          d.exec(`INSERT INTO probe (id) VALUES (1);`);
          throw new Error('simulated failure partway through migration 1');
        },
      },
    ];

    assert.throws(() => applyMigrations(db, brokenMigrations, 1), /simulated failure/);

    // The version must NOT have been bumped (so a retry re-attempts from
    // scratch, not from a state that thinks it already succeeded)...
    const versionRow = db.prepare(`SELECT value FROM schema_meta WHERE key = 'version'`).get() as
      | { value: string }
      | undefined;
    assert.equal(versionRow?.value ?? '0', '0', 'version must remain at 0 -- the failed migration must not be recorded as applied');

    // ...and the table the migration started creating must have been
    // rolled back too, not left half-populated for the retry to trip over.
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'probe'`).all();
    assert.equal(tables.length, 0, 'the partially-created table must be rolled back, not left behind');

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('applyMigrations: after a rollback, a corrected retry succeeds cleanly from the same starting version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'af-migrate-retry-'));
  try {
    const db = new DatabaseSync(join(dir, 'run.db'));
    const brokenMigrations: Migration[] = [
      { version: 1, up: () => { throw new Error('boom'); } },
    ];
    assert.throws(() => applyMigrations(db, brokenMigrations, 1));

    const fixedMigrations: Migration[] = [
      { version: 1, up: (d) => d.exec(`CREATE TABLE probe (id INTEGER PRIMARY KEY);`) },
    ];
    assert.doesNotThrow(() => applyMigrations(db, fixedMigrations, 1));
    const row = db.prepare(`SELECT value FROM schema_meta WHERE key = 'version'`).get() as { value: string };
    assert.equal(row.value, '1');
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
