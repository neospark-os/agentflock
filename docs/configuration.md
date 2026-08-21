# Configuration reference

Commands below assume `npm install --global agentflock@0.1.0-beta.2`. Without a global
install, replace `agentflock` with `npx agentflock@0.1.0-beta.2`.

AgentFlock reads `.agentflock/config.yaml` from the current directory unless
`--config <path>` is supplied. Relative paths resolve from the configuration
file, not the shell's working directory.

```bash
agentflock init
agentflock config validate
```

## Complete example

```yaml
groups:
  default:
    repo: ..
    allow_dirty: false
    stage_manifest: stages.yaml
    agents:
      builder: {kind: claude}
      reviewer: {kind: codex}
    coordinator:
      provider: openrouter
      base_url: https://openrouter.ai/api/v1
      model: openai/gpt-5.6-luna
      api_key_env: OPENROUTER_API_KEY
      timeout_ms: 60000
      protocol: openai-chat-completions
      structured_output: json_object
      mode: supervised
      rubric: default
    control:
      cadence: milestone
    loop:
      max_rounds: 5
      verification_commands:
        - command: npm
          args: [test]
flocks:
  all:
    groups: [default]
```

## Safety-relevant fields

- `allow_dirty` defaults to `false`; commit or stash unrelated work first.
- `agents.<role>.kind` is AgentFlock's agent identifier, checked against the
  kinds supported by the installed Herdr binary. Optional `command` tells
  `doctor` which executable to check when its name differs from that identifier.
- `api_key_env` names an environment variable; it never contains the key.
  Omit it for any endpoint that does not require authentication, whether local
  or remote.
- `structured_output` is `json_object` or `none`.
- `protocol` is `openai-chat-completions` or `anthropic-messages`. Known
  provider presets infer it, but generated configurations record it explicitly.
- `reasoning_split` is a boolean request capability. MiniMax presets enable it
  so reasoning stays separate from the JSON verdict; custom compatible
  gateways may opt in explicitly.
- `mode` starts as `supervised`; `auto` remains benchmark-gated.
- `cadence` is `milestone`, `round`, or `turn`.
- Verification commands are argv arrays. Shell strings are rejected.

## Stage manifest

```yaml
stages:
  - id: api-contract
    scope: Add the agreed API without changing unrelated UI code.
    paths: [src/api/**, test/api/**]
    acceptance_commands:
      - command: npm
        args: [test, --, test/api]
```

Stage IDs must be stable and unique. `paths` is a mechanical completion
allowlist. Each group owns its session and journal independently; a flock
launches child groups concurrently without weakening their individual gates.
