# Operations and recovery

Commands below assume `npm install --global agentflock@0.1.0-beta.1`. Without a global
install, replace `agentflock` with `npx agentflock@0.1.0-beta.1`.

## Normal lifecycle

```bash
agentflock doctor
agentflock up
# second terminal
agentflock run default --run-id release-42
```

`up` owns the local supervisors and web server until stopped. `run` submits work
to an existing supervisor when one is available.

## Stop versus abort

- `stop <group>` stops the local supervisor. Durable run state remains.
- `abort <group> <run-id>` records a terminal human decision for one run.
- `Ctrl-C` on `up` closes the web server and releases ownership cleanly.

## Restart and reconnect

After a crash or machine restart:

```bash
agentflock up
agentflock status default
```

AgentFlock reconciles journals, manifests, and live Herdr panes. Ambiguous
dispatch is never silently repeated; it becomes a human decision. Use the new
URL printed by the restarted process—the old random port/token is obsolete.

## Inspection

```bash
agentflock status default
agentflock logs default release-42
agentflock attach default
agentflock flock-status all release-42
```

`logs` is the durable decision/lifecycle audit trail, not raw terminal output.
`attach` opens the real Herdr session for interactive prompts.

## Runtime state

Runtime data stays outside the project working tree. On Linux it uses
`${XDG_STATE_HOME:-~/.local/state}/agentflock`; macOS uses its platform state
location. Control sockets use a short platform-safe temporary path when needed.

Do not manually remove state for a running group. Stop it first, and back up the
state directory before removal if unfinished history matters.

`agentflock up` starts every configured group and flock coordinator. One failing
group does not prevent unrelated groups from starting. Use group-specific
commands to avoid affecting other work.
