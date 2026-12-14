# Release Automation

This repository uses **semantic-release** + GitHub Actions to build, test, tag, create GitHub releases, and publish to npm.

## What happens on a release run

The release workflow is [.github/workflows/release.yml](.github/workflows/release.yml).

1. **Tests run first** (lint, typecheck, unit + integration against Camunda 8 via Docker Compose). The job calls the reusable test workflow (`test.yml`, Ubuntu only), so release runs are gated on the same checks.
   Alongside them, the **security gate** checks the repository's open security alerts (see [Security gate](#security-gate)).
2. If tests and the security gate pass, the workflow runs `npx semantic-release`.
3. `semantic-release`:
   - determines the next version from commit messages (Conventional Commits)
   - generates release notes
   - **builds** the package (`npm run build`)
   - publishes to npm
   - creates a GitHub release + comments on included issues/PRs

Release configuration lives in [.releaserc.json](.releaserc.json).

## Security gate

The `security-gate` job calls camunda/sdk-infra's reusable [`sdk-security-gate.yml`](https://github.com/camunda/sdk-infra/blob/main/.github/workflows/sdk-security-gate.yml), the same gate the Camunda SDKs use. The release job does not run unless the gate succeeds, and a gate failure is reported to Slack like any other release failure.

It blocks a release while any of these are open:

- **Code scanning** alerts at `high` or above on the released ref, once CodeQL has analysed the released commit. The gate waits up to 20 minutes for that analysis. CodeQL (default setup) scans pushes to `main` and to `release`, which is a protected branch so that default setup scans it. Each release is judged by the analysis of its own branch.
- **Dependabot** alerts at `high` or above in runtime dependencies, on the default branch (`main`) only. This check is skipped on `release` because the Dependabot API does not filter alerts by ref. Development-only alerts are listed in the run summary but do not block.
- **Secret scanning** alerts, any of them.

A failure of the gate itself (Vault unreachable, an API error) also blocks. Re-run the job once the cause is fixed.

To unblock a release:

- **Fix the alert**, or **dismiss it in the Security tab with a reason** if it is a false positive or a tolerable risk. This is the normal fix.
- **Override (hotfixes only):** set the repository variables `SECURITY_GATE_OVERRIDE_REASON` and `SECURITY_GATE_OVERRIDE_EXPIRES` (`YYYY-MM-DD`, at most 30 days ahead). While valid, findings and gate errors become warnings. Remove both variables after the release.

## Branch and channel strategy

We publish two “streams”:

- **Alpha (prerelease)**: from branch `main`
  - published to npm under the `alpha` dist-tag (so users install via `npm i @camunda8/cli@alpha`)
  - versions look like `2.0.0-alpha.2`

- **Stable (latest)**: from branch `release`
  - published to npm under the default `latest` dist-tag
  - versions look like `2.0.0`

This is controlled by the `branches` setting in [.releaserc.json](.releaserc.json).

## How a release is published

[.releaserc.json](.releaserc.json) runs these plugins in order:

1. `@semantic-release/commit-analyzer` and `@semantic-release/release-notes-generator` pick the version and write the notes.
2. `@semantic-release/exec` writes the version into `package.json` (`npm version --no-git-tag-version`), then runs [`scripts/release/npm-publish.mjs`](scripts/release/npm-publish.mjs), which publishes with `npm publish --tag <alpha|latest>`. `prepublishOnly` builds `dist/` first.
3. `@semantic-release/github` creates the tag, the GitHub release and the "released in" comments.

Publishing uses the npm that comes with the runner's Node. It authenticates with npm trusted publishing (GitHub OIDC, the job's `id-token: write`); there is no npm token. The script refuses an npm older than 11.5.1, the first with trusted publishing, and the workflow's "Smoke GitHub OIDC token exchange" step checks the exchange works before anything is tagged.

