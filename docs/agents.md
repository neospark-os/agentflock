# Agent CLI integrations

Commands below assume `npm install --global agentflock@0.1.0-beta.1`. Without a global
install, replace `agentflock` with `npx agentflock@0.1.0-beta.1`.

AgentFlock delegates terminal lifecycle and detection to Herdr. The installed
Herdr version is authoritative:

```bash
herdr agent start --help
herdr integration status
```

Common kinds today are `pi`, `claude`, `codex`, `gemini`, `cursor`, `devin`,
`agy`, `cline`, `omp`, `mastracode`, `opencode`, `copilot`, `kimi`, `kiro`,
`droid`, `amp`, `grok`, `hermes`, `kilo`, `qodercli`, and `maki`.

The list is not hardcoded as a compatibility ceiling: `doctor` asks the
installed Herdr binary for its supported kinds. A future Herdr kind can be used
without waiting for a new AgentFlock release.

| Agent | AgentFlock confidence | Recommendation |
|---|---|---|
| Claude Code | Regularly dogfooded | Builder or reviewer |
| Codex | Regularly dogfooded | Builder or reviewer |
| Other Herdr kinds | Runtime supported; less AgentFlock dogfooding | Begin supervised |

If the binary differs from the kind, tell `doctor` what to check:

```yaml
agents:
  builder:
    kind: cursor
    command: cursor-agent
  reviewer:
    kind: codex
```

AgentFlock can confirm that an executable exists, but many CLIs do not expose a
safe noninteractive authentication-status command. Complete the CLI's own login
flow before starting. Use `agentflock attach <group>` for interactive prompts.

Both roles may use different CLIs or two independent instances of the same CLI.
