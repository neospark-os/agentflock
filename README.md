# AgentFlock

AgentFlock turns two or more AI coding CLIs into a durable engineering team. A
builder implements a milestone, a reviewer challenges it, and an inexpensive AI
coordinator spots loops, drift, and blockers. [Herdr](https://herdr.dev) keeps
the terminal sessions alive; AgentFlock adds evidence checks, crash recovery,
human approval controls, multi-group coordination, and a local web UI.

> **Public beta:** `0.1.0-beta.2`. Start in supervised mode and review every
> milestone. AgentFlock never opens your desktop browser unless you pass
> `--open true`.

## See the flow

[![Animated AgentFlock pair-programming flow](docs/assets/agentflock-pair-programming-flow-light.gif)](docs/assets/agentflock-pair-programming-flow-light.mp4)

Claude CLI (Opus) builds, Codex CLI (Sol) reviews, Herdr keeps both sessions
alive, and AgentFlock coordinates the evidence and human milestone gate. Click
the animation for the higher-quality 20-second MP4.

The quick start uses the explicit beta package (`npx agentflock@0.1.0-beta.2`). If you
prefer the shorter `agentflock` commands used in the reference guides, install
the same beta globally first:

```bash
npm install --global agentflock@0.1.0-beta.2
```

For a provenance-first install, verify the exact immutable version before
installing it:

```bash
npm view agentflock@0.1.0-beta.2 repository.url dist.integrity dist.attestations
npm install --global agentflock@0.1.0-beta.2
```

The repository must be `neospark-sol/agentflock`, and `dist.attestations`
should contain npm's provenance and publish attestations. Dependency installs
can additionally verify registry signatures and attestations with
`npm audit signatures`.

## Five-minute start

### 1. Install prerequisites

Node.js 22.13 or newer is required. Install Herdr and the coding CLIs you want
to pair:

```bash
brew install herdr
herdr integration install claude
herdr integration install codex
```

Herdr also supports Pi, Gemini, Cursor, Devin, Cline, OpenCode, Copilot, Kimi,
Kiro, Droid, Amp, Grok, Hermes, Kilo, Qoder CLI, Maki, and others. Install and
sign in to each chosen CLI using its own instructions.

### 2. Configure your project

Run this from the repository the agents should work on:

```bash
npx agentflock@0.1.0-beta.2 init
```

The wizard creates `.agentflock/config.yaml` and `.agentflock/stages.yaml`.
For a noninteractive Claude-builder/Codex-reviewer starter:

```bash
npx agentflock@0.1.0-beta.2 init --yes
```

It never writes API keys. Export the environment variable printed by `init`:

```bash
export OPENROUTER_API_KEY='...'
```

### 3. Check and start

```bash
npx agentflock@0.1.0-beta.2 config validate
npx agentflock@0.1.0-beta.2 doctor
npx agentflock@0.1.0-beta.2 up
```

`up` stays running and prints a fresh, single-use local web URL. Open the
complete URL yourself. From a second terminal in the same repository:

```bash
npx agentflock@0.1.0-beta.2 run default --run-id first-run
```

The browser shows turns, evidence, approvals, cadence controls, steering, and
durable history.

## What happens during a run

1. AgentFlock dispatches the milestone to the builder CLI.
2. The builder publishes a nonce-bound artifact through Herdr.
3. The reviewer checks the implementation without modifying it.
4. AgentFlock runs the configured verification commands itself.
5. The coordinator judges convergence and risk from independently collected
   evidence.
6. At the milestone boundary, you approve, steer, or stop the work.

Milestone review is the default. Switch temporarily to round or turn cadence
when you need closer control; safety escalations always stop immediately.

## Everyday commands

| Goal | Command |
|---|---|
| Create starter files | `agentflock init` |
| Validate YAML | `agentflock config validate` |
| Diagnose prerequisites | `agentflock doctor` |
| Test provider connection | `agentflock doctor --check-provider true` |
| Start/reconnect control plane | `agentflock up` |
| Run one group | `agentflock run default` |
| Run several groups | `agentflock flock all` |
| Show group status | `agentflock status default` |
| Show durable audit trail | `agentflock logs default <run-id>` |
| Attach to agent terminals | `agentflock attach default` |
| Abort one run | `agentflock abort default <run-id>` |
| Stop the supervisor | `agentflock stop default` |

Run `agentflock --help` or `agentflock <command> --help` for details.

The provider check sends one small model request and may incur a tiny charge; it
is opt-in. Install shell completion with, for example,
`agentflock completion zsh > ~/.zfunc/_agentflock`.

## Supported integrations

### Coding-agent CLIs

AgentFlock accepts every agent kind exposed by Herdr's `agent start` command:

`pi`, `claude`, `codex`, `gemini`, `cursor`, `devin`, `agy`, `cline`, `omp`,
`mastracode`, `opencode`, `copilot`, `kimi`, `kiro`, `droid`, `amp`, `grok`,
`hermes`, `kilo`, `qodercli`, and `maki`.

Claude Code and Codex receive the heaviest AgentFlock dogfooding today. Other
agents rely on Herdr's integration and should begin in supervised mode. See
[Agent CLIs](docs/agents.md) for executable overrides and current confidence.

### Coordinator providers

The coordinator supports OpenAI-compatible Chat Completions plus native
Anthropic Messages. `init` includes capability-aware presets for OpenRouter,
OpenAI, Anthropic, Gemini, DeepSeek, MiniMax, xAI, Mistral, Groq, Together,
Ollama, and LM Studio. Unknown provider names remain valid for custom
OpenAI-compatible gateways; protocol and reasoning behavior can be explicit in
configuration instead of being guessed from a brand name.

See [Coordinator providers](docs/providers.md) for copyable configurations and
provider-specific caveats.

## Local browser behavior

AgentFlock deliberately does not take over your active browser. `up` prints a
URL; `--open true` is the only option that opens it automatically.

The random local port and bootstrap token belong to the running `up` process.
After stopping or restarting it, an old tab will show
`ERR_CONNECTION_REFUSED` or an expired-token message. Run `agentflock up` again
and use the newly printed URL.

## Herdr plugin

Install AgentFlock from the Herdr marketplace or repository:

```bash
herdr plugin install neospark-sol/agentflock
herdr plugin action list --plugin neospark.agentflock
```

From a Herdr workspace, use **AgentFlock: Check this workspace** or
**AgentFlock: Open control plane**.

## Documentation

- [Getting started](docs/getting-started.md)
- [Configuration reference](docs/configuration.md)
- [Agent CLI integrations](docs/agents.md)
- [Coordinator providers](docs/providers.md)
- [Operations and recovery](docs/operations.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Security policy](SECURITY.md)
- [Contributing](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)

## Development

```bash
npm ci
npm run typecheck
npm test
npm run verify:package
npm run release:check
```

For local plugin development:

```bash
npm run build
herdr plugin link .
herdr plugin action list --plugin neospark.agentflock
herdr plugin unlink neospark.agentflock
```

Maintainers can find the condensed
[architecture notes](docs/internals/implementation-history.md) separately from
the beginner documentation.

AgentFlock is available under the [MIT License](LICENSE). Contributions and
provider/agent compatibility reports are welcome.
