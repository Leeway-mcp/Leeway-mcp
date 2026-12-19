# Maintainer guide

Owner-facing notes: how a release works, which secrets and settings the repository needs, and the one-time clicks in GitHub and npm. Nothing here is needed to contribute; see [CONTRIBUTING.md](../CONTRIBUTING.md) for that.

**`Leeway-mcp` is a GitHub user account, not an organization** (`https://api.github.com/users/Leeway-mcp` answers `"type": "User"`, checked 2026-12-10). There is no organization settings page, no `github.com/orgs/Leeway-mcp/...` URL and no organization-wide policy; every setting below is on the personal account or on the repository. If the project ever moves to an organization, revisit sections 2, 2b and 4.

## 1. How a change reaches users

```
branch ─► pull request ─► CI green ─► merge to main ─► tag vX.Y.Z ─► npm publish (owner, 2FA; or npm-publish.yml with trusted publishing, after the owner's approval) + SBOM
```

1. **Branch.** Work on a branch (`feat/...`, `fix/...`, `chore/...`), never directly on `main`.
2. **Pull request.** Open a PR against `main`. The template asks for the tests that were run, docs, and a no-secrets check.
3. **CI.** `.github/workflows/ci.yml` runs on Node 18 and 22: syntax check, shared-core sync check, extension unit tests, offline boot test, extension package validation. Both jobs (`checks (18)`, `checks (22)`) must pass.
4. **Merge.** Squash or merge once CI is green. With branch protection on (section 4), this is the only way into `main`.
5. **Release the server (npm).**
   1. In a PR, bump the version in all four places and add a CHANGELOG entry:
      - `server/package.json` → `version`
      - `server/server.json` → `version` and `packages[0].version`
      - `server/src/index.js` → `const VERSION = 'X.Y.Z';`
      - `server/package-lock.json` (run `npm install --package-lock-only` in `server/`)
      - `server/mcpb/manifest.json` → `version` (the Claude Desktop bundle; the `mcpb` job refuses a tag that does not match)
      - `server/Dockerfile` → `ARG VERSION=X.Y.Z` (checked by the Docker workflow), and the default tag `${LEEWAY_VERSION:-X.Y.Z}` in `deploy/docker/docker-compose.yml`
   2. Merge it. Then on GitHub: **Releases → Draft a new release → Choose a tag →** type `vX.Y.Z` → **Create new tag on publish**, target `main`, title `leeway-mcp vX.Y.Z`, paste the CHANGELOG entry, **Publish release**.
   3. The tag push starts `.github/workflows/npm-publish.yml`. Its `pack` job checks that the tag equals every version field, packs the tarball from the tag's checkout and runs the full server test suite. With npm trusted publishing switched on ([ops/TRUSTED-PUBLISHING.md](ops/TRUSTED-PUBLISHING.md)) and the version not yet on npm, its `publish` job waits for your approval in the `npm` environment, then **stages** that tarball on npm with provenance and no token; it goes live only when you approve it on npmjs.com (**Staged Packages → Approve**) with npm 2FA. A version with a pre-release suffix (`-rc.1`) goes under the npm dist-tag `next`. With it off, you publish by hand with 2FA before the tag (`docs/releases/RELEASE-CHECKLIST.md`), and the workflow only tests. Either way its `sbom` job attaches `leeway-mcp-X.Y.Z.cdx.json` to the release.
   4. Check the result: for a trusted publish, the npm page shows a **Provenance** section linking back to the workflow run, and `npm audit signatures` in any project that installs `leeway-mcp` reports a verified attestation (ops/TRUSTED-PUBLISHING.md, section 4).
   5. **Bump the Claude Code plugin's pinned server**, only after the npm publish succeeded, in a small PR: `claude-plugin/.mcp.json` → `"args": ["-y", "leeway-mcp@X.Y.Z"]`, `claude-plugin/.claude-plugin/plugin.json` → `version` (patch, so `claude plugin update` picks it up), and the `npx -y leeway-mcp@X.Y.Z` line plus a changelog line in `claude-plugin/README.md`. Not before the publish: the marketplace serves `main`, and a pin to a version npm does not have yet breaks the plugin. `test/claude-plugin.js` accepts a pin between its documented minimum and `server/package.json`.
   6. **Move the Python package's pinned server** in the same PR, only after the npm publish: `LEEWAY_MCP_VERSION` in `python/leeway-guard/src/leeway_guard/client.py` and the doc lines `server/test/python-guard.js` checks. The pin ships inside the `leeway-guard` wheel, so users get it with the next `leeway-guard` release ([PYPI.md](PYPI.md), "The leeway-mcp pin").
