# AgentFlock open-source and publishing plan

**License:** MIT  
**Distribution:** GitHub source repository and Herdr marketplace plugin first;
npm package after the independent npm release gates pass
**Release posture:** supervised and milestone-first; `private: true` remains until
the final release-candidate commit. It guards ordinary workspace publication, but
an explicit tarball publish is a separate path and must be controlled by the
release procedure rather than relying on this flag alone.

## 1. Public-repository preparation

1. Publish at `https://github.com/neospark-sol/agentflock` under the active
   `neospark-sol` organization. Keep the root `herdr-plugin.toml` valid and add the
   GitHub topic `herdr-plugin` so the marketplace can discover it automatically.
2. Confirm the npm name and reserve `agentflock` under the intended npm owner.
3. Add the final repository, homepage, bugs, funding (if any), author, and keywords
   fields to `package.json`; never publish placeholder URLs.
4. Replace the placeholder security-reporting language in `SECURITY.md` with the
   private reporting channel and enable GitHub private vulnerability reporting.
5. Add GitHub issue forms for bugs and feature requests, and a pull-request
   template requiring tests, crash-boundary analysis, migration impact, and docs.
6. Enable branch protection: reviewed pull requests, required test/typecheck/pack
   checks, no force pushes, and signed or provenance-backed release tags.
7. Run a secret and history scan before the first push. The public history must not
   contain provider keys, copied agent transcripts, private repository content, or
   local state databases.
8. The private development history currently contains secret-shaped test fixtures
   that scanners correctly flag even though they are synthetic. Publish the first
   public version from one reviewed, clean release snapshot unless the owner
   explicitly chooses a separately scrubbed full-history migration. Never bypass
   push protection merely because a detected credential is believed to be fake.

## 2. Package contract

The Herdr plugin is the first public installation path. Its root manifest runs
`npm ci` and `npm run build`, then exposes workspace-scoped doctor and control
actions. This GitHub distribution does not require removing `private: true`;
that flag remains a useful workspace guard for the later npm publication, but is
not treated as a tarball-level lock.

The repository/plugin release gate requires:

- `herdr plugin link .` accepts the manifest without warnings;
- `herdr plugin action list --plugin neospark.agentflock` lists the expected
  workspace actions;
- both actions derive the target from Herdr's structured workspace context and
  use argv-array spawning only;
- the control action opens a Herdr tab and never launches an external browser;
- a clean public clone installs with `herdr plugin install neospark-sol/agentflock`.

The later npm artifact must contain only runtime code and public documentation:

- `dist/src/**` required at runtime, excluding compiled tests and fixtures;
- `bin/agentflock.js`;
- `README.md`, `LICENSE`, `SECURITY.md`, and `CONTRIBUTING.md`;
- `examples/minimal/.agentflock/**`.

Before publication:

1. replace the broad `dist` package entry with an explicit runtime allowlist or a
   build output that excludes `dist/test`;
2. add `prepack` to run a clean build and `prepublishOnly` to run typecheck, tests,
   and packed-artifact verification;
3. remove `private: true` only in the release commit;
4. set the initial public version deliberately (`0.1.0` if it has never been
   published), then use SemVer;
5. publish with npm provenance and two-factor authentication.

## 3. Release-candidate gates

From a clean checkout on supported macOS and Linux environments:

```bash
npm ci
npm run typecheck
npm test
npm pack --dry-run
npm pack
```

Install the generated tarball from an unrelated temporary directory and prove:

```bash
npm exec --package /absolute/path/agentflock-0.1.0.tgz agentflock doctor
npm exec --package /absolute/path/agentflock-0.1.0.tgz agentflock up
```

Required acceptance:

- a fresh user can copy `examples/minimal/.agentflock`, run `doctor`, and reach the
  token-gated page without the desktop browser opening automatically;
- a supervised milestone completes through builder, reviewer, mechanical evidence,
  human approval, and durable terminal outcome;
- restart recovery produces no duplicate dispatch and loses no human approval;
- `npm pack` contains no tests, local databases, exchange artifacts, credentials,
  or private source material;
- uninstalling the package does not delete durable state; the README explains its
  platform location and manual removal procedure;
- Windows is labelled unverified until its named-pipe and runtime journey pass.

## 4. Public documentation gate

The README must lead with the public user journey rather than the internal PR
history: install, copy config, set provider key, doctor, up, open the printed URL,
run a group, approve a milestone, recover, and stop. It must also document:

- milestone/round/turn cadence and temporary micromanagement;
- single-group and flock examples;
- what repository data may leave the machine;
- token URL lifetime, loopback binding, and why old URLs stop working;
- provider, Node, herdr, Claude/Codex CLI, and platform prerequisites;
- durable state location, backup, and removal;
- troubleshooting for missing config/key, dirty tree, ownership contention,
  ambiguous dispatch, blocked interactive prompts, and expired links.

## 5. Release procedure

1. Close every non-publication gate while `private: true` remains in place.
2. Prepare the final release commit that removes `private: true` and contains only
   the intended version/metadata changes.
3. From a clean checkout of that exact commit, run the full gate, create the
   tarball, install it in an unrelated temporary directory, and review its file
   list, metadata, checksum, and smoke-test results manually.
4. Merge the already-tested release commit, then create an annotated `v0.1.0` tag
   and GitHub release with user-facing notes, known limitations, and upgrade
   guidance.
5. Publish the exact tested tarball to npm with provenance; do not rebuild between
   testing and publication.
6. Install from the public npm registry in a fresh directory and repeat `doctor`
   plus the local UI bootstrap smoke test.
7. If the smoke test fails, deprecate the npm version, document the issue, and ship
   a new patch version; never replace an already-published artifact.

## 6. Post-release

- Triage security reports privately and normal issues publicly.
- Maintain a changelog from release tags.
- Publish compatibility status for Node, herdr, macOS, Linux, and eventually
  Windows.
- Require the benchmark and supervised dogfood gates before expanding auto mode.
- Measure first-run failures and improve `doctor`/examples before adding more UI.

## Decisions still required before npm publication

- npm owner is `neospark.solutions`; `agentflock` returned unclaimed on
  2026-08-22, but npm has no separate reservation step, so it remains unreserved
  until the first successful publish;
- whether copyright remains “NeoSpark Solutions” or changes before v0.1.0;
- the exact supported macOS/Linux versions for the first public release.

## Public beta publication record

The owner authorized the public prerelease on 2026-08-22 in Australia/Sydney,
and `0.1.0-beta.0` was published to npm to secure the unscoped package name
before stable-release dogfooding completes. The registry timestamp is
2026-08-21 UTC, which is the date used in `CHANGELOG.md`. All remaining gates in
this document still apply before stable promotion.