c8ctl does not use `@semantic-release/npm`. It installs its own copy of npm, whose bundled `tar`, `glob`, `minimatch` and `undici` carry advisories that no npm release fixes yet (https://github.com/npm/cli/issues/10404), and those copies can't be patched with `overrides`. `semantic-release` still depends on it as a default plugin, so `package.json` replaces it with an empty stub (`scripts/release/no-npm-plugin`, through `overrides`) that throws if it is ever loaded. Don't add it back. `tests/unit/release-config.test.ts` guards this.

The script never moves dist-tags. semantic-release would ask for that (`add-channel`) only if a version released on one branch became reachable from a branch of another channel; with alpha prereleases on `main` and stable releases on `release`, a promotion publishes a new stable version instead. The script fails loudly if it is ever asked.

## npm publishing and OIDC

The release workflow is intended to publish using GitHub Actions **OIDC** (no long-lived npm token stored in GitHub).

- The workflow requests `id-token: write` permissions.
- npm must be configured to trust this GitHub repository for OIDC publishing.
- The publish step uses provenance (`--provenance` / `NPM_CONFIG_PROVENANCE=true`).

## What files get published

npm decides what goes into the published tarball.

In this repo, the `files` field in [package.json](package.json) limits the published contents to:

- `dist/`
- `README.md`
- `LICENSE`

(Plus `package.json` itself and npm’s standard always-included metadata files.)

## Commit message requirements (semantic-release)

semantic-release only creates a new release when there are commits that imply a version bump.

Examples:

- `fix: ...` → patch
- `feat: ...` → minor
- a commit with a `BREAKING CHANGE: ...` footer (a paragraph after the body starting with exactly `BREAKING CHANGE:`) → major

A `!` after the type (`feat!: ...`, `fix(scope)!: ...`) does **not** produce a major on its own: the configured Angular preset can't parse that header, so without the footer the commit triggers no release and is missing from the release notes. A hyphenated `BREAKING-CHANGE:` footer is ignored. See AGENTS.md, *Breaking changes are rare*, for the full table.

Any breaking-change marker in a PR's title or commits blocks the merge until a maintainer applies the `ack-breaking-change` label (the *Breaking change acknowledged* required check).

If you merge commits that don’t follow Conventional Commits, semantic-release may do **no release**.

---

# Maintainer Procedures

## Procedure: Release an alpha version (from `main`)

This is the normal day-to-day prerelease flow.

1. Ensure your changes are merged to `main` with Conventional Commit messages.
2. Push to `main` (merging a PR to `main` is enough).
3. Verify GitHub Actions:
   - Go to Actions → **Release** workflow
   - Confirm the run triggered on `main` completed successfully
4. Verify artifacts:
   - npm: check that a new version exists under the **alpha** dist-tag
     - Example install: `npm i -g @camunda8/cli@alpha`
   - GitHub: confirm a new release + tag were created (tag format is `vX.Y.Z[-prerelease]`)

If the workflow says “no release”:

- Confirm at least one commit since the last tag uses `fix:`, `feat:`, or has a `BREAKING CHANGE:` footer. A `type!:` subject without that footer is not recognized and triggers no release.

### One-time bootstrap (only if the package does not exist on npm yet)

If npm OIDC requires the package to already exist, you can do a one-time manual alpha publish to create it.

1. Update version + tag:
   - `git checkout main && git pull --ff-only`
   - `npm version 2.0.0-alpha.1 -m "chore(release): %s"`
2. Build and publish:
   - `npm ci`
   - `npm run build`
   - `npm publish --tag alpha --access public`
3. Push the commit + tag so semantic-release has the correct baseline:
   - `git push origin main --follow-tags`

After this bootstrap, prefer the automated workflow for subsequent alpha releases.

## Procedure: Release a stable version (self-service, recommended)

Use the **Promote to stable** workflow to cut a stable release without running any git commands locally. It fast-forwards `release` to a commit on `main`, pushing with a `camunda-sdk-automation` GitHub App token from Vault. That push starts CodeQL on `release` and the Release workflow, which publishes under the `latest` dist-tag once its security gate has seen the CodeQL analysis of the promoted commit. A push with the built-in `GITHUB_TOKEN` would start neither.

1. Go to **Actions → Promote to stable → Run workflow**.
2. Leave `ref` as `main` to promote the current tip of `main`, or enter a specific commit SHA / branch on `main`.
3. Run the workflow. It will:
   - fast-forward the `release` branch to the requested commit (fails if that would not be a fast-forward), then
   - the push starts CodeQL and the **Release** workflow on `release`.
4. Verify artifacts (see below): the new version appears on the npm **latest** dist-tag and a GitHub release + tag are created.

> The fast-forward guard means you can only promote commits that already contain the current `release` tip — you can never drop or rewrite already-released stable commits.

## Procedure: Release a stable version (from `release`, manual git)

Stable releases can also be cut by updating the `release` branch directly.

1. Decide what goes into the stable release.
   - Typical approach: fast-forward `release` to the desired commit from `main`.
2. Update `release` locally:
   - `git fetch origin`
   - `git checkout release`
   - `git pull --ff-only`
   - Merge the desired commits from `main`:
     - Option A (recommended when releasing everything currently in `main`):
       - `git merge --ff-only origin/main`
     - Option B (selective):
       - `git cherry-pick <sha> ...`
3. Push `release`:
   - `git push origin release`
4. Verify GitHub Actions:
   - Go to Actions → **Release** workflow
   - Confirm the run triggered on `release` completed successfully
5. Verify artifacts:
   - npm: the new version should be on the **latest** dist-tag (default)
     - Example install: `npm i -g @camunda8/cli`
   - GitHub: confirm a release + tag were created

If you need to re-run without changing commits, you can use **Actions → Release → Run workflow** (workflow_dispatch), but note that semantic-release will still only publish if there are release-worthy commits since the last tag.