6. **Docker image.** The tag `vX.Y.Z` (GitHub creates it when the release is published) starts `.github/workflows/docker-image.yml`: it lints the Dockerfile, builds the image and runs `deploy/docker/smoke-test.sh` (non-root, read-only root, stdio and HTTP checks), then builds `linux/amd64` + `linux/arm64` and pushes `ghcr.io/leeway-mcp/leeway-mcp:X.Y.Z` (plus `:latest` unless the version has a pre-release suffix such as `-rc.1`) with a SLSA provenance attestation (`mode=max`) and an SBOM attached to the image, and signs a GitHub build attestation for the pushed digest. It can also be started by hand (**Actions → Publish Docker image → Run workflow**) from any ref; a manual run pushes only `:X.Y.Z` unless **latest** is ticked. Pull requests that touch `server/` or `deploy/docker/` run only the build and smoke test (`docker.yml`); nothing is pushed. One-time owner steps: section 2b.
   **Claude Desktop bundle.** The same `vX.Y.Z` tag push starts the `mcpb` job of `.github/workflows/release.yml`: it builds `leeway-mcp-X.Y.Z.mcpb` with the official MCPB CLI, install-tests it, creates the GitHub Release of the tag if there is none yet (notes from `docs/releases/vX.Y.Z.md`; the npm workflow is not triggered by a release the job creates, because it uses `GITHUB_TOKEN`) and attaches the bundle plus the stable-name copy `leeway-mcp.mcpb` and a `.sha256`. It marks the release latest unless the version has a pre-release suffix. No secret beyond `GITHUB_TOKEN`. Then switch the site button: `node server/scripts/mcpb-button.mjs` (docs/REGISTRY.md section 3). **Actions → Release → Run workflow** builds the bundle from any ref as a workflow artifact, without a release.
