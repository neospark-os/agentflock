import { writeFileSync, renameSync, existsSync, closeSync, openSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { join } from 'node:path';
import { MANIFEST_SCHEMA_VERSION, type Manifest, type Nonce } from '../journal/Journal.js';

// The real filesystem-backed half of plan §2's artifact protocol: write to
// a temp path in the SAME directory as the target (so the rename below is
// same-filesystem, which is what makes it atomic on POSIX -- a
// cross-filesystem rename is not atomic), then rename into place. A reader
// polling the target path only ever observes it fully absent or fully
// present; renameSync is a single syscall, so there is no window where a
// partially-written target is visible. This used to be simulated
// in-memory (FakeRuntime just set a JS object field); it now actually
// touches disk, which is what "atomic artifact publication" has to mean
// for the guarantee to be real rather than asserted.
export function publishAtomic(targetPath: string, content: string | Buffer): void {
  const tmpPath = `${targetPath}.tmp-${randomUUID()}`;
  writeFileSync(tmpPath, content);
  renameSync(tmpPath, targetPath);
}

// Filenames are derived from ALL FOUR nonce fields, not just turn_id+role.
// The original version keyed only on `${role}-${turnId}` -- fine within a
// single run of a single stage, but two different runs (or two different
// stages of the same run) sharing one runtime directory would collide on
// the exact same filename, silently overwriting one turn's artifact with
// another's. run_id/stage_id can, depending on config, carry more
// user-influenced text than the orchestrator-generated turn_id -- sanitize
// every segment the same way groupKey.ts treats a user-controlled group
// name: never let unsanitized text reach a filesystem path unescaped.
function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, '_');
}

function baseFilename(nonce: Nonce): string {
  return `${safeSegment(nonce.runId)}__${safeSegment(nonce.stageId)}__${safeSegment(nonce.turnId)}__${nonce.role}`;
}

export interface PublishedTurn {
  artifactPath: string;
  manifestPath: string;
  manifest: Manifest;
  contentHash: string;
}

// Publishes both halves of a turn's output via the same atomic protocol,
// in the plan's specified order: artifact first, then the manifest that
// references it (§2 -- "the completion manifest itself is written the
// same way"). The orchestrator never observes a manifest whose artifact
// isn't already fully on disk, because the manifest can't exist yet.
export function publishTurn(dir: string, nonce: Nonce, artifactContent: string): PublishedTurn {
  const contentHash = createHash('sha256').update(artifactContent, 'utf8').digest('hex');
  const artifactPath = artifactPathFor(dir, nonce);
  publishAtomic(artifactPath, artifactContent);

  const manifest: Manifest = {
    run_id: nonce.runId,
    stage_id: nonce.stageId,
    turn_id: nonce.turnId,
    role: nonce.role,
    content_hash: contentHash,
    schema_version: MANIFEST_SCHEMA_VERSION,
  };
  const manifestPath = manifestPathFor(dir, nonce);
  publishAtomic(manifestPath, JSON.stringify(manifest));

  return { artifactPath, manifestPath, manifest, contentHash };
}

export function manifestPathFor(dir: string, nonce: Nonce): string {
  return join(dir, `${baseFilename(nonce)}.manifest.json`);
}
export function artifactPathFor(dir: string, nonce: Nonce): string {
  return join(dir, `${baseFilename(nonce)}.artifact`);
}
// Where a REAL agent is instructed to write its own output (the
// completion-contract trailer HerdrRuntime appends to every real-agent
// prompt) -- a distinct path from artifactPathFor's own `.artifact`
// target, since that one only ever exists via the atomic
// temp-write-then-rename publish step, never as something an agent's own
// editor writes to directly.
export function agentOutputPathFor(dir: string, nonce: Nonce): string {
  return join(dir, `${baseFilename(nonce)}.agent-output.md`);
}
export function manifestExists(dir: string, nonce: Nonce): boolean {
  return existsSync(manifestPathFor(dir, nonce));
}

// A DURABLE, nonce-keyed record that a dispatch was genuinely delivered --
// deliberately separate from the manifest (which proves the turn
// COMPLETED, not merely that it started). This is what closes the real
// gap a review caught in checkNonceStatus: "no manifest yet" was being
// treated as "prompt not received," which conflates two very different
// facts and made the exact "prompt accepted before the journal's
// 'dispatched' write lands" crash window unrecoverable in practice (the
// manifest essentially never exists yet in that narrow window, so
// reconciliation always guessed "not received" even when it genuinely
// was). For the plain-pane path, the RECEIPT ITSELF is written by the
// remote pane as the literal first action of the dispatched command
// (before running the artifact publisher) -- fully decoupled from
// whatever happens to the orchestrating process afterward, a strictly
// stronger guarantee than anything written from our own process could
// give. `openSync(..., 'wx')` + close is used (not writeFileSync) so this
// stays a trivial, fast, single-syscall-dominated write -- there is
// nothing here worth an atomic temp-rename dance for, since a PARTIAL
// receipt write can only ever read as "receipt absent" (same as never
// dispatched), never as a corrupted false-positive.
export function dispatchReceiptPathFor(dir: string, nonce: Nonce): string {
  return join(dir, `${baseFilename(nonce)}.dispatched`);
}
export function writeDispatchReceipt(dir: string, nonce: Nonce): void {
  try {
    closeSync(openSync(dispatchReceiptPathFor(dir, nonce), 'w'));
  } catch {
    /* best-effort -- a failure here just means reconciliation falls back
       to "can't tell," never a false claim of receipt */
  }
}
export function dispatchReceiptExists(dir: string, nonce: Nonce): boolean {
  return existsSync(dispatchReceiptPathFor(dir, nonce));
}
