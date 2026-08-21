// Requirement: the published package's "exports" map must point at files
// that actually exist post-build, not just look right by eye. package.json
// previously pointed at "./dist/journal/Journal.js" etc. -- but with
// rootDir "." (needed so src/ and test/ compile together), tsc's real
// output lands at "./dist/src/journal/Journal.js". Every subpath export
// was wrong. Node's own package self-reference resolution (importing the
// package by its own name) is what actually exercises the "exports" map,
// not a hand-eyeballed path comparison -- if this import fails, a real
// consumer's `import "agentflock/journal"` would fail identically.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const SUBPATHS = [
  'journal',
  'ownership',
  'orchestrator',
  'runtime',
  'coordinator',
  'evidence',
  'artifact',
  'paths',
  'security/dirty-tree',
  'security/egress',
  'control',
  'daemon',
  'flock',
];

for (const subpath of SUBPATHS) {
  test(`package export "agentflock/${subpath}" resolves to a real, loadable module`, async () => {
    const mod = await import(`agentflock/${subpath}`);
    assert.ok(mod, `agentflock/${subpath} must resolve and load without throwing`);
    assert.ok(Object.keys(mod).length >= 0, 'module loaded (named exports vary per subpath, just proving it imports)');
  });
}
