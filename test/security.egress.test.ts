import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets, enforceMaxDiffSize, pathIsExcluded, prepareForEgress, DEFAULT_EGRESS_POLICY } from '../src/security/egress.js';

test('redactSecrets: an AWS access key id is redacted, not sent verbatim', () => {
  const fakeAwsKey = `AKIA${'ABCDEFGHIJKLMNOP'}`;
  const { text, redactedCount } = redactSecrets(`aws_access_key_id = ${fakeAwsKey}`);
  assert.ok(redactedCount >= 1);
  assert.ok(!text.includes(fakeAwsKey));
  assert.match(text, /REDACTED/);
});

test('redactSecrets: a private key block is fully redacted, including its BEGIN/END markers scope', () => {
  const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK...\n-----END RSA PRIVATE KEY-----';
  const { text, redactedCount } = redactSecrets(`before\n${key}\nafter`);
  assert.equal(redactedCount, 1);
  assert.ok(!text.includes('MIIBOgIBAAJBAK'));
  assert.match(text, /before/);
  assert.match(text, /after/);
});

test('redactSecrets: a Bearer token keeps the "Bearer " prefix visible but hides the token itself', () => {
  const { text } = redactSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456');
  assert.match(text, /Bearer \[REDACTED/);
  assert.ok(!text.includes('abcdefghijklmnopqrstuvwxyz123456'));
});

test('redactSecrets: a generic SECRET/TOKEN/PASSWORD-named assignment is caught even without a known prefix format', () => {
  const { text, redactedCount } = redactSecrets('DATABASE_PASSWORD=hunter2hunter2\n');
  assert.ok(redactedCount >= 1);
  assert.ok(!text.includes('hunter2hunter2'));
});

test('redactSecrets: this is exercised on captured verification-command output too, not just diffs (plan §3.3)', () => {
  const stderrLikeOutput = 'Error: request failed\nAuthorization: Bearer supersecrettoken1234567890\nexit 1';
  const { text } = redactSecrets(stderrLikeOutput);
  assert.ok(!text.includes('supersecrettoken1234567890'));
});

test('redactSecrets: ordinary code with no secrets passes through unchanged', () => {
  const code = 'function add(a: number, b: number): number {\n  return a + b;\n}\n';
  const { text, redactedCount } = redactSecrets(code);
  assert.equal(redactedCount, 0);
  assert.equal(text, code);
});

test('enforceMaxDiffSize: a diff under the cap passes through untruncated', () => {
  const diff = 'small diff';
  const result = enforceMaxDiffSize(diff, 1000);
  assert.equal(result.truncated, false);
  assert.equal(result.text, diff);
});

test('enforceMaxDiffSize: an oversized diff is truncated with an explicit note about what was omitted, not silently', () => {
  const diff = 'x'.repeat(1000);
  const result = enforceMaxDiffSize(diff, 100);
  assert.equal(result.truncated, true);
  assert.equal(result.originalBytes, 1000);
  assert.match(result.text, /truncated: 1000 bytes total, 100 bytes shown, 900 bytes omitted/);
});

test('pathIsExcluded: matches the default secret-bearing globs', () => {
  assert.equal(pathIsExcluded('.env', DEFAULT_EGRESS_POLICY.excludedPathGlobs), true);
  assert.equal(pathIsExcluded('config/.env.production', DEFAULT_EGRESS_POLICY.excludedPathGlobs), true);
  assert.equal(pathIsExcluded('secrets/id_rsa', DEFAULT_EGRESS_POLICY.excludedPathGlobs), true);
  assert.equal(pathIsExcluded('src/x.ts', DEFAULT_EGRESS_POLICY.excludedPathGlobs), false);
});

test('prepareForEgress: redacts diff and captured output, reports excluded touched paths, enforces size cap -- one call site for all of it', () => {
  const result = prepareForEgress({
    diff: `diff --git a/x.ts b/x.ts\n+const key = 'sk-ant-abcdefghijklmnopqrstuvwxyz';\n`,
    capturedOutput: 'test failed: Bearer abcdefghijklmnopqrstuvwxyz123456\n',
    pathsTouched: ['src/x.ts', '.env'],
  });
  assert.ok(!result.diff.includes('sk-ant-abcdefghijklmnopqrstuvwxyz'));
  assert.ok(!result.capturedOutput.includes('abcdefghijklmnopqrstuvwxyz123456'));
  assert.deepEqual(result.excludedPaths, ['.env']);
  assert.ok(result.redactedCount >= 2);
});
