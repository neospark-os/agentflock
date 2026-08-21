import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { BenchmarkRecord } from './autoModeGate.js';

interface BenchmarkStoreFile {
  records: Record<string, BenchmarkRecord>;
}

function readStore(path: string): BenchmarkStoreFile {
  if (!existsSync(path)) return { records: {} };
  return JSON.parse(readFileSync(path, 'utf8')) as BenchmarkStoreFile;
}

// Review finding ("benchmark record can be fabricated"): GroupRunner used
// to accept a caller-supplied BenchmarkRecord object directly -- nothing
// stopped a caller from constructing one with whatever pass/fail numbers
// it wanted and handing it straight to assertAutoModeAllowed. This module
// is the fix: a durable, on-disk store that GroupRunner only ever READS
// from (see readBenchmarkRecord), and that only ONE function in this
// entire codebase ever writes to -- writeBenchmarkRecord, called
// exclusively by runRealReplayAndPersist (runRealReplay.ts), which
// generates the record by actually calling a real Coordinator against the
// labelled replay suite. A caller can point a group at a DIFFERENT store
// file (a deployment/config choice, e.g. which coordinator version's
// results to trust) but there is no code path to inject arbitrary numbers
// into what that file says.
export function writeBenchmarkRecord(path: string, record: BenchmarkRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  const store = readStore(path);
  store.records[record.coordinatorVersion] = record;
  // Same atomic temp-write-then-rename discipline as
  // src/artifact/publish.ts -- a crash mid-write must never leave a
  // half-written/corrupt store file for the next reader to trust.
  const tmpPath = `${path}.tmp-${randomUUID()}`;
  writeFileSync(tmpPath, JSON.stringify(store, null, 2));
  renameSync(tmpPath, path);
}

export function readBenchmarkRecord(path: string, coordinatorVersion: string): BenchmarkRecord | null {
  if (!existsSync(path)) return null;
  const store = readStore(path);
  return store.records[coordinatorVersion] ?? null;
}
