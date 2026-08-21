// S0 item 3 (plan §4/§3.4): the coordinator's provider-agnostic client and
// its discriminated-union output contract, including the fail-closed rule.
//
// SCOPE NOTE (important): no provider API key (OpenRouter/OpenAI/DeepSeek/
// MiniMax) is available in this environment. This client is tested against
// a LOCAL mock server that mimics the OpenAI-compatible chat-completions
// shape, which validates the CLIENT's own correctness -- schema
// validation, the retry-once-on-invalid-JSON rule, and fail-closed routing
// on timeout/error/malformed output. It does NOT validate that a real
// model actually returns schema-valid JSON for our real prompts against a
// real endpoint -- that half of S0 item 3 stays open until a key is
// supplied and this is re-run against api.openai.com or openrouter.ai.
import { createServer } from 'node:http';

// ---- the contract from plan §3.4, enforced in code ------------------------
const ROUND_DECISIONS = new Set(['continue', 'interrupt', 'escalate']);
const AUDIT_DECISIONS = new Set(['no_objection', 'escalate']);

class FailClosed extends Error {
  constructor(reason, detail) {
    super(`fail-closed: ${reason}`);
    this.reason = reason; // 'timeout' | 'provider_error' | 'malformed' | 'invalid_schema'
    this.detail = detail;
  }
}

// TIGHTENED on second review: the original version only checked `decision`
// was in the allowed set and, for "round" only, that `reasons` was an
// array -- it didn't require `rubric_scores` to exist or be shaped right,
// didn't require `reasons` at all for "clean_audit", didn't check element
// types inside `reasons`, and accepted any extra/unexpected top-level
// fields. That's loose hand validation, not the strict schema check the
// plan promises. Still not full JSON-Schema / provider structured-outputs
// (that's real PR2 scope, against a real provider), but this is a genuine
// tightening, not a cosmetic one -- every field the plan's §3.4 shape
// declares is now required and type-checked, and unknown fields are
// rejected rather than silently accepted.

const ALLOWED_KEYS = {
  round: new Set(['context', 'decision', 'reasons', 'rubric_scores']),
  clean_audit: new Set(['context', 'decision', 'reasons']),
};

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStringArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function validateVerdict(parsed, context) {
  if (!isPlainObject(parsed)) {
    throw new FailClosed('malformed', 'not an object');
  }
  if (parsed.context !== context) {
    throw new FailClosed('malformed', `context mismatch: expected ${context}, got ${parsed.context}`);
  }
  if (context !== 'round' && context !== 'clean_audit') {
    throw new FailClosed('malformed', `unknown context: ${context}`);
  }

  const allowed = ALLOWED_KEYS[context];
  const unexpected = Object.keys(parsed).filter((k) => !allowed.has(k));
  if (unexpected.length) {
    throw new FailClosed('malformed', `unexpected field(s) for ${context}: ${unexpected.join(', ')}`);
  }

  if (!isStringArray(parsed.reasons)) {
    throw new FailClosed('malformed', `${context} verdict missing or invalid reasons (must be string[])`);
  }

  if (context === 'round') {
    if (!ROUND_DECISIONS.has(parsed.decision)) {
      throw new FailClosed('malformed', `illegal round decision: ${parsed.decision}`);
    }
    if (!isPlainObject(parsed.rubric_scores)) {
      throw new FailClosed('malformed', 'round verdict missing or invalid rubric_scores (must be an object)');
    }
    for (const [k, v] of Object.entries(parsed.rubric_scores)) {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new FailClosed('malformed', `rubric_scores.${k} is not a finite number`);
      }
    }
  } else {
    // clean_audit
    if (!AUDIT_DECISIONS.has(parsed.decision)) {
      throw new FailClosed('malformed', `illegal clean_audit decision: ${parsed.decision}`);
    }
    // stage_clean must never be a legal value in EITHER arm -- assert the
    // negative case directly, not just "did it match the allowed set."
    if (parsed.decision === 'stage_clean') {
      throw new FailClosed('malformed', 'stage_clean is not a legal coordinator output');
    }
  }
  return parsed;
}

