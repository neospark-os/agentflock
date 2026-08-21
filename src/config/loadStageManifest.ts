import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import type { StageManifestConfig, StageSpecConfig, VerificationCommandConfig } from './types.js';

class StageManifestError extends Error {
  constructor(message: string) {
    super(`agentflock stage manifest: ${message}`);
    this.name = 'StageManifestError';
  }
}

function parseAcceptanceCommands(v: unknown, field: string): VerificationCommandConfig[] {
  if (!Array.isArray(v)) throw new StageManifestError(`"${field}" must be an array`);
  return v.map((entry, i) => {
    if (!entry || typeof entry !== 'object') throw new StageManifestError(`"${field}[${i}]" must be an object`);
    const e = entry as Record<string, unknown>;
    if (typeof e.command !== 'string' || e.command.length === 0) throw new StageManifestError(`"${field}[${i}].command" must be a non-empty string`);
    if (!Array.isArray(e.args) || !e.args.every((a) => typeof a === 'string')) {
      throw new StageManifestError(`"${field}[${i}].args" must be an array of strings`);
    }
    return { command: e.command, args: e.args as string[] };
  });
}

function parseStage(raw: unknown, index: number): StageSpecConfig {
  if (!raw || typeof raw !== 'object') throw new StageManifestError(`stages[${index}] must be an object`);
  const s = raw as Record<string, unknown>;
  if (typeof s.id !== 'string' || s.id.length === 0) throw new StageManifestError(`stages[${index}].id must be a non-empty string`);
  if (typeof s.scope !== 'string' || s.scope.length === 0) throw new StageManifestError(`stages[${index}].scope must be a non-empty string`);
  const acceptanceCommands = parseAcceptanceCommands(s.acceptance_commands ?? [], `stages[${index}].acceptance_commands`);
  if (!Array.isArray(s.paths) || !s.paths.every((p) => typeof p === 'string')) {
    throw new StageManifestError(`stages[${index}].paths must be an array of strings`);
  }
  return { id: s.id, scope: s.scope, acceptanceCommands, paths: s.paths as string[] };
}

// Plan §3.7: an explicit stage manifest with stable `id`s, replacing
// markdown-heading matching against the plan file -- correctly called
// brittle on review (an edited heading string mid-run would silently
// desync the journal/nonce keying from the actual plan document).
export function loadStageManifest(path: string): StageManifestConfig {
  const raw = load(readFileSync(path, 'utf8'));
  if (!raw || typeof raw !== 'object') throw new StageManifestError('root document must be an object');
  const doc = raw as Record<string, unknown>;
  if (!Array.isArray(doc.stages) || doc.stages.length === 0) {
    throw new StageManifestError('"stages" must be a non-empty array');
  }
  const stages = doc.stages.map(parseStage);
  const seen = new Set<string>();
  for (const s of stages) {
    if (seen.has(s.id)) throw new StageManifestError(`duplicate stage id "${s.id}" -- ids must be unique and stable`);
    seen.add(s.id);
  }
  return { stages };
}

export { StageManifestError };