7. **Release Leeway Guard.** Unchanged: bump `extension/manifest.json`, merge, push a tag `guard-vX.Y.Z`; `.github/workflows/release.yml` builds the zips and creates the release, never marked latest (latest stays with the server release the site's bundle link follows). Store uploads stay manual. `guard-v*` releases never trigger the npm workflow.
8. **Release the Python package `leeway-guard`.** Bump `version` in `python/leeway-guard/pyproject.toml` and `__version__`, merge, push a tag `leeway-guard-vX.Y.Z` on `main`; `.github/workflows/pypi.yml` tests, builds and, after your approval in the `pypi` environment, publishes to PyPI with Trusted Publishing (no token). One-time setup and details: [PYPI.md](PYPI.md).

The npm publish job runs **only** for a pushed `vX.Y.Z` tag, with the switch on and after your approval; the Docker publish runs on that `v*` tag push (or a manual dispatch). The PyPI publish runs only on a `leeway-guard-v*` tag push, after a manual approval (a manual dispatch uploads to TestPyPI only). Ordinary pushes, pull requests and Guard tags never publish anything.

If a publish fails after the tests passed (for example `ENEEDAUTH` from a mistyped trusted publisher), fix the cause and use **Actions → Publish leeway-mcp to npm → the failed run → Re-run failed jobs**, or publish by hand with 2FA. npm refuses to publish the same version twice, and the workflow skips a version npm already has.

## 2. Secrets

No secret is needed by CI. npm is published by hand with 2FA, or by npm trusted publishing (GitHub OIDC, no token):
[ops/TRUSTED-PUBLISHING.md](ops/TRUSTED-PUBLISHING.md) has the one-time steps on npmjs.com (the trusted publisher:
`Leeway-mcp` / `Leeway-mcp` / `npm-publish.yml` / environment `npm`, stage-only), the `npm` environment with you as
required reviewer, the switch (repository variable `LEEWAY_NPM_TRUSTED_PUBLISH`), a tag ruleset for `v*`, verification and
rollback. Do not create an `NPM_TOKEN`: the workflow no longer reads one. If one exists in the repository or the `npm`
environment, delete it and revoke the token on npm.

Optional secrets used elsewhere: `TELEGRAM_BOT_TOKEN` (and `TELEGRAM_CHAT`) in the `telegram` environment for
`announce.yml` (community/announce/README.md). Bot tokens, the treasury key and agent keys must never be stored in GitHub.

## 2b. Docker image on GHCR

The image is pushed with the workflow's own `GITHUB_TOKEN` (`packages: write`, only in the publish job); no extra secret is needed.

1. **Optional environment.** The publish job uses the GitHub environment `ghcr`; GitHub creates it on the first run. To gate pushes like npm: **Settings → Environments → `ghcr`** → **Required reviewers** (yourself) and **Deployment branches and tags** → Tag rule `v*`.
2. **After the first release**, the package appears under the user account: **github.com/Leeway-mcp?tab=packages → leeway-mcp** (direct URL `https://github.com/users/Leeway-mcp/packages/container/package/leeway-mcp`). New GHCR packages are **private**. Open it → **Package settings**:
   - **Danger Zone → Change visibility → Public**, so `docker pull ghcr.io/leeway-mcp/leeway-mcp:X.Y.Z` works without a login.
   - **Manage Actions access**: make sure the repository `Leeway-mcp` is listed with **Write** (it is linked automatically through the `org.opencontainers.image.source` label; add it if not).
   - Check that the package page shows the repository link and the README.
3. A user account has no package-creation policy to change (that setting exists only for organizations): the workflow's `GITHUB_TOKEN` creates the package on the first push. If the first push is refused, check that the repository's **Settings → Actions → General → Workflow permissions** still let jobs request `packages: write`.
4. **Verify** a release: `docker buildx imagetools inspect ghcr.io/leeway-mcp/leeway-mcp:X.Y.Z --format '{{json .Provenance}}'` (provenance) and `--format '{{json .SBOM}}'` (SBOM); `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:X.Y.Z --owner Leeway-mcp` (GitHub build attestation).
5. **First tag.** No image has been pushed yet: the first `v*` tag after this workflow merged creates the package. Until then the docs tell users to build the image themselves; after it, drop the "until the first tagged release" notes in README.md, docs/ISOLATION.md and deploy/docker/docker-compose.yml.

If the Docker publish fails after the npm publish succeeded, fix the cause and re-run only the failed job (**Actions → Publish Docker image → the run → Re-run failed jobs**). Pushing the same tag again overwrites it, so never re-run a release for a version whose code changed: cut a new version.

## 3. Private vulnerability reporting and security features

Repository → **Settings → Advanced Security** (called **Code security** on some accounts):

1. **Private vulnerability reporting → Enable.** This makes the **Report a vulnerability** button that [SECURITY.md](../SECURITY.md) points to appear under the **Security** tab.
2. **Dependency graph → Enable** (on by default for public repos).
3. **Dependabot alerts → Enable.** **Dependabot security updates → Enable.** (Version updates are configured by `.github/dependabot.yml`.)
4. **Secret Protection** / **Secret scanning → Enable**, and **Push protection → Enable**, so a pushed token or key is blocked.
5. **Code scanning:** nothing to set up; the CodeQL workflow (`.github/workflows/codeql.yml`: JavaScript/TypeScript and the workflows) and the Scorecard workflow upload their results here. If GitHub offers **CodeQL analysis → Default setup**, leave it off: the advanced setup in the workflow is used instead, and both at once conflict.

When a report arrives: **Security → Advisories →** the draft. Use **Start a temporary private fork** to prepare the fix, **Request CVE** if it affects published versions, then **Publish advisory** after the fixed release is out. Reply to the reporter within 72 hours (the target in SECURITY.md).

Also check that **security@leeway.icu** and **support@leeway.icu** are monitored: security@ is the email channel in SECURITY.md and on the Break Leeway page (`site/break-leeway.html`), support@ is its fallback and the contact in the Code of Conduct.

## 4. Branch protection on `main`

Repository → **Settings → Rules → Rulesets → New ruleset → New branch ruleset**:

1. **Ruleset name:** `main`. **Enforcement status:** **Active**.
2. **Bypass list:** leave empty (or add only *Repository admin* for emergencies; every bypass is logged).
3. **Target branches → Add target → Include default branch.**
4. Under **Branch rules**, tick:
   - **Restrict deletions**
   - **Require a pull request before merging** → required approvals `0` while there is one maintainer (raise it to `1` when a second maintainer joins); tick **Dismiss stale pull request approvals when new commits are pushed** and **Require conversation resolution before merging**
   - **Require status checks to pass** → **Add checks** → `checks (18)` and `checks (22)` (they appear after CI has run once on a PR); tick **Require branches to be up to date before merging**
   - **Block force pushes**
5. **Create.**

Also, under **Settings → Actions → General**:

- **Workflow permissions → Read repository contents and packages permissions** (the workflows request anything more per job).
- Leave **Allow GitHub Actions to create and approve pull requests** unticked.
- Optional: under **Actions permissions**, tick **Require actions to be pinned to a full-length commit SHA** (all workflows already comply).

And for the accounts: `Leeway-mcp` is a user account, so there is no organization-wide "require 2FA" switch. Turn on two-factor authentication on the `Leeway-mcp` account itself (**avatar → Settings → Password and authentication → Two-factor authentication**, preferably a passkey or security key), and on the account of every collaborator with write access (**repository → Settings → Collaborators** lists them; GitHub cannot enforce it for them on a personal repository, so ask).

## 5. OpenSSF Scorecard and badges

`.github/workflows/scorecard.yml` runs on every push to `main`, weekly, and when branch protection changes. With `publish_results: true` it publishes the result to the public Scorecard API.

- The README badge (`https://api.scorecard.dev/projects/github.com/Leeway-mcp/Leeway-mcp/badge`) shows a score after the workflow has run once on `main`. To get the first score right after merging: **Actions → OpenSSF Scorecard → Run workflow** (branch `main`).
- Full report: <https://scorecard.dev/viewer/?uri=github.com/Leeway-mcp/Leeway-mcp>. Findings also appear under **Security → Code scanning**.
- In the repository: **SAST** comes from `.github/workflows/codeql.yml` (CodeQL); **Token-Permissions**, **Dangerous-Workflow**, **Pinned-Dependencies** (actions by SHA, the Docker base image by digest, `npm ci`), **Dependency-Update-Tool** (`.github/dependabot.yml`), **Security-Policy** and **License** are covered by the workflows and files. Pinned-Dependencies stays below 10 while CI installs Python test packages with `pip install` without `--require-hashes` (`ci.yml`, `pypi.yml`, `templates.yml`). **Vulnerabilities** counts the lockfiles under `examples/` too (Dependabot does not watch them).
- Settings, not code: **Branch-Protection** (section 4: with "Block force pushes" and "Restrict deletions" the check reaches tier 1, 3/10; tier 2 needs one required approving review, which a single maintainer cannot give to their own PR) and **Code-Review** (approved PRs among the last 30 changes; a second human reviewer, AI and bot reviews do not count).
- Time: **Maintained** (the repository must be older than 90 days, then at least one commit a week), **Contributors** (people from several organizations).
- Optional: **CII-Best-Practices** (register at <https://www.bestpractices.dev>, answer the questionnaire, add the badge: passing 5, silver 7, gold 10), **Fuzzing** (Scorecard counts OSS-Fuzz, ClusterFuzzLite, or property-based tests with `fast-check` for JavaScript, for example on the policy evaluator), **Signed-Releases** (a `.sigstore.json`, `.sig` or `.intoto.jsonl` next to each GitHub Release asset; npm provenance does not count here; signing needs one more `id-token` job, see docs/REGISTRY.md).

Badges in the README are dynamic and checkable: npm version (shields.io reads the npm registry), CI status (GitHub), license (shields.io reads the repository), and the Scorecard score. Do not add static "audited", "secure" or download-count badges that are not backed by a live source.

## 6. Dependency updates

Dependabot opens PRs weekly for `server/`, `community/` and GitHub Actions. For each:

- Read the changelog of the dependency. For `viem` (pinned exactly), run the full `npm test` locally, since signing and simulation depend on it.
- For an action bump, check that the new SHA belongs to the tagged release (`https://github.com/<owner>/<repo>/releases`).
- `server/package.json` and `community/package.json` contain an `overrides` entry for `ws` (a dependency of `viem`, see the CHANGELOG). Remove it once a `viem` release depends on a fixed `ws` version and `npm audit` stays clean without it.