// One retry on invalid JSON, per §3.4 -- then fail closed. Timeout and
// provider errors fail closed immediately, no retry (retrying a hung
// connection just delays the inevitable WAITING_HUMAN).
async function callCoordinator({ baseUrl, apiKey, model, context, prompt, timeoutMs = 5000 }) {
  let lastMalformed;
  const attempts = context === 'round' || context === 'clean_audit' ? 2 : 1; // 1 retry on malformed JSON
  for (let attempt = 0; attempt < attempts; attempt++) {
    let res;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: prompt }],
            response_format: { type: 'json_object' },
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      if (err.name === 'AbortError') throw new FailClosed('timeout', `no response within ${timeoutMs}ms`);
      throw new FailClosed('provider_error', err.message);
    }

    if (!res.ok) {
      throw new FailClosed('provider_error', `HTTP ${res.status}`);
    }

    const body = await res.json().catch(() => null);
    const content = body?.choices?.[0]?.message?.content;
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch {
      lastMalformed = content;
      continue; // retry once
    }

    try {
      return validateVerdict(parsed, context);
    } catch (err) {
      if (err instanceof FailClosed && err.reason === 'malformed') {
        lastMalformed = content;
        continue; // retry once on a schema-invalid (but JSON-parseable) response too
      }
      throw err;
    }
  }
  throw new FailClosed('malformed', `exhausted retries; last response: ${lastMalformed}`);
}

export { callCoordinator, validateVerdict, FailClosed, ROUND_DECISIONS, AUDIT_DECISIONS };

