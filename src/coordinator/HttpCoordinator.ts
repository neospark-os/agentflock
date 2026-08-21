import { validateVerdict } from './validate.js';
import { FailClosed, type Coordinator } from './types.js';
import type { CleanAuditVerdict, RoundVerdict } from '../journal/Journal.js';
import { redactSecrets, enforceMaxDiffSize, DEFAULT_EGRESS_POLICY, type EgressPolicy } from '../security/egress.js';

export interface HttpCoordinatorOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
  structuredOutput?: 'json_object' | 'none';
  // MiniMax reasoning models otherwise prepend <think>...</think> to
  // message.content, which makes an otherwise valid JSON verdict impossible
  // to parse. The OpenAI-compatible API can return reasoning separately.
  reasoningSplit?: boolean;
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

// Provider-agnostic client speaking the OpenAI-compatible chat-completions
// shape (works against
// OpenAI and OpenRouter directly; DeepSeek/MiniMax documented as "should
// work, unverified" per plan §3.4 until contract-tested). One retry on
// invalid JSON, then fail closed; timeout and provider errors fail closed
// immediately with no retry.
export class HttpCoordinator implements Coordinator {
  constructor(private opts: HttpCoordinatorOptions) {}

  async round(prompt: string): Promise<RoundVerdict> {
    return this.call('round', prompt) as Promise<RoundVerdict>;
  }

  async cleanAudit(prompt: string): Promise<CleanAuditVerdict> {
    return this.call('clean_audit', prompt) as Promise<CleanAuditVerdict>;
  }

  private async call(context: 'round' | 'clean_audit', rawPrompt: string): Promise<RoundVerdict | CleanAuditVerdict> {
    const { baseUrl, apiKey, model, timeoutMs = 60_000, structuredOutput = 'json_object', reasoningSplit = false, egressPolicy = DEFAULT_EGRESS_POLICY } = this.opts;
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
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const headers: Record<string, string> = { 'content-type': 'application/json' };
          if (apiKey) headers.authorization = `Bearer ${apiKey}`;
          const body: Record<string, unknown> = {
            model,
            messages: [{ role: 'user', content: prompt }],
          };
          if (structuredOutput === 'json_object') body.response_format = { type: 'json_object' };
          if (reasoningSplit) body.reasoning_split = true;
          res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        if ((err as Error).name === 'AbortError') {
          throw new FailClosed('timeout', `no response within ${timeoutMs}ms`);
        }
        throw new FailClosed('provider_error', (err as Error).message);
      }

      if (!res.ok) {
        throw new FailClosed('provider_error', `HTTP ${res.status}`);
      }

      const body = await res.json().catch(() => null);
      const content = (body as any)?.choices?.[0]?.message?.content;
      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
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
