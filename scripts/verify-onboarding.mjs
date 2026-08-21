#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('..', import.meta.url);
const temp = mkdtempSync(join(tmpdir(), 'agentflock-packed-onboarding-'));
const project = join(temp, 'empty-project');
mkdirSync(project);

try {
  execFileSync('npm', ['pack', '--pack-destination', temp, '--ignore-scripts'], { cwd: root, stdio: 'pipe' });
  const tarball = readdirSync(temp).find((name) => name.endsWith('.tgz'));
  assert.ok(tarball, 'npm pack did not create a tarball');
  const packagePath = join(temp, tarball);
  const run = (args, cwd = project) =>
    execFileSync('npm', ['exec', '--yes', `--package=${packagePath}`, '--', 'agentflock', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  const initialized = run(['init', '--yes', '--directory', project, '--provider', 'ollama']);
  assert.match(initialized, /Created:/);
  const validated = run(['config', 'validate']);
  assert.match(validated, /^valid:/m);
  const help = run(['--help']);
  assert.match(help, /Five-minute|Quick start:/);
  process.stdout.write('Packed onboarding verified: empty project -> init -> config validate -> help.\n');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