// ---- local mock server, OpenAI-compatible shape ----------------------------
// Only used when this file is run directly (the test harness below), never
// imported into production code -- there is no "fake provider" in PR2.
function startMockServer(responder) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', async () => {
        const result = await responder(JSON.parse(body));
        if (result === 'HANG') return; // never respond -- for the timeout case
        if (result === 'HTTP_500') {
          res.writeHead(500);
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: result } }] }));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { default: assertModule } = await import('node:assert');
  void assertModule;

  function assert(cond, msg) {
    if (!cond) throw new Error('ASSERTION FAILED: ' + msg);
    console.log('[PASS] ' + msg);
  }

  console.log('=== S0 item 3: coordinator client -- both union arms + fail-closed ===');
  console.log(
    '(local mock server -- no provider API key set in this environment; ' +
      'a real-endpoint run is still needed before this item is fully closed)\n'
  );

  // -- 1. valid "round" verdict --------------------------------------------
  {
    const server = await startMockServer(async () =>
      JSON.stringify({ context: 'round', decision: 'continue', reasons: ['findings shrinking'], rubric_scores: {} })
    );
    const { port } = server.address();
    const verdict = await callCoordinator({
      baseUrl: `http://127.0.0.1:${port}`, apiKey: 'fake', model: 'test', context: 'round', prompt: 'x',
    });
    assert(verdict.context === 'round' && verdict.decision === 'continue', 'valid round verdict accepted');
    server.close();
  }

  // -- 2. valid "clean_audit" verdict --------------------------------------
  {
    const server = await startMockServer(async () =>
      JSON.stringify({ context: 'clean_audit', decision: 'no_objection', reasons: [] })
    );
    const { port } = server.address();
    const verdict = await callCoordinator({
      baseUrl: `http://127.0.0.1:${port}`, apiKey: 'fake', model: 'test', context: 'clean_audit', prompt: 'x',
    });
    assert(
      verdict.context === 'clean_audit' && verdict.decision === 'no_objection',
      'valid clean_audit verdict accepted'
    );
    server.close();
  }

  // -- 3. stage_clean is NEVER legal, even if a model tries to emit it ------
  {
    const server = await startMockServer(async () =>
      JSON.stringify({ context: 'clean_audit', decision: 'stage_clean', reasons: ['looks done to me'] })
    );
    const { port } = server.address();
    let threw = null;
    try {
      await callCoordinator({
        baseUrl: `http://127.0.0.1:${port}`, apiKey: 'fake', model: 'test', context: 'clean_audit', prompt: 'x',
        timeoutMs: 500,
      });
    } catch (err) {
      threw = err;
    }
    assert(
      threw instanceof FailClosed && threw.reason === 'malformed',
      'a model asserting stage_clean is REJECTED, not accepted -- this is the rev1 authority bug, must never regress'
    );
    server.close();
  }

  // -- 4. malformed JSON retries once, then fails closed -------------------
  {
    let calls = 0;
    const server = await startMockServer(async () => {
      calls++;
      return 'not json at all';
    });
    const { port } = server.address();
    let threw = null;
    try {
      await callCoordinator({
        baseUrl: `http://127.0.0.1:${port}`, apiKey: 'fake', model: 'test', context: 'round', prompt: 'x',
      });
    } catch (err) {
      threw = err;
    }
    assert(calls === 2, `malformed JSON triggers exactly one retry (saw ${calls} calls)`);
    assert(threw instanceof FailClosed && threw.reason === 'malformed', 'exhausted retries fail closed, not silently permissive');
    server.close();
  }

  // -- 5. provider HTTP error fails closed immediately, no retry -----------
  {
    let calls = 0;
    const server = await startMockServer(async () => {
      calls++;
      return 'HTTP_500';
    });
    const { port } = server.address();
    let threw = null;
    try {
      await callCoordinator({
        baseUrl: `http://127.0.0.1:${port}`, apiKey: 'fake', model: 'test', context: 'round', prompt: 'x',
      });
    } catch (err) {
      threw = err;
    }
    assert(calls === 1, `provider error does NOT retry (saw ${calls} calls -- retrying a real outage just delays WAITING_HUMAN)`);
    assert(threw instanceof FailClosed && threw.reason === 'provider_error', 'provider error fails closed');
    server.close();
  }

  // -- 6. timeout fails closed, not permissive ------------------------------
  {
    const server = await startMockServer(async () => 'HANG');
    const { port } = server.address();
    let threw = null;
    const start = Date.now();
    try {
      await callCoordinator({
        baseUrl: `http://127.0.0.1:${port}`, apiKey: 'fake', model: 'test', context: 'round', prompt: 'x',
        timeoutMs: 300,
      });
    } catch (err) {
      threw = err;
    }
    const elapsed = Date.now() - start;
    assert(threw instanceof FailClosed && threw.reason === 'timeout', 'a hung provider fails closed on timeout');
    assert(elapsed < 1000, `timeout was actually honored (${elapsed}ms), not left hanging indefinitely`);
    server.close();
  }

  // -- 7. no-response-at-all (connection refused) fails closed --------------
  {
    let threw = null;
    try {
      await callCoordinator({
        baseUrl: 'http://127.0.0.1:1', apiKey: 'fake', model: 'test', context: 'round', prompt: 'x', timeoutMs: 500,
      });
    } catch (err) {
      threw = err;
    }
    assert(
      threw instanceof FailClosed && (threw.reason === 'provider_error' || threw.reason === 'timeout'),
      'connection failure (nothing listening) fails closed, same as any other unreachable provider'
    );
  }

  // -- 8-11. tightened-validation negative cases (added on second review) --
  async function expectMalformed(payload, context, label) {
    const server = await startMockServer(async () => JSON.stringify(payload));
    const { port } = server.address();
    let threw = null;
    try {
      await callCoordinator({
        baseUrl: `http://127.0.0.1:${port}`, apiKey: 'fake', model: 'test', context, prompt: 'x', timeoutMs: 500,
      });
    } catch (err) {
      threw = err;
    }
    assert(threw instanceof FailClosed && threw.reason === 'malformed', label);
    server.close();
  }

  await expectMalformed(
    { context: 'round', decision: 'continue', reasons: ['ok'] }, // rubric_scores missing entirely
    'round',
    '8. round verdict with rubric_scores MISSING is rejected (was previously accepted)'
  );
  await expectMalformed(
    { context: 'round', decision: 'continue', reasons: ['ok'], rubric_scores: 'not an object' },
    'round',
    '9. round verdict with rubric_scores of the WRONG TYPE is rejected'
  );
  await expectMalformed(
    { context: 'clean_audit', decision: 'no_objection' }, // reasons missing entirely
    'clean_audit',
    '10. clean_audit verdict with reasons MISSING is rejected (was previously accepted)'
  );
  await expectMalformed(
    { context: 'round', decision: 'continue', reasons: ['ok', 42], rubric_scores: {} }, // non-string element
    'round',
    '11. a non-string element inside reasons[] is rejected'
  );
  await expectMalformed(
    { context: 'round', decision: 'continue', reasons: ['ok'], rubric_scores: {}, extra_field: 'sneaky' },
    'round',
    '12. an unexpected top-level field is rejected (was previously silently accepted)'
  );

  console.log('\n=== S0 ITEM 3 (client logic only, mock server): PASS ===');
  console.log('STILL OPEN: a real-provider-endpoint run (needs an API key) before this item is fully closed.');
}
