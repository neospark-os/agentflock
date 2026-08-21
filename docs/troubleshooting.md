# Troubleshooting

Commands below assume `npm install --global agentflock@0.1.0-beta.2`. Without a global
install, replace `agentflock` with `npx agentflock@0.1.0-beta.2`.

## Browser is blank or refuses to connect

The old `up` process is no longer listening. Run `agentflock up` again and use
the newly printed URL.

## Token is expired or already used

Bootstrap tokens are single-use and expire after ten minutes. Restart `up` for
a fresh link. Keep the complete token in the URL on first use.

## No configuration found

Run `agentflock init` from the project root. If the configuration already lives
elsewhere, validate it explicitly with
`agentflock config validate --config <path>`. Pass the same `--config <path>` to
subsequent commands such as `doctor`, `up`, and `run`.

## Herdr is missing

```bash
brew install herdr
```

For other platforms, use a verified method from
<https://herdr.dev/docs/install/>.

## Agent CLI missing or waiting for login

Run the CLI directly once and complete its login. Install its Herdr integration
where available, rerun `doctor`, and use `attach` for an interactive prompt.

## Dirty working tree

Commit or stash unrelated changes. `allow_dirty: true` is an explicit escape
hatch, not the recommended default.

## Provider timeout, malformed JSON, or HTTP error

AgentFlock fails closed. Check the API-key variable in the same shell as `up`,
the exact base URL/model ID, `timeout_ms`, `structured_output: none` for servers
that reject `response_format`, and provider quota or availability.

## Group already running

Another process owns it. Use `agentflock status <group>` and the existing UI. Do
not delete lock files while a process may still be alive.
