#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const packOutput = execFileSync(
  process.platform === 'win32' ? 'npm.cmd' : 'npm',
  ['pack', '--dry-run', '--json', '--ignore-scripts'],
  { cwd: new URL('..', import.meta.url), encoding: 'utf8' },
);
const reports = JSON.parse(packOutput);

assert.ok(Array.isArray(reports) && reports.length === 1, 'npm pack must describe exactly one package');
const report = reports[0];
assert.equal(report.name, packageJson.name, 'packed name differs from package.json');
assert.equal(report.version, packageJson.version, 'packed version differs from package.json');

const packedFiles = new Map(report.files.map((file) => [file.path, file]));
const requiredFiles = [
  'package.json',
  'README.md',
  'LICENSE',
  'SECURITY.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'bin/agentflock.js',
  'herdr-plugin.toml',
  'examples/minimal/.agentflock/config.yaml',
  'examples/minimal/.agentflock/stages.yaml',
  'docs/getting-started.md',
  'docs/configuration.md',
  'docs/agents.md',
  'docs/providers.md',
  'docs/operations.md',
  'docs/troubleshooting.md',
  'dist/src/cli/main.js',
  'dist/src/plugin/herdrPlugin.js',
];

for (const path of requiredFiles) {
  assert.ok(packedFiles.has(path), `required package file is missing: ${path}`);
}

const allowedTopLevelFiles = new Set([
  'package.json',
  'README.md',
  'LICENSE',
  'SECURITY.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'herdr-plugin.toml',
]);
const allowedPrefixes = [
  'bin/',
  'dist/src/',
  'examples/minimal/.agentflock/',
  'docs/',
];
const forbiddenPatterns = [
  { pattern: /(^|\/)(?:test|tests|fixtures)(\/|$)/i, reason: 'tests or fixtures' },
  { pattern: /\.ts$/i, reason: 'TypeScript source' },
  { pattern: /(^|\/)\.env(?:\.|$)/i, reason: 'environment file' },
  { pattern: /\.(?:db|sqlite|sqlite3|pem|key|p12|pfx|log)$/i, reason: 'state, credential, or log file' },
  { pattern: /(^|\/)\.agentflock\/exchange(\/|$)/i, reason: 'agent exchange data' },
  { pattern: /(^|\/)node_modules(\/|$)/i, reason: 'node_modules content' },
];

for (const path of packedFiles.keys()) {
  const allowed = allowedTopLevelFiles.has(path) || allowedPrefixes.some((prefix) => path.startsWith(prefix));
  assert.ok(allowed, `unexpected path in npm package: ${path}`);
  for (const { pattern, reason } of forbiddenPatterns) {
    assert.ok(!pattern.test(path), `forbidden ${reason} in npm package: ${path}`);
  }
}

const binFile = packedFiles.get('bin/agentflock.js');
assert.ok((binFile.mode & 0o111) !== 0, 'bin/agentflock.js must be executable');

for (const [subpath, target] of Object.entries(packageJson.exports ?? {})) {
  assert.equal(typeof target, 'string', `export ${subpath} must resolve to one file`);
  assert.ok(packedFiles.has(target.replace(/^\.\//, '')), `export ${subpath} is missing its packed target: ${target}`);
}

assert.equal(packageJson.license, 'MIT', 'public package must declare the MIT license');
assert.equal(packageJson.engines?.node, '>=22.13', 'Node engine floor must stay explicit');
assert.equal(packageJson.bin?.agentflock, './bin/agentflock.js', 'agentflock CLI bin mapping changed unexpectedly');
assert.equal(
  packageJson.repository?.url,
  'git+https://github.com/neospark-sol/agentflock.git',
  'package provenance repository must match the canonical public repository',
);
assert.deepEqual(
  packageJson.publishConfig,
  { access: 'public', tag: 'beta', provenance: true },
  'publishing must remain public, beta-tagged, and provenance-enabled',
);

process.stdout.write(
  `Package manifest verified: ${report.name}@${report.version}, ${report.entryCount} files, ${report.size} packed bytes.\n`,
);
