// Integrated-PR2 review finding: egress redaction/exclusion existed as an
// independently-tested module (src/security/egress.ts) but was never
// wired into any actual outbound call -- a secret embedded in a
// coordinator prompt would have been sent to a real remote provider
// completely unredacted. This test proves the wiring by running a REAL
// local HTTP server (not a mock of fetch) and inspecting exactly what
// HttpCoordinator actually put on the wire.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { HttpCoordinator } from '../src/coordinator/HttpCoordinator.js';

function startMockProvider(): Promise<{ server: Server; url: string; getLastBody: () => any; getLastHeaders: () => import('node:http').IncomingHttpHeaders }> {
  let lastBody: any = null;
  let lastHeaders: import('node:http').IncomingHttpHeaders = {};
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        lastHeaders = req.headers;
        lastBody = JSON.parse(raw);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({ context: 'round', decision: 'continue', reasons: ['ok'], rubric_scores: { convergence: 1 } }),
                },
              },
            ],
          })
        );
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}`, getLastBody: () => lastBody, getLastHeaders: () => lastHeaders });
    });
  });
}

test('HttpCoordinator: a secret embedded in the prompt never reaches the wire -- redacted before the request body is built', async () => {
  const { server, url, getLastBody } = await startMockProvider();
  try {
    const coordinator = new HttpCoordinator({ baseUrl: url, apiKey: 'test-key', model: 'test-model' });
    const secretLadenPrompt = `Evidence diff:\n+const key = 'sk-ant-abcdefghijklmnopqrstuvwxyz';\nCaptured output:\nAuthorization: Bearer supersecrettoken1234567890\n`;
    const verdict = await coordinator.round(secretLadenPrompt);
    assert.equal(verdict.decision, 'continue');

    const sentContent = getLastBody().messages[0].content as string;
    assert.ok(!sentContent.includes('sk-ant-abcdefghijklmnopqrstuvwxyz'), 'the anthropic-shaped key must never reach the wire');
    assert.ok(!sentContent.includes('supersecrettoken1234567890'), 'the bearer token must never reach the wire');
    assert.match(sentContent, /REDACTED/, 'the redaction markers themselves ARE expected to reach the wire, proving redaction ran rather than the field being dropped');
  } finally {
    server.close();
  }
});

test('HttpCoordinator: unauthenticated local endpoints omit Authorization and can disable response_format', async () => {
  const { server, url, getLastBody, getLastHeaders } = await startMockProvider();
  try {
    const coordinator = new HttpCoordinator({ baseUrl: `${url}/`, model: 'local-model', structuredOutput: 'none' });
    await coordinator.round('Return a valid verdict.');
    assert.equal(getLastHeaders().authorization, undefined);
    assert.equal(getLastBody().response_format, undefined);
  } finally {
    server.close();
  }
});

test('HttpCoordinator: reasoning_split is sent only when explicitly enabled', async () => {
  const { server, url, getLastBody } = await startMockProvider();
  try {
    const coordinator = new HttpCoordinator({
      baseUrl: url,
      apiKey: 'test-key',
      model: 'MiniMax-M3',
      reasoningSplit: true,
    });
    await coordinator.round('Return a valid verdict.');
    assert.equal(getLastBody().reasoning_split, true);
  } finally {
    server.close();
  }
});

test('HttpCoordinator: an oversized prompt is capped before being sent, with an explicit note of what was omitted', async () => {
  const { server, url, getLastBody } = await startMockProvider();
  try {
    const coordinator = new HttpCoordinator({
      baseUrl: url,
      apiKey: 'test-key',
      model: 'test-model',
      egressPolicy: { maxDiffBytes: 200, excludedPathGlobs: [] },
    });
    const hugePrompt = 'x'.repeat(5000);
    await coordinator.round(hugePrompt);

    const sentContent = getLastBody().messages[0].content as string;
    assert.ok(sentContent.length < 5000, 'the oversized prompt must not reach the wire in full');
    assert.match(sentContent, /truncated: 5000 bytes total, 200 bytes shown/, 'the cap explicitly states what was omitted, not a silent cut');
  } finally {
    server.close();
  }
});

test('HttpCoordinator: ordinary content with no secrets and under the size cap reaches the wire unchanged', async () => {
  const { server, url, getLastBody } = await startMockProvider();
  try {
    const coordinator = new HttpCoordinator({ baseUrl: url, apiKey: 'test-key', model: 'test-model' });
    const plainPrompt = 'Evidence: all tests passed, no findings.';
    await coordinator.round(plainPrompt);
    assert.equal(getLastBody().messages[0].content, plainPrompt);
  } finally {
    server.close();
  }
});
