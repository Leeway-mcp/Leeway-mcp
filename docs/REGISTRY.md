# Registry and one-click install: owner steps

Everything below is prepared in the repo; nothing has been submitted. These are the steps only the owner can run. The directory kit (Glama, PulseMCP, mcp.so, Smithery, awesome-mcp-servers, the Claude Code plugin), with what is automatic and what is an owner step, is in [docs/distribution/README.md](distribution/README.md), with paste-ready texts in [docs/distribution/LISTINGS.md](distribution/LISTINGS.md). Registry facts below were re-checked on **2026-12-06**.

| Channel | What is ready | Owner action |
|---|---|---|
| Cursor | Deeplink button on the site, `https://cursor.com/install-mcp` link in the README | none |
| VS Code / Insiders | `vscode:` / `vscode-insiders:` links on the site, `vscode.dev/redirect` links in the README | none |
| Claude Code (MCP) | `claude mcp add -e LEEWAY_PROFILE=readonly -e LEEWAY_EXECUTION=off --transport stdio leeway -- npx -y leeway-mcp` | none |
| Claude Code (plugin) | `claude-plugin/` and the repo-root `.claude-plugin/marketplace.json` ([design notes](design/claude-plugin.md)) | none (on `main` since 1.0.0); nothing to submit |
| Claude Desktop | `server/mcpb/manifest.json`, `server/scripts/build-mcpb.mjs`, `mcpb` job in `.github/workflows/release.yml` (builds, install-tests and attaches `leeway-mcp.mcpb` on every `v*` tag) | push the `v*` tag, then switch the site button on (section 3) |
| Official MCP Registry | `server/server.json`, valid against the `2025-12-11` schema (ajv, 2026-12-06); npm `leeway-mcp@1.0.4` (the current `latest`) carries `mcpName: io.github.Leeway-mcp/leeway-mcp` | section 1 (not listed yet) |
| Smithery | nothing: no submission path since 2026-10-31, so no `smithery.yaml` | section 2 |
| Glama | `glama.json` at the repository root (`maintainers: ["Leeway-mcp"]`, the account that owns the repository) | add the server, then claim it ([LISTINGS §2](distribution/LISTINGS.md#2-glama-glamaaimcpservers--add-mcp-server)) |

## 0. What the registry checks, and when to publish

- **The npm package must exist and name the server.** For npm packages the registry reads `mcpName` from the published package's `package.json` and refuses the publish when it differs from `name` in `server.json` ("Registry validation failed for package"). `server/package.json` has carried `"mcpName": "io.github.Leeway-mcp/leeway-mcp"` since 0.9.1, so **no package change is needed for 1.0.2**: keep the field. Checked on 2026-12-06: `npm view leeway-mcp@1.0.1 mcpName` prints `io.github.Leeway-mcp/leeway-mcp`.
- **`server.json` is read from your folder, not from npm.** Edits to `server.json` (title, description, environment variables) need no npm release, only a new registry publish. A published registry version is not edited afterwards: the next change goes out with the next version.
- **When.** The registry has no Leeway entry today (`/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp` returns `count: 0` on 2026-12-06). Either publish **1.0.1 now** from `main` once this branch is merged (`server.json` says 1.0.1, matching npm `latest`), or publish **1.0.2** right after `npm view leeway-mcp@1.0.2 mcpName` prints the name and the release branch has flipped `version` and `packages[0].version` to `1.0.2`. Publishing 1.0.1 now and 1.0.2 later is fine: each is its own registry version.

## 1. Official MCP Registry (`registry.modelcontextprotocol.io`)

Docs (fetched 2026-12-06; the registry is still in preview): https://modelcontextprotocol.io/registry/quickstart and https://modelcontextprotocol.io/registry/authentication

**Name and namespace.** `io.github.Leeway-mcp/leeway-mcp` is in the GitHub **organization** namespace `io.github.Leeway-mcp/*` (schema pattern `^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$`, at most 200 characters). The registry grants an organization namespace only to an **Owner** of that organization; ordinary membership is not enough. The plain device flow (`mcp-publisher login github`) **cannot** publish to an organization namespace today: "GitHub App user tokens cannot read organization memberships", so the registry grants only your personal namespace (tracking issue modelcontextprotocol/registry#1468). Log in with a personal access token that can read your org role:

- a **classic PAT** with the `read:org` scope, or
- a **fine-grained PAT** created for the `Leeway-mcp` organization with **Organization permissions → Members → Read-only**.

No repository scopes are needed. Create it at https://github.com/settings/tokens, use it once, then delete it. A token without org access still logs in, but only for your personal namespace, and the publish then fails with "You do not have permission to publish this server". DNS authentication (a TXT record on the apex of leeway.icu) would put the server under `icu.leeway/*`, a different name than the `mcpName` already on npm, so it is not used.

**Steps on Windows (PowerShell),** in the repository on `main` after this branch is merged:

```powershell
# 1. Install mcp-publisher: the official binary from the registry's GitHub releases (v1.8.23 was the latest on 2026-12-06)
$arch = if ([System.Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -eq "Arm64") { "arm64" } else { "amd64" }; Invoke-WebRequest -Uri "https://github.com/modelcontextprotocol/registry/releases/latest/download/mcp-publisher_windows_$arch.tar.gz" -OutFile "mcp-publisher.tar.gz"; tar xf mcp-publisher.tar.gz mcp-publisher.exe; rm mcp-publisher.tar.gz
.\mcp-publisher.exe --help        # lists init, login, logout, publish, status, validate

# 2. Validate, from the folder where server.json lives
cd server
..\mcp-publisher.exe validate

# 3. Log in with the PAT (you must be an Owner of the Leeway-mcp organization)
..\mcp-publisher.exe login github --token <PAT>

# 4. Publish
..\mcp-publisher.exe publish
```

Or move `mcp-publisher.exe` to a folder on your `PATH`, as the quickstart suggests, and drop the `..\`. macOS and Linux: the `curl ... | tar xz` line in the quickstart, or `brew install mcp-publisher`.

**Verify:**

```bash
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp"
```

The answer should list `io.github.Leeway-mcp/leeway-mcp` with the version you published, titled `Leeway: spending guardrails for AI agents`.

**If it fails.** "Registry validation failed for package": the npm version named in `server.json` has no matching `mcpName` (check `npm view leeway-mcp@<version> mcpName`). "You do not have permission to publish this server": the token cannot read your org role (see above). "Invalid or expired Registry JWT token": log in again.

**Alternative without a PAT:** publish from GitHub Actions with `mcp-publisher login github-oidc` (https://modelcontextprotocol.io/registry/github-actions); OIDC is not affected by #1468. That needs a new workflow with `id-token: write`, which is not set up.

**What was checked on 2026-12-06:**
- `server/server.json` passes ajv (draft-07, all errors reported) against `https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`. That is still the newest released schema: the registry's schema changelog (`docs/reference/server-json/CHANGELOG.md` on `main`) lists only a draft after `2025-12-11`, and the quickstart's examples use it.
- `description` is 92 characters (the registry limit is 100) and `title` is 41. `name` equals `mcpName` in `server/package.json` and in the published npm 1.0.1.
- `packages[0]`: `registryType: npm`, `identifier: leeway-mcp`, `version` equal to the top-level `version` and to `server/package.json`, `transport: { "type": "stdio" }`. Icons: an SVG and a 512×512 PNG over https.
- 24 documented environment variables, none required (the server starts with none). Secrets are marked `isSecret: true`: the agent key, the Telegram bot token, the Slack and Discord webhook URLs, the approval-webhook secret and the bundler URL (it can carry an API key). `LEEWAY_PROFILE` states the counts from `server/src/profiles.js`: readonly 26, payments 32, full 36. Added on this branch: `LEEWAY_TOOLS`, `LEEWAY_POLICY_FILE`, `LEEWAY_SANCTIONS` and the Slack and Discord webhook URLs.
- `server/test/claude-plugin.js` keeps the schema URL, the name, the versions, the description length and the profile counts in sync on every `npm test`. `mcp-publisher validate` itself was **not** run here: run it in step 2.

**Every later release:** bump `version` and `packages[0].version` in `server/server.json` together with `server/package.json` (the publish workflow refuses a tag that does not match all three) and `claude-plugin/.claude-plugin/plugin.json` (`test/claude-plugin.js` refuses a mismatch). Release to npm, check `npm view leeway-mcp@<version> mcpName`, then run `mcp-publisher publish` again.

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
