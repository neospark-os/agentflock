// Durable journal schema (plan §2/§3.2). One SQLite file per group, opened
// via node:sqlite. Deliberately a SEPARATE connection/file from the
// per-group <group_key>.owner.sqlite ownership lock (src/ownership/lock.ts)
// -- mixing lock-holding and data-writing in one connection would mean
// every journal write contends with the exclusive lock it's supposed to
// just be proving, for no benefit.
//
// Real migration machinery, not a version constant nobody reads: each
// migration is applied in order, exactly once, tracked in schema_meta.
// migrate() is idempotent -- safe to call on every Journal construction,
// whether the DB is brand new, already at the current version, or sitting
// at an older version from a previous release. See test/journal.migration.test.ts
// for a genuine old-schema-upgrade test, not just a fresh-DB smoke test.
type Executable = { exec(sql: string): void; prepare(sql: string): any };

export interface Migration {
  version: number;
  up(db: Executable): void;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS turns (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL,
          stage_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          role TEXT NOT NULL,
          status TEXT NOT NULL, -- 'dispatch_pending' | 'dispatched' | 'manifest_accepted'
          prompt TEXT NOT NULL,
          manifest_json TEXT,
          content_hash TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(run_id, stage_id, turn_id, role)
        );

        CREATE TABLE IF NOT EXISTS verdicts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL,
          stage_id TEXT NOT NULL,
          round_index INTEGER NOT NULL,
          context TEXT NOT NULL, -- 'round' | 'clean_audit'
          decision TEXT NOT NULL,
          reasons_json TEXT NOT NULL,
          rubric_json TEXT,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS waiting_human (
          run_id TEXT NOT NULL,
          stage_id TEXT NOT NULL,
          reason TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (run_id, stage_id)
        );

