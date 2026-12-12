# Maintainer guide

Owner-facing notes: how a release works, which secrets and settings the repository needs, and the one-time clicks in GitHub and npm. Nothing here is needed to contribute; see [CONTRIBUTING.md](../CONTRIBUTING.md) for that.

**`Leeway-mcp` is a GitHub user account, not an organization** (`https://api.github.com/users/Leeway-mcp` answers `"type": "User"`, checked 2026-12-10). There is no organization settings page, no `github.com/orgs/Leeway-mcp/...` URL and no organization-wide policy; every setting below is on the personal account or on the repository. If the project ever moves to an organization, revisit sections 2, 2b and 4.

## 1. How a change reaches users

```
branch ─► pull request ─► CI green ─► merge to main ─► GitHub Release vX.Y.Z ─► npm publish (owner, 2FA; or npm-publish.yml with NPM_TOKEN) + SBOM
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
   3. `.github/workflows/npm-publish.yml` starts. It checks that the tag equals every version field, runs the full server test suite, generates a CycloneDX SBOM, runs `npm publish --access public` from `server/` (without provenance: the job has no `id-token`, because any OIDC token of this repository can publish to the MCP Registry, docs/REGISTRY.md), and attaches `leeway-mcp-X.Y.Z.cdx.json` to the release. A release marked **pre-release** is published under the npm dist-tag `next` instead of `latest`.
   4. Check the result: the npm page shows a **Provenance** section linking back to the workflow run, and `npm audit signatures` in any project that installs `leeway-mcp` reports a verified attestation.
   5. **Bump the Claude Code plugin's pinned server**, only after the npm publish succeeded, in a small PR: `claude-plugin/.mcp.json` → `"args": ["-y", "leeway-mcp@X.Y.Z"]`, `claude-plugin/.claude-plugin/plugin.json` → `version` (patch, so `claude plugin update` picks it up), and the `npx -y leeway-mcp@X.Y.Z` line plus a changelog line in `claude-plugin/README.md`. Not before the publish: the marketplace serves `main`, and a pin to a version npm does not have yet breaks the plugin. `test/claude-plugin.js` accepts a pin between its documented minimum and `server/package.json`.
   6. **Move the Python package's pinned server** in the same PR, only after the npm publish: `LEEWAY_MCP_VERSION` in `python/leeway-guard/src/leeway_guard/client.py` and the doc lines `server/test/python-guard.js` checks. The pin ships inside the `leeway-guard` wheel, so users get it with the next `leeway-guard` release ([PYPI.md](PYPI.md), "The leeway-mcp pin").
6. **Docker image.** The tag `vX.Y.Z` (GitHub creates it when the release is published) starts `.github/workflows/docker-image.yml`: it lints the Dockerfile, builds the image and runs `deploy/docker/smoke-test.sh` (non-root, read-only root, stdio and HTTP checks), then builds `linux/amd64` + `linux/arm64` and pushes `ghcr.io/leeway-mcp/leeway-mcp:X.Y.Z` (plus `:latest` unless the version has a pre-release suffix such as `-rc.1`) with a SLSA provenance attestation (`mode=max`) and an SBOM attached to the image, and signs a GitHub build attestation for the pushed digest. It can also be started by hand (**Actions → Publish Docker image → Run workflow**) from any ref; a manual run pushes only `:X.Y.Z` unless **latest** is ticked. Pull requests that touch `server/` or `deploy/docker/` run only the build and smoke test (`docker.yml`); nothing is pushed. One-time owner steps: section 2b.
   **Claude Desktop bundle.** The same `vX.Y.Z` tag push starts the `mcpb` job of `.github/workflows/release.yml`: it builds `leeway-mcp-X.Y.Z.mcpb` with the official MCPB CLI, install-tests it, creates the GitHub Release of the tag if there is none yet (notes from `docs/releases/vX.Y.Z.md`; the npm workflow is not triggered by a release the job creates, because it uses `GITHUB_TOKEN`) and attaches the bundle plus the stable-name copy `leeway-mcp.mcpb` and a `.sha256`. It marks the release latest unless the version has a pre-release suffix. No secret beyond `GITHUB_TOKEN`. Then switch the site button: `node server/scripts/mcpb-button.mjs` (docs/REGISTRY.md section 3). **Actions → Release → Run workflow** builds the bundle from any ref as a workflow artifact, without a release.
7. **Release Leeway Guard.** Unchanged: bump `extension/manifest.json`, merge, push a tag `guard-vX.Y.Z`; `.github/workflows/release.yml` builds the zips and creates the release, never marked latest (latest stays with the server release the site's bundle link follows). Store uploads stay manual. `guard-v*` releases never trigger the npm workflow.
8. **Release the Python package `leeway-guard`.** Bump `version` in `python/leeway-guard/pyproject.toml` and `__version__`, merge, push a tag `leeway-guard-vX.Y.Z` on `main`; `.github/workflows/pypi.yml` tests, builds and, after your approval in the `pypi` environment, publishes to PyPI with Trusted Publishing (no token). One-time setup and details: [PYPI.md](PYPI.md).

The npm publish job runs **only** when a release is published for a tag that starts with `v`; the Docker publish runs on that `v*` tag push (or a manual dispatch). The PyPI publish runs only on a `leeway-guard-v*` tag push, after a manual approval (a manual dispatch uploads to TestPyPI only). Ordinary pushes, pull requests and Guard tags never publish anything.

If a publish fails after the tests passed (for example a missing token), fix the cause and use **Actions → Publish leeway-mcp to npm → the failed run → Re-run all jobs**. npm refuses to publish the same version twice, so a re-run after a successful publish fails harmlessly.

## 2. Secrets

| Secret | Where | Used by |
|---|---|---|
| `NPM_TOKEN` | GitHub environment `npm` (recommended) or repository secret | `npm-publish.yml` |

No other secret is needed by CI. Bot tokens, the treasury key and agent keys must never be stored in GitHub.

**Create the npm token** (npmjs.com, signed in as an owner of `leeway-mcp`):

1. Make sure your npm account has two-factor authentication on: avatar → **Account** → **Two-Factor Authentication**.
2. Avatar → **Access Tokens** → **Generate New Token** → **Granular Access Token**.
3. Name: `github-actions-leeway-mcp`. Expiration: the shortest you are comfortable renewing (put a reminder in your calendar).
4. **Packages and scopes** → Permissions **Read and write** → **Only select packages and scopes** → `leeway-mcp`. Organizations: no access.
5. **Generate token** and copy it (it is shown once).

**Store it in GitHub** (repository → **Settings**):

1. **Environments → New environment** → name `npm` → **Configure environment**.
2. Optional but recommended: **Required reviewers** → add yourself, so every publish waits for your click. **Deployment branches and tags** → **Selected branches and tags** → **Add deployment branch or tag rule** → Ref type **Tag**, pattern `v*`.
3. **Environment secrets → Add environment secret** → name `NPM_TOKEN`, paste the token, **Add secret**.

(Alternatively **Settings → Secrets and variables → Actions → New repository secret** → `NPM_TOKEN`. The workflow reads either.)

**Later: tokenless publishing.** npm supports trusted publishing from GitHub Actions over OIDC (npmjs.com → package `leeway-mcp` → **Settings → Trusted Publisher → GitHub Actions**: **Organization or user** `Leeway-mcp` (the GitHub user account that owns the repository), repository `Leeway-mcp`, workflow filename `npm-publish.yml`, environment `npm`). It needs npm CLI 11.5.1 or newer in the workflow. Once set up and tested, the `NPM_TOKEN` secret can be deleted and the token revoked on npm. It also needs `id-token: write` on the publish job, which makes that job able to publish to the MCP Registry as well (docs/REGISTRY.md): add it to the allowlist in `server/test/workflow-id-token.js` with an exact step list, replace `npx` with a pinned, verified install and keep `--ignore-scripts`.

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
5. **Code scanning:** nothing to set up; the Scorecard workflow uploads its results here.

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
- Checks that improve only with settings or time, not code: **Branch-Protection** and **Code-Review** (section 4, and merging through PRs), **Maintained** (activity over 90 days), **Contributors** (people from several organizations), **CII-Best-Practices** (optional: register the project at <https://www.bestpractices.dev> and answer the questionnaire), **Signed-Releases** (the SBOM helps; npm provenance needs an `id-token` job, see docs/REGISTRY.md; signing release assets is a possible next step).

Badges in the README are dynamic and checkable: npm version (shields.io reads the npm registry), CI status (GitHub), license (shields.io reads the repository), and the Scorecard score. Do not add static "audited", "secure" or download-count badges that are not backed by a live source.

## 6. Dependency updates

Dependabot opens PRs weekly for `server/`, `community/` and GitHub Actions. For each:

- Read the changelog of the dependency. For `viem` (pinned exactly), run the full `npm test` locally, since signing and simulation depend on it.
- For an action bump, check that the new SHA belongs to the tagged release (`https://github.com/<owner>/<repo>/releases`).
- `server/package.json` and `community/package.json` contain an `overrides` entry for `ws` (a dependency of `viem`, see the CHANGELOG). Remove it once a `viem` release depends on a fixed `ws` version and `npm audit` stays clean without it.
