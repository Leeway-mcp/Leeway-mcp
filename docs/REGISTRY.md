# Registry and one-click install: owner steps

Everything below is prepared in the repo; nothing has been submitted. These are the steps only the owner can run.

| Channel | What is ready | Owner action |
|---|---|---|
| Cursor | Deeplink button on the site, `https://cursor.com/install-mcp` link in the README | none |
| VS Code / Insiders | `vscode:` / `vscode-insiders:` links on the site, `vscode.dev/redirect` links in the README | none |
| Claude Code | `claude mcp add leeway -- npx -y leeway-mcp` | none |
| Claude Desktop | `server/mcpb/manifest.json`, `server/scripts/build-mcpb.mjs`, `mcpb` job in `.github/workflows/npm-publish.yml` | cut the next server release, then switch the site button on (section 3) |
| Official MCP Registry | `server/server.json` (validated against the `2025-12-11` schema) | section 1 |
| Smithery | the `.mcpb` from the release | section 2 |

## 0. Release first

The MCP Registry checks that the npm package it points at exists and carries the same `mcpName`. `server/server.json` says `0.7.1`, but npm's latest is `0.7.0`, so the registry would reject a publish today.

1. Publish a GitHub Release with tag `v0.7.1` (not a `guard-v*` tag).
2. `npm-publish.yml` tests, publishes `leeway-mcp@0.7.1` to npm with provenance, attaches the SBOM, and then the new `mcpb` job attaches `leeway-0.7.1.mcpb` and `leeway.mcpb` to the same release.
3. Check: `npm view leeway-mcp@0.7.1 mcpName` prints `io.github.Leeway-mcp/leeway-mcp`.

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
curl "https://registry.modelcontextprotocol.io/v0/servers?search=io.github.Leeway-mcp/leeway-mcp"
```

**Every later release:** bump `version` and `packages[0].version` in `server/server.json` together with `server/package.json` (the publish workflow already refuses a tag that does not match all three), release, then `mcp-publisher publish` again.

What changed in `server.json` for this: added `title` ("Leeway"), `websiteUrl` and the `LEEWAY_EXECUTION` variable. It validates against `https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json` (the current released schema); the description is 92 characters, under the 100-character limit.

## 2. Smithery

Smithery (now part of Arcade) lists local stdio servers as MCP Bundles. **No `smithery.yaml` is needed**, so none was added. The `smithery mcp publish <bundle.mcpb>` command comes from the `@smithery/cli` README (4.11.1).

```bash
npx -y @smithery/cli@4.11.1 auth login
npx -y @smithery/cli@4.11.1 namespace list          # pick or create your namespace
npx -y @smithery/cli@4.11.1 mcp publish ./leeway-0.7.1.mcpb -n <namespace>/leeway
```

Use the `.mcpb` attached to the `v0.7.1` release, or build it locally with `node server/scripts/build-mcpb.mjs` (writes `server/dist/leeway-0.7.1.mcpb`).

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
