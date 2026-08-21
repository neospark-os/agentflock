# Security policy

## Supported versions

Until the first stable release, security fixes are applied to the latest release
and the `main` branch only.

## Reporting a vulnerability

Do not publish exploitable details in a public issue. Use GitHub's private
vulnerability-reporting form at
`https://github.com/neospark-sol/agentflock/security/advisories/new`. If that form
is unavailable, open a public issue containing no exploit details and ask a
maintainer to establish a private channel.

Include the affected version, platform, reproduction steps, impact, and whether
the issue exposes repository content, secrets, local control sockets, or agent
processes. Maintainers should acknowledge a complete report within five business
days and coordinate disclosure after a fix is available.

## Security boundary

AgentFlock is a local development tool, not a network-isolated sandbox. It:

- binds the web UI to loopback and validates Host, Origin, session, and CSRF data;
- treats agent-authored output as untrusted text;
- redacts common secret patterns before coordinator egress, but cannot guarantee
  detection of every secret;
- sends selected repository evidence to the configured coordinator provider;
- executes configured verification commands and controls local CLI agents with the
  permissions of the user who launched it.

Review configuration, allowed paths, verification commands, provider policy, and
repository state before starting a run. Never expose the local web port through a
public tunnel without adding an appropriate authentication and network boundary.
