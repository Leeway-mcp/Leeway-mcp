# Registry and one-click install: owner steps

Everything below is prepared in the repo; nothing has been submitted. These are the steps only the owner can run. The directory kit (Glama, PulseMCP, mcp.so, Smithery, awesome-mcp-servers, the Claude Code plugin), with what is automatic and what is an owner step, is in [docs/distribution/README.md](distribution/README.md), with paste-ready texts in [docs/distribution/LISTINGS.md](distribution/LISTINGS.md). Registry facts below were re-checked on **2026-12-09**.

| Channel | What is ready | Owner action |
|---|---|---|
| Cursor | Deeplink button on the site, `https://cursor.com/install-mcp` link in the README | none |
| VS Code / Insiders | `vscode:` / `vscode-insiders:` links on the site, `vscode.dev/redirect` links in the README | none |
| Claude Code (MCP) | `claude mcp add -e LEEWAY_PROFILE=readonly -e LEEWAY_EXECUTION=off --transport stdio leeway -- npx -y leeway-mcp` | none |
| Claude Code (plugin) | `claude-plugin/` and the repo-root `.claude-plugin/marketplace.json` ([design notes](design/claude-plugin.md)) | none (on `main` since 1.0.0); nothing to submit |
| Claude Desktop | `server/mcpb/manifest.json`, `server/scripts/build-mcpb.mjs`, `mcpb` job in `.github/workflows/release.yml` (builds, install-tests and attaches `leeway-mcp.mcpb` on every `v*` tag) | push the `v*` tag, then switch the site button on (section 3) |
| Official MCP Registry | `server/server.json`, valid against the `2025-12-11` schema; npm `leeway-mcp@1.5.4` (the current `latest`, 2026-12-24) carries `mcpName: io.github.Leeway-mcp/leeway-mcp`; the `publish-mcp-registry` job in `.github/workflows/release.yml` publishes every plain `vX.Y.Z` tag on `main` once it is merged (section 1a) | until then, one manual publish of the released version (section 1); not listed yet |
| Smithery | nothing: no submission path since 2026-10-31, so no `smithery.yaml` | section 2 |
| Glama | `glama.json` at the repository root (`maintainers: ["Leeway-mcp"]`, the user account that owns the repository) | add the server, then claim it ([LISTINGS §2](distribution/LISTINGS.md#2-glama-glamaaimcpservers--add-mcp-server)) |

## 0. What the registry checks, and when to publish

- **The npm package must exist and name the server.** For npm packages the registry reads `mcpName` from the published package's `package.json` and refuses the publish when it differs from `name` in `server.json` ("Registry validation failed for package"). `server/package.json` has carried `"mcpName": "io.github.Leeway-mcp/leeway-mcp"` since 0.9.1: keep the field. Checked on 2026-12-09: `npm view leeway-mcp mcpName version` prints `io.github.Leeway-mcp/leeway-mcp` and `1.0.3`.
- **`server.json` is read from your folder, not from npm.** Edits to `server.json` (title, description, environment variables) need no npm release, only a new registry publish. A published registry version is not edited afterwards: the next change goes out with the next version. Publish the `server.json` of the released tag (`git show vX.Y.Z:server/server.json`), whose `version` and `packages[0].version` equal the npm version.
- **When.** The registry has no Leeway entry today (`/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp` returns `count: 0` on 2026-12-09). The `v1.0.4` tag's `server/server.json` names `1.0.4` in both version fields, matching npm `latest`, so **1.0.4 can be published by hand now** (section 1). Every later tag that carries the `publish-mcp-registry` job is published by the workflow (section 1a); each version is its own registry entry.

## 1. Official MCP Registry (`registry.modelcontextprotocol.io`): manual publish

Docs (fetched 2026-12-09; the registry is still in preview and "breaking changes or data resets may occur"): https://modelcontextprotocol.io/registry/quickstart, https://modelcontextprotocol.io/registry/authentication and https://modelcontextprotocol.io/registry/github-actions

**Name and namespace.** `Leeway-mcp` is a GitHub **user account**, not an organization: `https://api.github.com/users/Leeway-mcp` answers `"type": "User"` (checked 2026-12-09, unauthenticated). So `io.github.Leeway-mcp/leeway-mcp` lies in that account's **personal** namespace `io.github.Leeway-mcp/*` (schema pattern `^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$`, at most 200 characters). "GitHub authentication always grants your personal namespace, `io.github.<your-username>/*`" (authentication page), so the plain browser device flow, `mcp-publisher login github`, is enough: **no personal access token**. The organization limitation (device-flow tokens cannot read org roles, modelcontextprotocol/registry#1468) does not apply to a user account. The one requirement: in the browser, be signed in to GitHub **as `Leeway-mcp`** when you enter the device code; any other account gets its own namespace and the publish fails with "You do not have permission to publish this server". (If `Leeway-mcp` is ever converted to an organization, the device flow stops working for it; the OIDC job in section 1a keeps working.) DNS authentication (a TXT record on the apex of leeway.icu) would put the server under `icu.leeway/*`, a different name than the `mcpName` already on npm, so it is not used.

**Steps on Windows (PowerShell),** in any folder (no clone needed), publishing the `server.json` of the released tag. The file is downloaded rather than written through PowerShell, which can re-encode `git show` output:

```powershell
# 1. mcp-publisher, pinned (never the mutable releases/latest URL), checked against the release's sha256 digest
$v = "v1.8.23"
$arch = if ([System.Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -eq "Arm64") { "arm64" } else { "amd64" }
$sha = @{ amd64 = "69addf31645af2fb8f2ca488efb5176237441f4b18e36f4fd55f9520a8980bcc"; arm64 = "fb9ca557dcdcf13936b50f1ad06049c728d26c0682d99ce1ffc186bdcb2bbdd6" }[$arch]
$dir = Join-Path $env:TEMP "mcp-publisher-$v"; New-Item -ItemType Directory -Force $dir | Out-Null
Invoke-WebRequest -Uri "https://github.com/modelcontextprotocol/registry/releases/download/$v/mcp-publisher_windows_$arch.tar.gz" -OutFile "$dir\mcp-publisher.tar.gz"
if ((Get-FileHash "$dir\mcp-publisher.tar.gz" -Algorithm SHA256).Hash.ToLower() -ne $sha) { throw "sha256 mismatch: do not run it" }
tar -xf "$dir\mcp-publisher.tar.gz" -C $dir mcp-publisher.exe
$pub = "$dir\mcp-publisher.exe"

# 2. The released server.json (here v1.0.4), byte for byte from the tag, in a folder of its own
$work = Join-Path $env:TEMP "leeway-registry"; New-Item -ItemType Directory -Force $work | Out-Null
Invoke-WebRequest -Uri "https://raw.githubusercontent.com/Leeway-mcp/Leeway-mcp/v1.0.4/server/server.json" -OutFile "$work\server.json"
cd $work; & $pub validate

# 3. Log in in the browser, signed in to GitHub as Leeway-mcp; then publish and log out
& $pub login github
& $pub publish
& $pub logout
```

The device flow prints a code and `https://github.com/login/device`; the token is kept in `%USERPROFILE%\.config\mcp-publisher\token.json` until `logout`. The sha256 values are the asset digests GitHub shows for the `v1.8.23` release (read 2026-12-09); the workflow additionally checks the Sigstore bundle with cosign (section 1a). macOS and Linux: the same with the `mcp-publisher_<os>_<arch>.tar.gz` asset of the pinned release.

**Verify:**

```bash
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp&version=1.0.4"
```

The answer should list `io.github.Leeway-mcp/leeway-mcp` with the version you published, titled `Leeway: spending limits and approvals for AI agents that pay`.

**If it fails.** "Registry validation failed for package": the npm version named in `server.json` has no matching `mcpName` (check `npm view leeway-mcp@<version> mcpName`). "You do not have permission to publish this server": the browser was signed in to another GitHub account (log out, sign in as `Leeway-mcp`, log in again). "Invalid or expired Registry JWT token": log in again. A version that is already listed cannot be published again: bump the version.

## 1a. Automatic publish from the release workflow (`publish-mcp-registry`)

Source: https://modelcontextprotocol.io/registry/github-actions (fetched 2026-12-09; it pins `mcp-publisher`, verifies its Sigstore bundle with `cosign verify-blob` before extracting it, and says not to switch back to the mutable `releases/latest` URL). The job is in `.github/workflows/release.yml` and needs no secret.

**When it runs.** On a pushed tag `vX.Y.Z` (a plain release: a tag with a pre-release suffix such as `-rc.1` is skipped). It refuses, publishing nothing, when the tag's commit is not on `main` (`git merge-base --is-ancestor` against a fresh fetch of `main`), when the tag differs from `server/package.json`, either version field of `server/server.json` or `server/mcpb/manifest.json`, or when `server.json` `name` or `package.json` `mcpName` is not `io.github.Leeway-mcp/leeway-mcp`.

**Three jobs,** so the OIDC token exists only where nothing else runs:

- **`registry-checks`** (no `id-token`, `contents: read`), in order:
  1. The tag's shape (`^v[0-9]+\.[0-9]+\.[0-9]+$`) first, before any step prints it; then the tag against every version field and the server name.
  2. The tag's commit is on `main`.
  3. Wait until `npm view leeway-mcp@X.Y.Z mcpName` prints `io.github.Leeway-mcp/leeway-mcp`: 220 tries 30 s apart (110 minutes), then fail. npm is published by the owner, or staged by `npm-publish.yml` and approved by the owner with npm 2FA (docs/ops/TRUSTED-PUBLISHING.md), so if npm comes later, re-run the failed job once `npm view` shows the version.
  4. `npm view leeway-mcp@X.Y.Z gitHead` (the commit npm recorded at publish) must be the tag's commit, or an ancestor of it whose `server/` folder is identical (for example when the release date is set in `CHANGELOG.md` after the publish); otherwise nothing is published. **Publish to npm from a git checkout of the release commit.**
  5. Ask the registry for that exact version (`/v0.1/servers/<name>/versions/X.Y.Z`). If it is already listed (a re-run, or a manual publish), `publish-mcp-registry` is skipped and only the listing is checked.
  6. Install cosign (`sigstore/cosign-installer`, pinned by SHA), download `mcp-publisher_linux_amd64.tar.gz` and its `.sigstore.json` from the pinned release (`MCP_PUBLISHER_VERSION: v1.8.23`), check the archive's pinned sha256, then `cosign verify-blob` with certificate identity `https://github.com/modelcontextprotocol/registry/.github/workflows/release.yml@refs/tags/v1.8.23` and issuer `https://token.actions.githubusercontent.com`, and only then extract the binary into `$RUNNER_TEMP`; `mcp-publisher validate` in `server/`.
  7. Hand the verified archive and `server/server.json` to the next job as a one-day artifact, with the sha256 of `server.json` as a job output.
- **`publish-mcp-registry`** (`id-token: write` and nothing else; no checkout, no npm, no third-party action; in the `mcp-registry` environment, where the owner can require a reviewer): download the handover (`actions/download-artifact`, pinned), check that it holds exactly the archive and `server.json`, check the archive's pinned sha256 and the `server.json` sha256 from the first job again, extract, then `mcp-publisher login github-oidc`, `mcp-publisher publish`, `logout` (always).
- **`verify-mcp-registry`** (no permissions): query `https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp&version=X.Y.Z` (10 tries, 30 s apart) and fail unless it lists that name and version with the npm package `leeway-mcp@X.Y.Z`. Runs after a publish, or after a skip because the version was already listed.

**Permissions.** `id-token: write` on `publish-mcp-registry` only; the workflow's top level is `contents: read`. Checkout keeps no credentials; no job of the three installs npm dependencies. No workflow in the repository uses `pull_request_target`, and every action is pinned by a full commit SHA. `server/test/release-workflow.js` pins each of the three jobs: its exact condition, its keys and its exact step list (name, action, keys), with no `continue-on-error`, shell override or extra action.

**What the OIDC token can publish.** The registry maps a GitHub OIDC token to `io.github.<repository_owner>/*` (`internal/api/handlers/v0/auth/github_oidc.go` in modelcontextprotocol/registry at `v1.8.23`): the whole `io.github.Leeway-mcp/*` namespace, not only this server, from any workflow in any repository the `Leeway-mcp` account owns. The tag-on-`main` check is a release-hygiene guard inside this workflow, not a boundary against someone who can push workflows or tags to the repository. A fork runs with its own owner's identity and gets only its own namespace. The real controls are GitHub settings only the owner can make: a tag ruleset so that only the owner can create `v*` tags, and environments with required reviewers. The registry does not let a namespace owner restrict which workflow or job may publish; that has to be asked of the registry maintainers upstream.

**Which jobs can mint an OIDC token.** Every job with `id-token: write` can obtain a token the registry accepts, so each one is a registry publisher. `server/test/workflow-id-token.js` allows exactly these (workflow, job) pairs, each with its exact permissions, condition and step list:

| Job | Why it needs the token | Residual risk |
|---|---|---|
| `release.yml` → `publish-mcp-registry` | the registry publish itself | none beyond the token's namespace: no checkout, no npm, one GitHub-owned action (download-artifact), checked handover; behind the `mcp-registry` environment (give it required reviewers) |
| `pypi.yml` → `publish-pypi` | PyPI Trusted Publishing and PEP 740 attestations | runs a third-party action (`pypa/gh-action-pypi-publish`, SHA-pinned); behind the `pypi` environment with required reviewers |
| `pypi.yml` → `publish-testpypi` | TestPyPI Trusted Publishing (manual runs) | same action; behind the `testpypi` environment (give it required reviewers too) |
| `scorecard.yml` → `analysis` | signs the results published to the Scorecard API (the README badge) | runs `ossf/scorecard-action` (SHA-pinned) on pushes to `main` and weekly, with no environment: a compromise of that action's pinned commit could publish to `io.github.Leeway-mcp/*`. Kept because the badge needs `publish_results`; setting it to `false` and dropping `id-token` removes the risk and the badge |
| `docker-image.yml` → `publish` | Sigstore signing of the GitHub build attestation (`actions/attest-build-provenance`) | runs Docker's actions (setup-qemu, setup-buildx, login, build-push, SHA-pinned) and the image build in the same job; behind the `ghcr` environment, which should have required reviewers |
| `npm-publish.yml` → `publish` | npm trusted publishing (OIDC) and npm provenance for `leeway-mcp`, staged only: the version goes live after the owner's npm 2FA approval (docs/ops/TRUSTED-PUBLISHING.md) | runs only with the repository variable `LEEWAY_NPM_TRUSTED_PUBLISH` = `true`, behind the `npm` environment (required reviewer); no checkout, no `npm ci`, no `npx`; besides download-artifact one GitHub-owned action (setup-node, SHA-pinned, exact Node.js 24.24.0); its only npm commands are `npm --version` and `npm stage publish` of the tarball the `pack` job (no id-token) built, after a sha512 check. A compromise of setup-node's pinned commit or of the npm CLI it installs could publish to `io.github.Leeway-mcp/*` |

`npm-publish.yml` → `publish` requests `id-token` again, rebuilt for npm trusted publishing: the earlier version ran `npm ci` and `npx` with it; now everything that installs or runs package code is in the `pack` and `sbom` jobs, which have no `id-token`. Until the owner switches it on, the job is skipped and the owner publishes by hand with 2FA. Adding `id-token` to any job, or a step to one of the jobs above, fails the test until this table and its allowlist are updated on purpose.

**Dry run.** Run the workflow by hand (Actions → Release → Run workflow, any ref): the `validate-mcp-registry` job checks that the version fields and the name agree, reports whether npm already has that version with the right `mcpName`, downloads and verifies the same pinned `mcp-publisher`, and runs `mcp-publisher validate`. No login, no publish, no `id-token`.

**If the registry resets its data** (preview), re-run the release workflow's failed or completed registry jobs for the latest tag: `registry-checks` finds the version missing and `publish-mcp-registry` publishes it again.

**Updating `mcp-publisher`.** Change `MCP_PUBLISHER_VERSION` and `MCP_PUBLISHER_SHA256` (the `sha256:` digest GitHub shows for `mcp-publisher_linux_amd64.tar.gz` in that release) in both registry jobs, and the version and Windows digests in section 1. The certificate identity follows the version tag. `server/test/release-workflow.js` fails if the two jobs disagree or this page does not name the pinned version.

**What was checked on 2026-12-06** (schema and fields; unchanged in the 1.3.0 candidate):
- `server/server.json` passes ajv (draft-07, all errors reported) against `https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`. That is still the newest released schema: the registry's schema changelog (`docs/reference/server-json/CHANGELOG.md` on `main`) lists only a draft after `2025-12-11`, and the quickstart's examples use it.
- `description` is 92 characters (the registry limit is 100) and `title` is 41. `name` equals `mcpName` in `server/package.json` and in the published npm packages (1.0.1 to 1.0.4).
- `packages[0]`: `registryType: npm`, `identifier: leeway-mcp`, `version` equal to the top-level `version` and to `server/package.json`, `transport: { "type": "stdio" }`. Icons: an SVG and a 512×512 PNG over https.
- 24 documented environment variables, none required (the server starts with none). Secrets are marked `isSecret: true`: the agent key, the Telegram bot token, the Slack and Discord webhook URLs, the approval-webhook secret and the bundler URL (it can carry an API key). `LEEWAY_PROFILE` states the counts from `server/src/profiles.js`: readonly 26, payments 32, full 36.
- `server/test/claude-plugin.js` keeps the schema URL, the name, the versions, the description length and the profile counts in sync on every `npm test`; `server/test/release-workflow.js` checks the registry jobs (triggers, permissions, pins, step order) and that `server.json`, `package.json`, the bundle manifest and the plugin agree. `mcp-publisher validate` runs in both registry jobs and in step 2 of section 1.

**Every later release:** bump `version` and `packages[0].version` in `server/server.json` together with `server/package.json` and `server/mcpb/manifest.json` (the `mcpb` and `registry-checks` jobs refuse a tag that does not match). The Claude Code plugin has its own version since 1.1.0: bump `claude-plugin/.claude-plugin/plugin.json` when its pinned `leeway-mcp@X.Y.Z` in `claude-plugin/.mcp.json` changes (docs/MAINTAINERS.md). Push the tag and publish to npm; the workflow publishes to the registry once `npm view leeway-mcp@<version> mcpName` shows the name.

## 2. Smithery

Smithery is part of Arcade.dev. Its accounts, API, CLI and SDKs shut down on 2026-10-31, so the `smithery mcp publish` steps that were here no longer work. smithery.ai stays online as a curated public directory (https://smithery.ai/future). For an optional email, see [docs/distribution/LISTINGS.md § 5](distribution/LISTINGS.md#5-smithery-smitheryai).

## 3. Claude Desktop button on the site

The site shows "leeway-mcp.mcpb · coming with the next release" and links nowhere, because no release has the asset yet. The button already names its future link in `data-mcpb-url`: the stable asset URL

```
https://github.com/Leeway-mcp/Leeway-mcp/releases/latest/download/leeway-mcp.mcpb
```

1. Push the server tag (`git push origin vX.Y.Z`). The `mcpb` job of `.github/workflows/release.yml` checks the tag against `server/package.json` and `server/mcpb/manifest.json`, builds the bundle with `build-mcpb.mjs` (official CLI: validate, pack, info, then unpack and run it with the manifest's defaults), creates the GitHub Release of the tag if it does not exist (notes from `docs/releases/vX.Y.Z.md`), attaches `leeway-mcp-X.Y.Z.mcpb`, `leeway-mcp.mcpb` and `leeway-mcp.mcpb.sha256`, marks the release **latest** (not for a `-rc` style pre-release) and downloads the stable URL back to compare it byte for byte. It needs only `GITHUB_TOKEN`.
2. `node server/scripts/mcpb-button.mjs --status` shows `HTTP 200` for the stable URL. Then `node server/scripts/mcpb-button.mjs` switches the button in `site/index.html` and `site/docs.html` to a download link and points the Claude Desktop lines of the README and `site/developers.html` at it. It refuses (exit 1, nothing changed) while the URL does not download.
3. `node server/scripts/check-site-claims.mjs` passes: it requires every bundle link and `data-mcpb-url` to be the stable URL, exactly one button per install block, and a 200 for every live link. Commit the four files.

`/releases/latest/` follows the release GitHub marks latest. Guard releases (`guard-v*`) are created with `make_latest: false`, so they no longer take it; the current latest, `guard-v0.1.2`, gives it up as soon as the first server release is created with `--latest`. If a Guard release is ever marked latest by hand, the claims check fails on the next CI run instead of the site linking a 404.

### Optional: sign the bundle

`npx @anthropic-ai/mcpb@2.1.2 sign <file.mcpb> --cert cert.pem --key key.pem` (see `mcpb sign --help`). An unsigned bundle installs fine; Claude Desktop just shows it as unsigned.

## Building the bundle locally

```bash
cd server && npm install && cd ..
node server/scripts/build-mcpb.mjs
```

The script stages the server with only production dependencies, boots it to write the real tool list into the manifest, runs `mcpb validate` and `mcpb pack` (official CLI `@anthropic-ai/mcpb@2.1.2`, the latest on npm on 2026-12-08, manifest spec `0.3`), prints `mcpb info`, then `mcpb unpack`s the file and runs the unpacked server the way Claude Desktop does (`${__dirname}` and the settings' defaults filled in, a scratch HOME, no `LEEWAY_*` from your shell): the defaults must list exactly the `readonly` tools, `tool_profile=full` must list every tool with `doctor` reporting signing off, and an invalid profile must refuse to start. Output: `server/dist/leeway-mcp-<version>.mcpb` and the same file as `server/dist/leeway-mcp.mcpb`. Defaults inside the bundle: the `readonly` tool profile, signing off, Base Sepolia only, $50/day, $25/tx, $500 hard cap. The Telegram bot token and chat id are stored as sensitive fields.
