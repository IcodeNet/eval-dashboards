# npm Publishing Workflow

This document explains how `@icodenet/eval-dashboards` is published to npm.

## Overview

Primary release path uses the trusted-publishing workflow:

- Trigger `.github/workflows/publish.yml` manually with the version in `package.json`
- Trigger it only after the release PR has merged and the selected ref is `main`
- Publishes to npm using GitHub Actions OIDC trusted publishing
- Creates GitHub release + tag (`vX.Y.Z`)
- Does not require an `NPM_TOKEN` secret

The trusted-publishing workflow is the sole supported release path.

## Release acceptance and publication

1. Pass `pnpm check`, the [commit-quality checks](./commit-quality.md) and all
   protected-main checks for the release PR. Include schema compatibility,
   teaching/flag checks, security audit, package consumer verification, offline
   examples, and reproducible report assets. Verify the actual tarball's public
   runtime/type/schema/CLI exports.
2. Address review findings, reply with fixes and evidence, resolve addressed
   threads, merge the release PR, and verify the resulting main revision and
   its raw CI logs. A green feature branch alone is not a release candidate.
3. Release coherent 0.x versions after verified merges rather than after every
   PR. Documentation-only changes do not by themselves require a release.
   A 1.0.0 release and any hosted deployment are separate maintainer decisions.
4. Dispatch `Publish to npm` from verified `main` with the version in
   `package.json`. Use the OIDC workflow; create no alternate token-based
   release path.
5. Inspect its raw log and verify registry version/dist-tags, the GitHub
   release/tag, installed CLI version, and a report generated from the installed
   tarball. If publication is partial or fails, inspect the registry before
   retrying; npm versions cannot be overwritten.

## Runtime compatibility

The package keeps `engines.node: >=20`. Its optional SQLite history store needs
Node 22.5 or newer; file history and static HTML remain available on Node 20.

A fresh npm install resolves runtime dependencies independently of this
repository's pnpm lockfile. The Octokit 22 line currently resolves a request
client that depends on `content-type` 3, whose declared engine is Node >=22,
so strict Node 20 installation of that line fails. The package uses the
compatible Octokit 21 line (resolved REST 21.1.1 / request 9.2.4), preserving
Node 20 support. Revisit that choice when an upgrade passes the same checks;
do not waive the engine error or silently raise the package minimum.

`pnpm verify:package` builds a real tarball, installs it in a fresh consumer with
`--engine-strict`, prints the resolved Octokit tree, compiles public types and
runs ESM/CommonJS, complete-policy, schema, CLI, file-history and offline HTML
checks. It also exercises the installed GitHub client with simulated fetch
responses and generates a mail message in memory. These checks make no live
GitHub writes or email deliveries. SQLite round-trips run where supported.

Required CI runs this installed consumer on Node 20, 22, 24 and 26, while keeping
the full development test suite and documentation tools on Node 22. The main
job restores Node 22 before its remaining checks. A future dependency upgrade
must pass all consumer steps, not only the development suite's green badge.

## Required Secrets

### Trusted publishing

Configure the package on npm for trusted publishing from this GitHub repository and the `Publish to npm` workflow. No npm automation token is required for the primary path.

## Conventional Commit Rules

The repository uses conventional commits for reviewable history and release
notes:

- `feat:` -> minor bump
- `fix:` -> patch bump
- `perf:` -> patch bump
- `feat!:` or `BREAKING CHANGE:` -> major bump
- `docs:` / `chore:` by default do not publish a new release unless configured

This repository also accepts ticket/initial prefixes before the type, for example:

- `[AB#1234] [XY] feat: add grouped report index`
- `[AB#1234] [XY] fix: handle missing suite manifest`

## Publish Flow

1. Finish the release scope on a branch and make all required quality, audit,
   package-consumer, asset, and review checks pass.
2. Update `package.json` for the intended version and write the release notes
   in the release PR.
3. Merge the reviewed release PR to `main`.
4. Verify the resulting `main` commit and its required GitHub Actions checks.
5. From the `main` branch in GitHub Actions, run `.github/workflows/publish.yml`
   manually with the version input.
6. The workflow runs `pnpm release:prepare` before publish, which enforces:
	- project checks (`pnpm check`)
	- deterministic regeneration of release dashboards/screenshots
	- byte-for-byte equality between the candidate assets and the regenerated
	  assets (`docs/images` is checked locally; CI checks the HTML/report files
	  to avoid cross-platform rasterization drift)
7. Publish proceeds only when all checks pass, then creates the npm package and GitHub release.
8. Inspect the raw publish log, confirm the GitHub release/tag points to the
   verified `main` commit, and verify the registry version with `npm view`.

## Local Dry Run

Use dry run to preview next release without publishing:

```bash
pnpm install
pnpm release:prepare
npm pack --dry-run
```

## Manual Publish

Run `.github/workflows/publish.yml` manually from Actions:

- Provide `version` input (must match `package.json`)
- Workflow validates, runs checks, publishes to npm, creates release

The install step in this workflow supports both cases:

- lockfile present -> `pnpm install --frozen-lockfile`
- lockfile absent in ref -> fallback `pnpm install --no-frozen-lockfile`

## Troubleshooting

| Issue | Solution |
|------|----------|
| Push to main does not publish | Run `.github/workflows/publish.yml` with the version from `package.json` |
| PR title lint fails | Rename PR title to conventional format |
| npm publish fails with trusted publishing | Verify the npm package trusted publisher points at this repository and workflow |
| Manual publish version mismatch | Ensure `package.json` version matches manual `version` input |

## Verification

After a successful release:

```bash
npm view @icodenet/eval-dashboards
npm view @icodenet/eval-dashboards version
```
