import { validateVerdict } from './validate.js';
import { FailClosed, type Coordinator } from './types.js';
import type { CleanAuditVerdict, RoundVerdict } from '../journal/Journal.js';
import { redactSecrets, enforceMaxDiffSize, DEFAULT_EGRESS_POLICY, type EgressPolicy } from '../security/egress.js';
import type { CoordinatorProtocol } from './providerProfiles.js';

export interface HttpCoordinatorOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
  structuredOutput?: 'json_object' | 'none';
  protocol?: CoordinatorProtocol;
  // MiniMax reasoning models otherwise prepend <think>...</think> to
  // message.content, which makes an otherwise valid JSON verdict impossible
  // to parse. The OpenAI-compatible API can return reasoning separately.
  reasoningSplit?: boolean;
  extraHeaders?: Readonly<Record<string, string>>;
  // Plan §3.3: "egress policy applies to every remote transport, no
  // exceptions." HttpCoordinator's call() is the ONE place a prompt
  // (built from repo diffs and captured verification output, via
  // Orchestrator.composeCoordinatorPrompt) actually leaves the machine --
  // this is that one outbound path, wired to prepareForEgress's
  // building blocks so nothing reaches `fetch` unredacted. Overridable
  // per-instance for a future non-default policy; defaults to
  // DEFAULT_EGRESS_POLICY otherwise.
  egressPolicy?: EgressPolicy;
}

// Provider-agnostic client for OpenAI-compatible Chat Completions and native
// Anthropic Messages. Provider profiles select only documented protocol
// capabilities; this class still validates every response identically. One
// retry on invalid JSON, then fail closed; timeout and provider errors fail
// closed immediately with no retry.
export class HttpCoordinator implements Coordinator {
  constructor(private opts: HttpCoordinatorOptions) {
    for (const name of Object.keys(opts.extraHeaders ?? {})) {
      if (['authorization', 'content-type', 'x-api-key', 'anthropic-version'].includes(name.toLowerCase())) {
        throw new Error(`HttpCoordinator: extraHeaders cannot override security-sensitive header "${name}"`);
      }
    }
  }

  async round(prompt: string): Promise<RoundVerdict> {
    return this.call('round', prompt) as Promise<RoundVerdict>;
  }

  async cleanAudit(prompt: string): Promise<CleanAuditVerdict> {
    return this.call('clean_audit', prompt) as Promise<CleanAuditVerdict>;
  }

  private async call(context: 'round' | 'clean_audit', rawPrompt: string): Promise<RoundVerdict | CleanAuditVerdict> {
    const {
      baseUrl,
      apiKey,
      model,
      timeoutMs = 60_000,
      structuredOutput = 'json_object',
      protocol = 'openai-chat-completions',
      reasoningSplit = false,
      extraHeaders = {},
      egressPolicy = DEFAULT_EGRESS_POLICY,
    } = this.opts;
    // Every remote transport, no exceptions (plan §3.3) -- secret-pattern
    // redaction and the max-size cap run on the FULL prompt right before
    // it's sent, not just on a diff sub-field, since composeCoordinatorPrompt
    // already flattens diffs/verification output/findings into one string
    // by the time it reaches here. A truncated prompt still states what
    // was omitted (enforceMaxDiffSize's own contract) rather than
    // silently cutting content.
    const sized = enforceMaxDiffSize(rawPrompt, egressPolicy.maxDiffBytes);
    const prompt = redactSecrets(sized.text).text;
    let lastMalformed: unknown;
    const attempts = 2; // 1 retry on malformed JSON
    for (let attempt = 0; attempt < attempts; attempt++) {
      let res: Response;
      let responseBody: unknown;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const headers: Record<string, string> = { 'content-type': 'application/json', ...extraHeaders };
        let endpoint: string;
        let requestBody: Record<string, unknown>;
        if (protocol === 'anthropic-messages') {
          if (apiKey) headers['x-api-key'] = apiKey;
          headers['anthropic-version'] = '2023-06-01';
          endpoint = `${baseUrl.replace(/\/$/, '')}/messages`;
          requestBody = { model, max_tokens: 1024, messages: [{ role: 'user', content: prompt }] };
        } else {
          if (apiKey) headers.authorization = `Bearer ${apiKey}`;
          endpoint = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
          requestBody = { model, messages: [{ role: 'user', content: prompt }] };
          if (structuredOutput === 'json_object') requestBody.response_format = { type: 'json_object' };
          if (reasoningSplit) requestBody.reasoning_split = true;
        }
        res = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new FailClosed('provider_error', `HTTP ${res.status}`);
        }
        try {
          responseBody = await res.json();
        } catch (err) {
          if ((err as Error).name === 'AbortError') throw err;
          responseBody = null;
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError') {
          throw new FailClosed('timeout', `no response within ${timeoutMs}ms`);
        }
        if (err instanceof FailClosed) throw err;
        throw new FailClosed('provider_error', (err as Error).message);
      } finally {
        clearTimeout(timer);
      }

      const content = protocol === 'anthropic-messages'
        ? extractAnthropicText(responseBody)
        : extractOpenAiCompatibleText(responseBody);
      let parsed: unknown;
      try {
        parsed = parseStrictJsonText(content);
      } catch {
        lastMalformed = content;
        continue; // retry once
      }

      try {
        return context === 'round' ? validateVerdict(parsed, 'round') : validateVerdict(parsed, 'clean_audit');
      } catch (err) {
        if (err instanceof FailClosed && err.reason === 'malformed') {
          lastMalformed = content;
          continue; // retry once on a schema-invalid (but JSON-parseable) response too
        }
        throw err;
      }
    }
    throw new FailClosed('malformed', `exhausted retries; last response: ${String(lastMalformed)}`);
  }
}

function extractTextParts(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return undefined;
  const parts = value
    .map((part) => {
      if (!part || typeof part !== 'object') return undefined;
      const record = part as Record<string, unknown>;
      return typeof record.text === 'string' && (record.type === 'text' || record.type === 'output_text' || record.type === undefined)
        ? record.text
        : undefined;
    })
    .filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join('') : undefined;
}

function extractOpenAiCompatibleText(body: unknown): string | undefined {
  const record = body as { choices?: Array<{ message?: { content?: unknown }; text?: unknown }> } | null;
  const choice = record?.choices?.[0];
  return extractTextParts(choice?.message?.content) ?? extractTextParts(choice?.text);
}

function extractAnthropicText(body: unknown): string | undefined {
  const record = body as { content?: unknown } | null;
  return extractTextParts(record?.content);
}

// Accept plain JSON and one common compatibility-layer representation: a
// single JSON Markdown fence with whitespace outside it. Never scan for an
// arbitrary JSON substring; prose or hidden reasoning around a verdict must
// continue to fail closed.
function parseStrictJsonText(content: string | undefined): unknown {
  if (typeof content !== 'string') throw new SyntaxError('provider response has no text content');
  const fenced = /^\s*```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/i.exec(content);
  return JSON.parse(fenced ? fenced[1]! : content);
}