        CREATE TABLE IF NOT EXISTS stage_complete (
          run_id TEXT NOT NULL,
          stage_id TEXT NOT NULL,
          completed_at INTEGER NOT NULL,
          PRIMARY KEY (run_id, stage_id)
        );
      `);
    },
  },
  {
    version: 2,
    up(db) {
      // Query-shape support for recovery/resume, which walks by
      // (run_id, stage_id) far more often than by primary key.
      db.exec(`CREATE INDEX IF NOT EXISTS idx_turns_run_stage ON turns(run_id, stage_id);`);
      // Durable steer notes (plan §3.2): a note set by an 'interrupt'
      // verdict must survive a crash between being decided and being
      // embedded in both agents' next prompts -- an in-memory-only field
      // on the orchestrator loses it the instant the process dies.
      db.exec(`
        CREATE TABLE IF NOT EXISTS steer_notes (
          run_id TEXT NOT NULL,
          stage_id TEXT NOT NULL,
          note TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (run_id, stage_id)
        );
      `);
    },
  },
  {
    version: 3,
    up(db) {
      // Control cadence + durable approval gates (human feedback,
      // 2026-08-20): milestone/round/turn cadence and any pending
      // approval it produces must be journal state, not in-memory --
      // otherwise a restart could bypass a gate a human was mid-review on,
      // or duplicate a prompt that was already sent before the crash.
      // One row per run: a run only ever has ONE cadence and is blocked on
      // at most ONE thing at a time.
      db.exec(`
        CREATE TABLE IF NOT EXISTS cadence (
          run_id TEXT PRIMARY KEY,
          cadence TEXT NOT NULL, -- 'milestone' | 'round' | 'turn'
          revert_at_stage_id TEXT,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS pending_approval (
          run_id TEXT PRIMARY KEY,
          gate_kind TEXT NOT NULL, -- 'turn' | 'round' | 'milestone'
          stage_id TEXT NOT NULL,
          signature TEXT NOT NULL,
          status TEXT NOT NULL, -- 'pending' | 'approved'
          detail_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    version: 4,
    up(db) {
      // Approval-integrity fixes (review round, 2026-08-20):
      //
      // The v3 design made `pending_approval`'s row the ONLY record that a
      // gate was ever approved -- approving it flipped a mutable status
      // field, and "proceeding" DELETED the row as part of deciding to
      // proceed, before the action it authorized (a dispatch, a stage
      // advance) was itself durable. A crash in that exact window lost the
      // only evidence the approval had ever happened, so the human would
      // be asked to approve the SAME thing again after a restart -- not a
      // narrow race, a real, reproducible bug. Worse, because only one
      // mutable row exists per run, a stale already-approved row for gate
      // A could be misread as authorizing an unrelated gate B that
      // happened to become current afterward.
      //
      // Fixed with an APPEND-ONLY `approvals` table, keyed by the gate's
      // own signature (immutable, unique per real occurrence -- a given
      // round number or stage only ever exists once). A row here is
      // permanent proof "signature X was approved" that nothing ever
      // deletes, so gate-checking logic just asks "does a row for THIS
      // exact signature exist" -- correctness no longer depends on
      // deleting the right mutable row at the right synchronized moment,
      // and mixing up which gate is "current" can no longer misauthorize
      // a different one. This also directly gives approval AUDIT HISTORY
      // (every approval ever granted, permanently, with who/when/any
      // edited prompt) instead of nothing surviving consumption.
      //
      // `edited_prompt` supports turn-gate prompt editing: a human
      // reviewing a 'turn' gate can inspect AND override the prompt before
      // approving (plan feedback: "inspect/edit the prompt, approve").
      db.exec(`
        CREATE TABLE IF NOT EXISTS approvals (
          run_id TEXT NOT NULL,
          signature TEXT NOT NULL,
          gate_kind TEXT NOT NULL,
          stage_id TEXT NOT NULL,
          edited_prompt TEXT,
          approved_at INTEGER NOT NULL,
          PRIMARY KEY (run_id, signature)
        );
      `);
      // P1 FIX (review round, 2026-08-20): the first cut of this
      // migration created the new table but never carried forward what
      // the OLD design's mutable status flag already recorded -- a v3
      // database that had a genuinely-approved-but-not-yet-consumed
      // pending_approval row (status='approved') would upgrade straight
      // into having NO corresponding row in the new table at all, so the
      // human's already-granted approval would silently vanish and the
      // system would ask them to approve the same gate again. Backfilled
      // directly here, in the same migration, in the same transaction --
      // not a follow-up data-fix script, which could itself be skipped or
      // run against the wrong environment. Only 'approved' rows are
      // carried forward; a merely 'pending' row was never actually
      // approved and must still require a real approval post-upgrade.
      db.exec(`
        INSERT INTO approvals (run_id, signature, gate_kind, stage_id, edited_prompt, approved_at)
        SELECT run_id, signature, gate_kind, stage_id, NULL, updated_at
        FROM pending_approval
        WHERE status = 'approved'
        ON CONFLICT(run_id, signature) DO NOTHING;
      `);
    },
  },
  {
    version: 5,
    up(db) {
      // Approval binding + audit trail (review round, 2026-08-20):
      //
      // `reviewed_prompt_hash` binds an approval to the EXACT prompt text
      // that was current when the human reviewed it, not just to the
      // gate's signature. Without this, a non-edited approval ("approve
      // as-is") only proved "the human approved SOME prompt for this
      // signature" -- if the default prompt that would actually be
      // dispatched somehow differed by the time execution reached it
      // (composePrompt fed a different steer note, a future prompt
      // template change, etc.), the system would silently dispatch text
      // the human never actually saw. Checked at dispatch time
      // (Orchestrator.checkTurnGate): a hash mismatch is treated as "this
      // is no longer the proposal that was approved" and re-gates with
      // the new prompt, rather than trusting the old approval to cover
      // different content.
      db.exec(`ALTER TABLE approvals ADD COLUMN reviewed_prompt_hash TEXT;`);

      // A genuine, permanent audit log -- broader than `approvals` (which
      // only records grants). Captures who did what and why: cadence
      // changes (human-initiated), automatic transitions (cadence
      // reversion, a gate relaxing past itself when cadence changed),
      // and every approval grant with the hash of what was actually
      // approved. `actor` distinguishes a human-initiated event from one
      // the orchestrator made on its own (e.g. an automatic revert).
      db.exec(`
        CREATE TABLE IF NOT EXISTS audit_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL,
          event_type TEXT NOT NULL, -- 'approval_granted' | 'cadence_changed' | 'cadence_reverted' | 'gate_relaxed'
          actor TEXT NOT NULL, -- 'human' | 'system'
          reason TEXT,
          detail_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_audit_events_run ON audit_events(run_id, created_at);
      `);
    },
  },
  {
    version: 6,
    up(db) {
      // Task-body/envelope split (design correction, review round,
      // 2026-08-20): `promptEnvelopeIntact` (v5) checked the edited
      // prompt for two required SUBSTRINGS -- but a substring check can
      // never fully rule out the envelope being duplicated, moved to a
      // different position, or interleaved with attacker-controlled text
      // that merely also contains a matching substring. The actual fix is
      // structural, not a stronger check: a human now edits only a TASK
      // BODY field; the nonce/protocol envelope is generated exclusively
      // by AgentFlock and spliced onto the task body at a fixed position
      // every time, so there is no longer any code path by which edited
      // text could touch the envelope at all.
      //
      // Columns renamed to match what they actually hold now:
      //   edited_prompt        -> edited_task_body        (just the task
      //                                                     body, never a
      //                                                     full prompt)
      //   reviewed_prompt_hash -> reviewed_task_body_hash  (hash of the
      //                                                     TASK BODY shown
      //                                                     at review time,
      //                                                     not the whole
      //                                                     prompt)
      // New column: approved_prompt_hash -- the hash of the FULL prompt
      // (envelope + whichever task body was actually authorized) at the
      // moment of approval. Storing both hashes keeps "what was reviewed"
      // and "what was approved to be dispatched" as two distinct,
      // permanent facts, not one field doing double duty.
      db.exec(`ALTER TABLE approvals RENAME COLUMN edited_prompt TO edited_task_body;`);
      db.exec(`ALTER TABLE approvals RENAME COLUMN reviewed_prompt_hash TO reviewed_task_body_hash;`);
      db.exec(`ALTER TABLE approvals ADD COLUMN approved_prompt_hash TEXT;`);
    },
  },
  {
    version: 7,
    up(db) {
      // P1 FIX (review round, 2026-08-20): v6's rename was correct as far
      // as it went -- but a REAL pre-v6 database's `edited_prompt` column
      // held what "edited prompt" meant under the OLD design: a full
      // assembled prompt, envelope and all (e.g. "please only touch the
      // ledger\nnonce: {...}\n[builder turn]"), because task-body/envelope
      // splitting didn't exist yet. Blindly renaming that column and
      // treating its contents as a v6+ TASK BODY is unsafe: v6+ dispatch
      // logic (Orchestrator.checkTurnGate) splices a FRESH envelope onto
      // whatever `edited_task_body` holds via assemblePrompt(envelope,
      // taskBody) -- fed a legacy full prompt, that produces a prompt with
      // the envelope appearing TWICE (once already embedded in the legacy
      // text, once freshly appended), which is exactly the
      // moved/duplicated-envelope failure mode the task-body split was
      // built to make structurally impossible. It slipped back in at the
      // migration boundary instead of the edit boundary.
      //
      // There is no way to safely auto-repair this data -- we cannot tell
      // an intentional legacy edit apart from arbitrary text, so
      // reinterpreting it (e.g. by trying to strip out what looks like an
      // envelope) risks a different kind of silent corruption. Instead:
      // FORCE RE-REVIEW. Any row whose edited_task_body is non-null AND
      // whose reviewed_task_body_hash is null is unambiguously a survivor
      // of a pre-v6 edit (every v6+ recordApprovalDecision call always
      // writes reviewedTaskBodyHash alongside editedTaskBody in the same
      // transaction, so that combination cannot occur any other way) --
      // such a row is deleted outright, which makes it invisible to
      // Orchestrator.checkTurnGate (getApproval returns null for it), so
      // the very next check re-gates the turn as if it had never been
      // approved, presenting a human with a fresh, correctly-composed
      // prompt to review under the current design. The deletion itself is
      // recorded permanently in audit_events, not silent.
      const legacy = db
        .prepare(`SELECT run_id, signature FROM approvals WHERE edited_task_body IS NOT NULL AND reviewed_task_body_hash IS NULL`)
        .all() as Array<{ run_id: string; signature: string }>;
      const now = Date.now();
      const del = db.prepare(`DELETE FROM approvals WHERE run_id = ? AND signature = ?`);
      const auditInsert = db.prepare(
        `INSERT INTO audit_events (run_id, event_type, actor, reason, detail_json, created_at) VALUES (?, 'approval_invalidated', 'system', ?, ?, ?)`
      );
      for (const row of legacy) {
        del.run(row.run_id, row.signature);
        auditInsert.run(
          row.run_id,
          'a pre-v6 edited approval could not be safely reinterpreted as a task body (it may contain a full legacy prompt, including its own envelope) -- invalidated to force re-review under the current design',
          JSON.stringify({ signature: row.signature }),
          now
        );
      }
    },
  },
  {
    version: 8,
    up(db) {
      // P1 FIX (review round, 2026-08-20): v4's backfill only runs when a
      // database is upgrading FROM BELOW v4 -- `applyMigrations` skips any
      // migration whose version is not strictly greater than the
      // database's current version. A database that was already stamped
      // v4 -- meaning it ran real v4-era code for a while BEFORE later
      // being upgraded further -- never has v4's own `up()` re-executed,
      // so an approval that was granted (pending_approval.status =
      // 'approved') under that v4-era code, but whose corresponding
      // `approvals` row was never written (the exact "approval deleted/
      // never durable" class of bug the append-only table exists to
      // prevent), is invisible to every migration from v5 through v7 --
      // none of them look at `pending_approval` at all, only `approvals`.
      // The human's already-granted approval silently vanishes on
      // upgrade, and the system re-asks for something already decided --
      // precisely the failure v4's backfill was written to prevent, just
      // hitting a database that skipped straight past the one migration
      // step that knew to look for it.
      //
      // Fixed by re-running the SAME backfill here, unconditionally, for
      // every database regardless of whether v4's own up() ever ran for
      // it. It's the identical INSERT ... SELECT ... WHERE status =
      // 'approved' ... ON CONFLICT DO NOTHING as v4's -- safe to run even
      // on a database where v4's backfill (or v8 itself) already ran
      // (idempotent no-op via the conflict clause), and safe on a
      // database that never had a `pending_approval.status = 'approved'`
      // row to find (the SELECT simply returns nothing). Note
      // `pending_approval` never stored an edited-content value on its
      // own (only `approvals` did, and that's exactly the row that's
      // missing here) -- so, like v4's original backfill, this can only
      // ever recover an UN-EDITED approval, never fabricate edited
      // content that was never durably captured anywhere. That's the
      // safe case (see v7's note): no legacy-envelope risk, since there
      // is no edited task body to reinterpret.
      db.exec(`
        INSERT INTO approvals (run_id, signature, gate_kind, stage_id, edited_task_body, reviewed_task_body_hash, approved_prompt_hash, approved_at)
        SELECT run_id, signature, gate_kind, stage_id, NULL, NULL, NULL, updated_at
        FROM pending_approval
        WHERE status = 'approved'
        ON CONFLICT(run_id, signature) DO NOTHING;
      `);
    },
  },
  {
    // Integrated-PR2 review finding: HerdrRuntime's agentId->pane mapping
    // lived ONLY in an in-memory Map, so a daemon restart genuinely lost
    // it -- a fresh HerdrRuntime had no way to know builder/reviewer
    // already had real panes/agents running, and would either fail on an
    // unknown agentId or be forced to spawn duplicates. Agents are
    // per-GROUP (one journal per group), spawned once and reused across a
    // group's whole lifetime -- not per-run -- so this is deliberately
    // NOT scoped by run_id the way `turns` is.
    version: 9,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS agents (
          agent_id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          role TEXT,
          pane_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          real INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    // PR3: the durable, orchestrator-owned finding registry (plan §3.3).
    // A finding_id must stay stable across rounds so "is this the same
    // finding reworded" is actually checkable -- that requires a durable
    // record to fuzzy-match new proposals against, not just an in-memory
    // map that dies with the process between rounds (a crash mid-stage
    // must not reset id allocation or lose the ability to recognize a
    // repeat).
    version: 10,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS findings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL,
          stage_id TEXT NOT NULL,
          finding_id TEXT NOT NULL,
          file TEXT NOT NULL,
          line INTEGER NOT NULL,
          rule TEXT NOT NULL,
          severity TEXT NOT NULL,
          status TEXT NOT NULL,
          first_round INTEGER NOT NULL,
          last_round INTEGER NOT NULL,
          UNIQUE(run_id, stage_id, finding_id)
        );
      `);
    },
  },
  {
    // PR3-continuation review finding: `agents` (schema v9) had no
    // constraint tying a role to at most one row -- GroupRunner.ensureAgents
    // reads "the current agent for this role" via a linear scan
    // (`listAgents().find(a => a.role === role)`), and after a replacement
    // (a lost pane forcing a fresh spawn) the STALE row was never deleted,
    // so two rows could exist for the same role. Worse, `listAgents` orders
    // by created_at ASC, so `.find()` kept returning the OLDEST (stale) row
    // forever, not the replacement -- a real, reproducible "reconnect to
    // the wrong agent" bug, not just a theoretical duplicate-row risk. A
    // partial unique index (role can legitimately be NULL for a non-role
    // agent, and SQLite treats every NULL as distinct, so this only
    // constrains rows that actually claim a role) makes "at most one agent
    // per role" a real, enforced invariant rather than an unenforced
    // convention -- see Journal.replaceAgentForRole, which performs the
    // actual role-reassignment as one transaction.
    version: 11,
    up(db) {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_role ON agents(role) WHERE role IS NOT NULL;`);
    },
  },
  {
    // PR3-continuation: supervised-mode demotion (plan §3.5's "automatic
    // demotion to shadow on any observed false-clean"). A human rejecting
    // a supervised clean_audit verdict that would otherwise have completed
    // the stage IS a live false-clean catch -- the whole system (mechanical
    // predicate + coordinator) was about to accept something wrong. That
    // fact must survive a restart and durably override whatever mode this
    // run was constructed with, which an in-memory Orchestrator field
    // cannot do. One row per run (a run has exactly one current effective
    // mode override, or none).
    version: 12,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mode_state (
          run_id TEXT PRIMARY KEY,
          mode TEXT NOT NULL,
          reason TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    // Durable run lifecycle (Flue-inspired accepted-work contract): a
    // run's outcome is an explicit journal fact, never inferred from an
    // empty approval cache, pane state, or the absence of more turns.
    // Attempts are deliberately separate from logical rounds: restarting
    // the controller or retrying a transient integration boundary must
    // not consume a builder/reviewer round or disguise what happened.
    version: 13,
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS runs (
          run_id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          abort_requested INTEGER NOT NULL DEFAULT 0,
          current_stage_id TEXT,
          terminal_reason TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          settled_at INTEGER
        );

        CREATE TABLE IF NOT EXISTS run_attempts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL,
          attempt_index INTEGER NOT NULL,
          status TEXT NOT NULL,
          reason TEXT,
          started_at INTEGER NOT NULL,
          finished_at INTEGER,
          UNIQUE(run_id, attempt_index)
        );
        CREATE INDEX IF NOT EXISTS idx_run_attempts_run ON run_attempts(run_id, attempt_index);

        CREATE TABLE IF NOT EXISTS lifecycle_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL,
          stage_id TEXT,
          turn_id TEXT,
          attempt_index INTEGER,
          event_type TEXT NOT NULL,
          actor TEXT NOT NULL,
          detail_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_lifecycle_events_run ON lifecycle_events(run_id, id);
      `);

      // Existing journals predate an explicit run row. Admit every run
      // discoverable from durable tables as non-terminal `accepted`; the
      // supervisor will reconcile it against its configured stage list on
      // startup. Guessing `completed` here from incomplete historical
      // evidence would recreate the very inference this migration removes.
      db.exec(`
        INSERT INTO runs (run_id, status, abort_requested, created_at, updated_at)
        SELECT run_id, 'accepted', 0, MIN(ts), MIN(ts)
        FROM (
          SELECT run_id, created_at AS ts FROM turns
          UNION ALL SELECT run_id, created_at AS ts FROM waiting_human
          UNION ALL SELECT run_id, completed_at AS ts FROM stage_complete
          UNION ALL SELECT run_id, updated_at AS ts FROM cadence
        ) historical_runs
        GROUP BY run_id
        ON CONFLICT(run_id) DO NOTHING;
      `);
    },
  },
  {
    // A steer is promised to BOTH roles' next prompts. A bare note cannot
    // express that across replay: resuming an already-finished round used
    // to clear a newly-entered human steer before either next turn saw it.
    // Persist the independently-derived target turn for each role so
    // replay, mid-round steering, and restart all agree on delivery.
    version: 14,
    up(db) {
      db.exec(`ALTER TABLE steer_notes ADD COLUMN builder_target_turn_id TEXT;`);
      db.exec(`ALTER TABLE steer_notes ADD COLUMN reviewer_target_turn_id TEXT;`);
    },
  },
];

export const CURRENT_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

function getVersion(db: Executable & { prepare: any }): number {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  const row = db.prepare(`SELECT value FROM schema_meta WHERE key = 'version'`).get() as { value: string } | undefined;
  return row ? parseInt(row.value, 10) : 0;
}

function setVersion(db: Executable & { prepare: any }, version: number): void {
  db.prepare(
    `INSERT INTO schema_meta (key, value) VALUES ('version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(String(version));
}

// The generic engine, exported separately from migrate() so it can be
// tested against an arbitrary migrations list -- including deliberately
// broken ones -- without needing to sabotage the real schema to prove the
// transaction/rollback and future-version-safety behavior. migrate()
// (below) is just this applied to the real MIGRATIONS list.
export function applyMigrations(db: Executable & { prepare: any }, migrations: Migration[], currentSchemaVersion: number): void {
  let current = getVersion(db);

  // Future-version safety: a database created by a NEWER build than this
  // one carries schema this code was never written to understand. Silently
  // continuing (the old behavior -- every migration's `version > current`
  // check is simply always false, so the loop was a harmless no-op) would
  // let an older build operate on a schema it doesn't know about, which is
  // exactly the kind of thing that corrupts data without ever raising an
  // error. Refuse outright instead, with a message that says what's wrong.
  if (current > currentSchemaVersion) {
    throw new Error(
      `journal database is at schema version ${current}, newer than this build supports ` +
        `(${currentSchemaVersion}). Refusing to open it with an older build -- upgrade agentflock, ` +
        `or point at a different journal.`
    );
  }

  for (const migration of migrations) {
    if (migration.version > current) {
      // Transactional: a migration that throws partway through (e.g. its
      // 3rd of 5 statements fails) must not leave the database in a
      // half-migrated state with schema_meta still claiming the OLD
      // version -- that combination (some new objects exist, but the
      // version number says they don't) is worse than either extreme on
      // its own, and a naive retry could then fail differently against
      // its own leftover partial state instead of cleanly re-attempting
      // from the last-known-good version.
      db.exec('BEGIN IMMEDIATE;');
      try {
        migration.up(db);
        setVersion(db, migration.version);
        db.exec('COMMIT;');
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }
      current = migration.version;
    }
  }
}

export function migrate(db: Executable & { prepare: any }): void {
  applyMigrations(db, MIGRATIONS, CURRENT_SCHEMA_VERSION);
}
