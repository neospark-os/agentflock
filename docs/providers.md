# Coordinator providers

The coordinator is deliberately smaller and cheaper than the coding agents. It
reads redacted evidence and chooses whether work should continue, be steered, or
go to a human. It cannot declare a stage complete.

AgentFlock supports two explicit wire protocols:

- `openai-chat-completions` sends `POST /chat/completions` with bearer
  authentication when a key is configured.
- `anthropic-messages` sends native `POST /messages` requests with `x-api-key`
  and `anthropic-version` headers.

Provider names select tested capability defaults; they are not an allowlist.
Any custom OpenAI-compatible gateway can use its own stable provider name.

## Compatibility matrix

| Provider | Preset | Protocol | Structured JSON | Special handling |
|---|---|---|---|---|
| OpenRouter | `openrouter` | OpenAI-compatible | `json_object` | Sends an AgentFlock client title |
| OpenAI | `openai` | OpenAI-compatible | `json_object` | Standard bearer authentication |
| Anthropic | `anthropic` | Native Messages | Prompt + schema validation | Native API; avoids the OpenAI layer that ignores `response_format` |
| Google Gemini | `gemini` | OpenAI-compatible | `json_object` | Sends `x-goog-api-client` identification |
| DeepSeek | `deepseek` | OpenAI-compatible | `json_object` | Standard bearer authentication |
| MiniMax | `minimax` | OpenAI-compatible | `json_object` | Enables `reasoning_split` so thinking is not mixed into the verdict |
| xAI | `xai` | OpenAI-compatible | `json_object` | Standard bearer authentication |
| Mistral AI | `mistral` | OpenAI-compatible | `json_object` | Standard bearer authentication |
| Groq | `groq` | OpenAI-compatible | `json_object` | OpenAI-compatible base path |
| Together AI | `together` | OpenAI-compatible | `json_object` | Standard bearer authentication |
| Ollama | `ollama` | OpenAI-compatible | none by default | Local, no key required |
| LM Studio | `lm-studio` | OpenAI-compatible | none by default | Local, no key required |

Every row is covered by deterministic request-contract tests. Those tests prove
paths, headers, request options, response extraction, schema validation, and
fail-closed behavior; they do not claim that a provider account has quota or
that every model supports every feature. Run the live check after selecting a
model:

```bash
npx agentflock@0.1.0-beta.2 doctor --check-provider true
```

That command sends one small request and may incur a tiny charge.

## Generate a preset configuration

```bash
npx agentflock@0.1.0-beta.2 init --yes --provider anthropic
npx agentflock@0.1.0-beta.2 init --yes --provider gemini
npx agentflock@0.1.0-beta.2 init --yes --provider minimax
```

Choose one of those alternatives per project. AgentFlock refuses to overwrite
an existing `.agentflock/config.yaml` unless you explicitly pass `--force true`.

`init` writes the selected base URL, example model, key-environment name,
protocol, structured-output mode, and provider capabilities. Model catalogues
change quickly; verify the generated model identifier against the provider and
change it when necessary.

## Hosted OpenAI-compatible example

```yaml
coordinator:
  provider: openrouter
  base_url: https://openrouter.ai/api/v1
  model: openai/gpt-5.6-luna
  api_key_env: OPENROUTER_API_KEY
  protocol: openai-chat-completions
  timeout_ms: 60000
  structured_output: json_object
  mode: supervised
  rubric: default
```

## Native Anthropic example

```yaml
coordinator:
  provider: anthropic
  base_url: https://api.anthropic.com/v1
  model: claude-sonnet-4-6
  api_key_env: ANTHROPIC_API_KEY
  protocol: anthropic-messages
  timeout_ms: 60000
  structured_output: none
  mode: supervised
  rubric: default
```

## MiniMax reasoning separation

```yaml
coordinator:
  provider: minimax
  base_url: https://api.minimax.io/v1
  model: MiniMax-M2.7
  api_key_env: MINIMAX_API_KEY
  protocol: openai-chat-completions
  reasoning_split: true
  structured_output: json_object
  mode: supervised
  rubric: default
```

## Local or custom endpoint

```yaml
coordinator:
  provider: company-gateway
  base_url: http://127.0.0.1:11434/v1
  model: local-model
  protocol: openai-chat-completions
  timeout_ms: 120000
  structured_output: none
  mode: supervised
  rubric: default
```

Omit `api_key_env` only when the endpoint requires no authentication. Use
`structured_output: none` if the server/model rejects OpenAI's
`response_format`. AgentFlock still accepts only plain JSON or a single JSON
Markdown fence, validates the verdict schema, retries malformed output once,
and fails closed on timeout, provider failure, silence, or malformed responses.
It never scans prose for a permissive JSON substring.

AWS Bedrock, Azure managed identity, and Vertex AI service-account endpoints use
cloud-specific signing or OAuth rather than these two key-based protocols. Put
an OpenAI-compatible gateway such as LiteLLM in front of those services for now;
do not place cloud credentials in AgentFlock YAML. Native cloud-IAM transports
should be separate adapters with their own credential-chain tests.

## Official protocol references

- [OpenAI Chat Completions](https://platform.openai.com/docs/api-reference/chat)
- [Anthropic Messages](https://platform.claude.com/docs/en/api/messages)
- [Gemini OpenAI compatibility](https://ai.google.dev/gemini-api/docs/openai)
- [MiniMax OpenAI-compatible API](https://platform.minimax.io/docs/api-reference/text-openai-api)
- [OpenRouter quickstart](https://openrouter.ai/docs/quickstart)
- [xAI Chat Completions](https://docs.x.ai/developers/rest-api-reference/inference/chat)
- [Mistral API](https://docs.mistral.ai/api)
- [Groq OpenAI compatibility](https://console.groq.com/docs/openai)
- [Together OpenAI compatibility](https://docs.together.ai/docs/inference/openai-compatibility)

Remote prompts pass through secret redaction and a size limit immediately
before egress. That reduces risk but does not replace reviewing what repository
data may leave the machine.
