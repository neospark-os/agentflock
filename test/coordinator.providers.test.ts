import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { HttpCoordinator } from '../src/coordinator/HttpCoordinator.js';
import { createHttpCoordinator } from '../src/coordinator/createHttpCoordinator.js';
import { PROVIDER_PROFILES, normalizeProviderId, resolveProviderProfile } from '../src/coordinator/providerProfiles.js';
import { FailClosed } from '../src/coordinator/types.js';

interface CapturedRequest {
  url: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

async function startProvider(responseBody: unknown): Promise<{
  server: Server;
  url: string;
  requests: CapturedRequest[];
}> {
  const requests: CapturedRequest[] = [];
  return await new Promise((resolve) => {
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        requests.push({
          url: req.url ?? '',
          headers: req.headers,
          body: JSON.parse(raw) as Record<string, unknown>,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(responseBody));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}`, requests });
    });
  });
}

const ROUND = { context: 'round', decision: 'continue', reasons: ['ok'], rubric_scores: { compatibility: 1 } };

test('provider profiles cover the supported major hosted and local services without becoming an allowlist', () => {
  for (const id of ['openrouter', 'openai', 'anthropic', 'gemini', 'deepseek', 'minimax', 'xai', 'mistral', 'groq', 'together', 'ollama', 'lm-studio']) {
    const profile = PROVIDER_PROFILES[id];
    assert.ok(profile, `missing profile for ${id}`);
    assert.match(profile.baseUrl, /^https?:\/\//);
    assert.ok(profile.model.length > 0);
  }
  assert.equal(resolveProviderProfile('company-gateway'), undefined, 'unknown providers remain valid generic endpoints');
});

test('provider aliases normalize human names without making matching case-sensitive', () => {
  assert.equal(normalizeProviderId(' Claude '), 'anthropic');
  assert.equal(normalizeProviderId('GOOGLE'), 'gemini');
  assert.equal(normalizeProviderId('x.ai'), 'xai');
  assert.equal(normalizeProviderId('LMStudio'), 'lm-studio');
});

test('native Anthropic Messages uses the correct path, auth/version headers, body, and response shape', async () => {
  const { server, url, requests } = await startProvider({ content: [{ type: 'text', text: JSON.stringify(ROUND) }] });
  try {
    const coordinator = new HttpCoordinator({
      baseUrl: url,
      apiKey: 'anthropic-test-key',
      model: 'claude-test',
      protocol: 'anthropic-messages',
      structuredOutput: 'none',
    });
    assert.equal((await coordinator.round('Return JSON.')).decision, 'continue');
    const request = requests[0]!;
    assert.equal(request.url, '/messages');
    assert.equal(request.headers['x-api-key'], 'anthropic-test-key');
    assert.equal(request.headers['anthropic-version'], '2023-06-01');
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.body.max_tokens, 1024);
    assert.equal(request.body.response_format, undefined);
  } finally {
    server.close();
  }
});

test('every provider profile drives a complete request/response contract through the shared factory', async () => {
  for (const [provider, profile] of Object.entries(PROVIDER_PROFILES)) {
    const response = profile.protocol === 'anthropic-messages'
      ? { content: [{ type: 'text', text: JSON.stringify(ROUND) }] }
      : { choices: [{ message: { content: JSON.stringify(ROUND) } }] };
    const { server, url, requests } = await startProvider(response);
    try {
      const coordinator = createHttpCoordinator({
        provider,
        baseUrl: url,
        model: profile.model,
        timeoutMs: 5_000,
        structuredOutput: profile.structuredOutput,
        protocol: profile.protocol,
        reasoningSplit: profile.reasoningSplit ?? false,
        mode: 'supervised',
        rubric: 'default',
      }, profile.apiKeyEnv ? 'test-key' : undefined);
      await coordinator.round('Return JSON.');
      const request = requests[0]!;
      assert.equal(request.url, profile.protocol === 'anthropic-messages' ? '/messages' : '/chat/completions', provider);
      if (profile.protocol === 'anthropic-messages') {
        assert.equal(request.headers['x-api-key'], 'test-key', provider);
        assert.equal(request.headers.authorization, undefined, provider);
      } else {
        assert.equal(request.headers.authorization, profile.apiKeyEnv ? 'Bearer test-key' : undefined, provider);
        assert.deepEqual(request.body.response_format, profile.structuredOutput === 'json_object' ? { type: 'json_object' } : undefined, provider);
      }
      assert.equal(request.body.reasoning_split, profile.reasoningSplit ? true : undefined, provider);
      for (const [name, value] of Object.entries(profile.headers ?? {})) {
        assert.equal(request.headers[name.toLowerCase()], value, `${provider}:${name}`);
      }
    } finally {
      server.close();
    }
  }
});

test('OpenAI-compatible response normalization accepts text parts and a single JSON fence', async () => {
  const { server, url } = await startProvider({
    choices: [{ message: { content: [{ type: 'text', text: `\n\`\`\`json\n${JSON.stringify(ROUND)}\n\`\`\`\n` }] } }],
  });
  try {
    const coordinator = new HttpCoordinator({ baseUrl: url, model: 'test' });
    assert.equal((await coordinator.round('Return JSON.')).decision, 'continue');
  } finally {
    server.close();
  }
});

test('response normalization never scans arbitrary prose for a permissive verdict', async () => {
  const { server, url, requests } = await startProvider({
    choices: [{ message: { content: `analysis before ${JSON.stringify(ROUND)} analysis after` } }],
  });
  try {
    const coordinator = new HttpCoordinator({ baseUrl: url, model: 'test' });
    await assert.rejects(() => coordinator.round('Return JSON.'), (error) => error instanceof FailClosed && error.reason === 'malformed');
    assert.equal(requests.length, 2, 'one bounded retry is retained');
  } finally {
    server.close();
  }
});

test('timeout remains active while a provider stalls its response body after sending headers', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.flushHeaders();
    res.write('{"choices":');
    // Deliberately never finish the body. AbortSignal must terminate parsing.
  });
  const url = await new Promise<string>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve(`http://127.0.0.1:${port}`);
    });
  });
  try {
    const coordinator = new HttpCoordinator({ baseUrl: url, model: 'test', timeoutMs: 50 });
    await assert.rejects(
      () => coordinator.round('Return JSON.'),
      (error) => error instanceof FailClosed && error.reason === 'timeout',
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('provider profile headers cannot override authentication or content type', () => {
  assert.throws(
    () => new HttpCoordinator({ baseUrl: 'https://example.invalid', model: 'test', extraHeaders: { Authorization: 'evil' } }),
    /cannot override security-sensitive header/,
  );
});
