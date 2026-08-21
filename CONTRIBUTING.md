# Contributing to AgentFlock

AgentFlock is an MIT-licensed local control plane for coordinating CLI coding
agents. Contributions are welcome, especially focused fixes with crash-safety
tests and improvements to the first-run experience.

## Development setup

Requirements:

- Node.js 22.13 or newer;
- `herdr` on `PATH` for runtime integration tests;
- `claude` and/or `codex` on `PATH` for the corresponding real-agent tests.

```bash
npm install
npm run typecheck
npm test
```

Automated tests must never send real prompts to paid agents or open the user's
desktop browser. Browser launch is explicitly opt-in with `--open true`.

## Pull requests

Keep changes milestone-sized and explain:

1. the user-visible outcome;
2. the failure or crash boundary considered;
3. the independent evidence proving the change;
4. any migration or compatibility impact.

Add regression coverage for behavioral changes. For durable operations, test the
boundary between recording intent and applying its consequence. For migration
fixtures, construct the exact shape emitted by the prior implementation rather
than an approximation.

Before opening a pull request:

```bash
npm run typecheck
npm test
npm pack --dry-run
```

## Design constraints

- Milestone cadence remains the default; round and turn control are explicit.
- The coordinator is advisory and cannot manufacture stage completion.
- Agent-authored content is untrusted and rendered as text, never executable HTML.
- Child processes use argv arrays, never shell-interpolated commands.
- Ambiguous crash recovery fails closed to human review.
- New runtime state belongs under the platform state directory, not the tracked repo.

Please open an issue before making a large architectural change. Keep discussions
specific and respectful; maintainers may ask for a smaller first milestone.
