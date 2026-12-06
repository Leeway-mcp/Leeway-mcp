# Registry and one-click install: owner steps

Everything below is prepared in the repo; nothing has been submitted. These are the steps only the owner can run. The 1.0.1 directory kit (Glama, PulseMCP, mcp.so, Smithery, awesome-mcp-servers, the Claude Code plugin) and the registry checklist are in [docs/distribution/README.md](distribution/README.md), with paste-ready texts in [docs/distribution/LISTINGS.md](distribution/LISTINGS.md).

| Channel | What is ready | Owner action |
|---|---|---|
| Cursor | Deeplink button on the site, `https://cursor.com/install-mcp` link in the README | none |
| VS Code / Insiders | `vscode:` / `vscode-insiders:` links on the site, `vscode.dev/redirect` links in the README | none |
| Claude Code (MCP) | `claude mcp add -e LEEWAY_PROFILE=readonly -e LEEWAY_EXECUTION=off --transport stdio leeway -- npx -y leeway-mcp` | none |
| Claude Code (plugin) | `claude-plugin/` and the repo-root `.claude-plugin/marketplace.json` ([design notes](design/claude-plugin.md)) | merge to `main`; nothing to submit |
| Claude Desktop | `server/mcpb/manifest.json`, `server/scripts/build-mcpb.mjs`, `mcpb` job in `.github/workflows/npm-publish.yml` | attach the bundle to a server release, then switch the site button on (section 3) |
| Official MCP Registry | `server/server.json` (validated against the `2025-12-11` schema); npm 1.0.1 carries the matching `mcpName` (in `package.json`, as since 0.9.1) | section 1 |
| Smithery | nothing: no submission path since 2026-10-31 | section 2 |

## 0. Release first

The MCP Registry checks that the npm package it points at exists and carries the same `mcpName`. Checked for 0.9.1 on 2026-12-05 (`npm view leeway-mcp@0.9.1 mcpName` printed `io.github.Leeway-mcp/leeway-mcp`); repeat for 1.0.0 after publishing: `npm view leeway-mcp@1.0.0 mcpName`, and `server/server.json` says `1.0.0`.

## 1. Official MCP Registry (`registry.modelcontextprotocol.io`)

Docs: https://modelcontextprotocol.io/registry/quickstart and https://modelcontextprotocol.io/registry/authentication

**Install `mcp-publisher`** (pre-built binary from the registry's GitHub releases):

```bash
# macOS / Linux
curl -L "https://github.com/modelcontextprotocol/registry/releases/latest/download/mcp-publisher_$(uname -s | tr '[:upper:]' '[:lower:]')_$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/').tar.gz" | tar xz mcp-publisher && sudo mv mcp-publisher /usr/local/bin/
# or
brew install mcp-publisher
```

```powershell
# Windows
$arch = if ([System.Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -eq "Arm64") { "arm64" } else { "amd64" }; Invoke-WebRequest -Uri "https://github.com/modelcontextprotocol/registry/releases/latest/download/mcp-publisher_windows_$arch.tar.gz" -OutFile "mcp-publisher.tar.gz"; tar xf mcp-publisher.tar.gz mcp-publisher.exe; rm mcp-publisher.tar.gz
```

**Validate, log in, publish** (from `server/`, where `server.json` lives):

```bash
cd server
mcp-publisher validate

# The name is in the ORGANIZATION namespace io.github.Leeway-mcp/*.
# The plain device flow (`mcp-publisher login github`) currently grants only your personal
# namespace (GitHub App tokens cannot read org roles: modelcontextprotocol/registry#1468).
# You must be an Owner of the Leeway-mcp org and log in with a token that can read your org role:
#   classic PAT with the read:org scope, or a fine-grained PAT for the Leeway-mcp org with
#   Organization permissions > Members > Read-only. No repository scopes are needed.
mcp-publisher login github --token <PAT>

mcp-publisher publish
```

If issue #1468 is fixed by the time you run this, `mcp-publisher login github` (device code at https://github.com/login/device) works too. A third option is publishing from GitHub Actions with `mcp-publisher login github-oidc` (see https://modelcontextprotocol.io/registry/github-actions); that needs a new workflow with `id-token: write` and is not set up here.

**Verify:**

```bash
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp"
```

**Every later release:** bump `version` and `packages[0].version` in `server/server.json` together with `server/package.json` (the publish workflow already refuses a tag that does not match all three) and `claude-plugin/.claude-plugin/plugin.json` (`test/claude-plugin.js` refuses a mismatch). Release, then run `mcp-publisher publish` again.

`server.json` validates against `https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`, still the schema the registry quickstart uses on 2026-12-05. Its description is 92 characters (limit 100), and its title is now "Leeway: spending guardrails for AI agents". The full checklist is in [docs/distribution/README.md § 1](distribution/README.md#1-official-mcp-registry).

## 2. Smithery

Smithery is part of Arcade.dev. Its accounts, API, CLI and SDKs shut down on 2026-10-31, so the `smithery mcp publish` steps that were here no longer work. smithery.ai stays online as a curated public directory (https://smithery.ai/future). For an optional email, see [docs/distribution/LISTINGS.md § 5](distribution/LISTINGS.md#5-smithery-smitheryai).

## 3. Claude Desktop button on the site

The site shows "Leeway.mcpb · coming with the next release" and links nowhere, because no release has the asset yet. Once `v0.7.1` has `leeway-0.7.1.mcpb` attached:

1. In `site/index.html` and `site/docs.html`, replace the
   `<span class="ib__btn ib__btn--soon" data-install-link="mcpb" ...>` with
   ```html
   <a class="ib__btn ib__btn--gold" data-install-link="mcpb" href="https://github.com/Leeway-mcp/Leeway-mcp/releases/download/v0.7.1/leeway-0.7.1.mcpb" download>Download Leeway.mcpb <i>↓</i></a>
   ```
   and change the note under it to "Double-click the file, or drag it into Claude Desktop's Settings → Extensions".
2. Use a **tag-pinned** URL, not `/releases/latest/download/...`. GitHub's "latest" release is currently `guard-v0.1.2` (Leeway Guard), and every Guard release takes it again, so a `/latest/` link to a server asset would break.
3. Run `node server/scripts/check-site-claims.mjs`. It now sends a HEAD request to every `.mcpb` / release-asset link on the site and fails if the file is not there.
4. Optionally replace the README's "coming with the next release" line with the same link.

### Optional: sign the bundle

`npx @anthropic-ai/mcpb@2.1.2 sign <file.mcpb> --cert cert.pem --key key.pem` (see `mcpb sign --help`). An unsigned bundle installs fine; Claude Desktop just shows it as unsigned.

## Building the bundle locally

```bash
cd server && npm install && cd ..
node server/scripts/build-mcpb.mjs
```

The script stages the server with only production dependencies, boots it to write the real 25-tool list into the manifest, runs `mcpb validate` and `mcpb pack` (official CLI `@anthropic-ai/mcpb@2.1.2`, manifest spec `0.3`), and prints `mcpb info`. Defaults inside the bundle: signing off, Base Sepolia only, $50/day, $25/tx, $500 hard cap. The Telegram bot token and chat id are stored as sensitive fields.
