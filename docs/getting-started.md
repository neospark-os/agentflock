# Getting started

This guide starts one supervised Claude Code → Codex pair. Replace either role
with another [Herdr-supported CLI](agents.md) when required.

## Before you begin

You need macOS or Linux, Node.js 22.13+, Herdr, two authenticated coding-agent
CLIs, and either an OpenAI-compatible coordinator endpoint or the native
Anthropic Messages endpoint.

```bash
brew install herdr
herdr integration install claude
herdr integration install codex
herdr integration status
```

For non-Homebrew platforms, follow Herdr's current verified installation
instructions at <https://herdr.dev/docs/install/>.

## Guided setup

From your project root:

```bash
npx agentflock@0.1.0-beta.2 init
```

The starter uses group `default`, Claude as builder, Codex as reviewer,
OpenRouter with `openai/gpt-5.6-luna`, supervised coordinator decisions,
milestone-level review, and a five-round cap. Edit `.agentflock/stages.yaml` so
the milestone has a bounded scope, allowed paths, and suitable acceptance
commands.

## Start safely

```bash
export OPENROUTER_API_KEY='...'
npx agentflock@0.1.0-beta.2 config validate
npx agentflock@0.1.0-beta.2 doctor
npx agentflock@0.1.0-beta.2 doctor --check-provider true  # optional: sends one tiny request
npx agentflock@0.1.0-beta.2 up
```

Keep that terminal open. Copy the complete printed URL into a browser. In a
second terminal:

```bash
npx agentflock@0.1.0-beta.2 run default --run-id onboarding-1
```

Use milestone cadence first and inspect the evidence packet before approval.
If an agent needs an interactive login or permission:

```bash
npx agentflock@0.1.0-beta.2 attach default
```

Read [Operations](operations.md) before leaving a long run unattended,
[Configuration](configuration.md) before adding stages or groups, and
[Providers](providers.md) before changing coordinator services.
