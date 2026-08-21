# Changelog

Notable changes to AgentFlock are documented here. The project follows semantic
versioning once it reaches a stable release; beta releases may still refine
configuration with documented migration guidance.

## Unreleased

## 0.1.0-beta.1 — 2026-08-21

- Add guided `agentflock init`, configuration validation, version/help, shell
  completion, JSON diagnostics, and opt-in live provider checks.
- Follow the installed Herdr agent-kind catalogue dynamically while retaining
  current presets for common coding CLIs.
- Support arbitrary OpenAI-compatible coordinator endpoints, optional bearer
  authentication, configurable timeout, and optional JSON response mode.
- Replace the contributor-heavy README with a beginner-first quick start and
  focused configuration, provider, agent, operations, and troubleshooting docs.
- Verify onboarding through the actual packed npm artifact from an empty project.
- Correct package metadata after the repository moved to
  `neospark-sol/agentflock`, publish through npm Trusted Publishing with
  provenance, and document exact-version verification.

## 0.1.0-beta.0 — 2026-08-21

- First public beta: durable builder/reviewer orchestration, Herdr runtime,
  evidence collection, crash recovery, human cadence controls, local web UI,
  multi-group flocks, npm package, and Herdr plugin.
