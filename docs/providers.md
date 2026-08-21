# Coordinator providers

The coordinator is deliberately smaller and cheaper than the coding agents. It
reads redacted evidence and chooses whether work should continue, be steered, or
go to a human. It cannot declare a stage complete.

AgentFlock sends OpenAI-compatible `POST /chat/completions` requests. Provider
names are labels, not an allowlist.

| Provider | Base URL | Key environment | Example model |
|---|---|---|---|
| OpenRouter | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` | `openai/gpt-5.6-luna` |
| OpenAI | `https://api.openai.com/v1` | `OPENAI_API_KEY` | Choose a current JSON-capable model |
| DeepSeek | `https://api.deepseek.com` | `DEEPSEEK_API_KEY` | `deepseek-chat` |
| MiniMax | `https://api.minimax.io/v1` | `MINIMAX_API_KEY` | Choose a current chat model |
| Ollama | `http://127.0.0.1:11434/v1` | none | A locally installed model |
| LM Studio | `http://127.0.0.1:1234/v1` | none | The loaded local model |

Model catalogues change quickly. Verify the exact identifier with the provider.

## Hosted provider

```yaml
coordinator:
  provider: openrouter
  base_url: https://openrouter.ai/api/v1
  model: openai/gpt-5.6-luna
  api_key_env: OPENROUTER_API_KEY
  timeout_ms: 60000
  structured_output: json_object
  mode: supervised
  rubric: default
```

## Local or custom endpoint

```yaml
coordinator:
  provider: ollama
  base_url: http://127.0.0.1:11434/v1
  model: qwen3-coder
  timeout_ms: 120000
  structured_output: none
  mode: supervised
  rubric: default
```

Omit `api_key_env` only when the endpoint requires no authentication. Use
`structured_output: none` if the server/model rejects OpenAI's
`response_format`. AgentFlock still validates the returned JSON and fails closed
on timeout, provider failure, silence, or malformed responses.

Remote prompts pass through secret redaction and a size limit immediately
before egress. That reduces risk but does not replace reviewing what repository
data may leave the machine.
