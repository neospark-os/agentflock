import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Plan §3.1: "Spawns with argument arrays, never shell string
// interpolation." This is a structural, repo-wide invariant -- untrusted
// artifact content and agent output must never reach a shell. A regex
// audit rather than a runtime test on purpose: the failure mode this
// guards against (someone importing `exec` from node:child_process
// months from now, for an unrelated feature) is a source-level mistake,
// and a runtime test can't observe an import that was never exercised.
const __dirname = fileURLToPath(new URL('.', import.meta.url));
const SRC_ROOT = join(__dirname, '..', 'src');

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (entry.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

test('argv-only spawning: no source file imports the shell-interpolating exec()/execSync() from node:child_process', () => {
  const offenders: string[] = [];
  for (const file of listTsFiles(SRC_ROOT)) {
    const content = readFileSync(file, 'utf8');
    // Matches `exec` or `execSync` as a named import specifically --
    // deliberately NOT matching `execFile`/`execFileAsync`/etc, which are
    // the argv-array-safe APIs this codebase uses throughout.
    const importsShellExec = /import\s*\{[^}]*\b(exec|execSync)\b[^}]*\}\s*from\s*['"]node:child_process['"]/.test(content);
    if (importsShellExec) offenders.push(file);
  }
  assert.deepEqual(offenders, [], `these files import a shell-interpolating exec variant: ${offenders.join(', ')}`);
});

test('argv-only spawning: every child_process import in src/ uses only execFile and/or spawn', () => {
  const allowed = new Set(['execFile', 'spawn']);
  const violations: string[] = [];
  for (const file of listTsFiles(SRC_ROOT)) {
    const content = readFileSync(file, 'utf8');
    const match = content.match(/import\s*\{([^}]*)\}\s*from\s*['"]node:child_process['"]/);
    if (!match) continue;
    const names = match[1]!.split(',').map((n) => n.trim()).filter(Boolean);
    for (const name of names) {
      if (!allowed.has(name)) violations.push(`${file}: imports "${name}" from node:child_process`);
    }
  }
  assert.deepEqual(violations, []);
});
