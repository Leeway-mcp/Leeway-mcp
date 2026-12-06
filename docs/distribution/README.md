# Distribution kit (1.0.2): owner steps

Everything here is prepared. **Nothing has been submitted, published or pushed.** Each step below needs the owner's own account. The texts to paste are in [LISTINGS.md](LISTINGS.md), and the plugin design and sources are in [docs/design/claude-plugin.md](../design/claude-plugin.md). Checked on 2026-12-05.

Order matters: the registry first (others read from it), then Glama, then the awesome-mcp-servers PR, which needs the Glama backlink.

| # | Where | State on 2026-12-05 | Owner action |
|---|---|---|---|
| 0 | GitHub `main` | The plugin is on branch `feat/claude-plugin` | Merge and push, so the `Leeway-mcp/Leeway-mcp` marketplace serves `claude-plugin/` |
| 1 | Official MCP Registry | Not listed (`/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp` returns 0). npm 1.0.2 carries `mcpName: io.github.Leeway-mcp/leeway-mcp` (as 0.9.1, 1.0.0 and 1.0.1 did). `server/server.json` validates against the `2025-12-11` schema | [§1](#1-official-mcp-registry) |
| 2 | Glama | No listing yet (`glama.ai/mcp/servers/Leeway-mcp/Leeway-mcp` returns 404) | Add Server, then claim with `glama.json`, then add the badge ([LISTINGS §2](LISTINGS.md#2-glama-glamaaimcpservers--add-server)) |
| 3 | PulseMCP | Submissions paused; it picks up servers from the official registry | Nothing beyond step 1. If the form reopens, [LISTINGS §3](LISTINGS.md#3-pulsemcp-pulsemcpcomsubmit) |
| 4 | mcp.so | Form open (Type, Repository URL, Name); free review | Submit the free form ([LISTINGS §4](LISTINGS.md#4-mcpso-mcpsosubmit)) |
| 5 | Smithery | No submission path since 2026-10-31 (curated directory, part of Arcade) | Optional email ([LISTINGS §5](LISTINGS.md#5-smithery-smitheryai)) |
| 6 | awesome-mcp-servers | Needs the Glama backlink first | Fork, add the line, open the PR ([LISTINGS §6](LISTINGS.md#6-awesome-mcp-servers-punkpeyeawesome-mcp-servers-pull-request)) |
| 7 | Claude Code plugin | Built and validated, installable from our own marketplace after step 0 | Nothing to submit. Anthropic's directory: do not submit for now ([LISTINGS §7](LISTINGS.md#7-claude-code-plugin)) |
| 8 | Leeway Guard 0.4.0 (Chrome, Firefox, Edge) | Packages built in `extension/dist/`, not uploaded; the stores serve 0.1.3 with 0.3.2 in review | Upload after 0.3.2 is approved, with the new host permission's justification ([GUARD-STORES.md](GUARD-STORES.md)) |

## 1. Official MCP Registry

Docs: https://modelcontextprotocol.io/registry/quickstart and https://modelcontextprotocol.io/registry/authentication (fetched 2026-12-05). The registry is in preview.

**Why a token is needed.** The name is in the **organization** namespace `io.github.Leeway-mcp/*`. The registry grants an org namespace only to an **Owner** of that GitHub organization, and the plain device flow (`mcp-publisher login github`) cannot see org roles today ("GitHub App user tokens cannot read organization memberships", tracking issue modelcontextprotocol/registry#1468). So log in with a personal access token that can read your org role:

- a **classic PAT** with the `read:org` scope, or
- a **fine-grained PAT** created for the `Leeway-mcp` organization with **Organization permissions → Members → Read-only**.

The token needs no repository scopes. Create it at https://github.com/settings/tokens, use it once, then delete it.

**Steps** (Windows PowerShell; the docs also give macOS/Linux and Homebrew):

```powershell
# 1. Install mcp-publisher (official binary from the registry's GitHub releases; v1.8.21 was the latest on 2026-12-05)
$arch = if ([System.Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -eq "Arm64") { "arm64" } else { "amd64" }; Invoke-WebRequest -Uri "https://github.com/modelcontextprotocol/registry/releases/latest/download/mcp-publisher_windows_$arch.tar.gz" -OutFile "mcp-publisher.tar.gz"; tar xf mcp-publisher.tar.gz mcp-publisher.exe; rm mcp-publisher.tar.gz

# 2. From the server folder, where server.json lives (on main, after merging this branch)
cd server
..\mcp-publisher.exe validate

# 3. Log in with the PAT (you must be an Owner of the Leeway-mcp org)
..\mcp-publisher.exe login github --token <PAT>

# 4. Publish
..\mcp-publisher.exe publish
```

**Verify:**

```bash
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Leeway-mcp/leeway-mcp"
```

The answer should list `io.github.Leeway-mcp/leeway-mcp`, version `1.0.2`, titled `Leeway: spending guardrails for AI agents`.

**What was checked here:** `server/server.json` passes ajv against `https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`, still the schema the quickstart uses. Its description is 92 characters (limit 100), and the title is 41. `name` equals `mcpName` in `server/package.json` and in the published npm package. `version` and `packages[0].version` are `1.0.0`. `server/test/claude-plugin.js` keeps these, and the profile tool counts in the `LEEWAY_PROFILE` description, in sync on every `npm test`. `mcp-publisher validate` itself was **not** run here, so run it in step 2.

**Changed on this branch:** the `title` (from "Leeway — policy-guarded wallet for AI agents" to "Leeway: spending guardrails for AI agents"), and the stale tool counts in the `LEEWAY_PROFILE` description (17/22/26 → 24/30/34). The registry reads `server.json` from your folder, not from the npm tarball, so these changes need no npm release.

**Every later release:** bump `version` and `packages[0].version` in `server/server.json` together with `server/package.json` (the publish workflow already refuses a mismatch) and `claude-plugin/.claude-plugin/plugin.json` (the plugin test refuses a mismatch). Release to npm, then run `mcp-publisher publish` again.

Alternative without a PAT: publish from GitHub Actions with `mcp-publisher login github-oidc` (https://modelcontextprotocol.io/registry/github-actions). That needs a new workflow with `id-token: write`, which is not set up.

## 2-6. Directories

Paste-ready fields, the PR line, PR title and description, and the Smithery email are in [LISTINGS.md](LISTINGS.md). In short:

- **Glama:** https://glama.ai/mcp/servers → **Add Server** → repository URL `https://github.com/Leeway-mcp/Leeway-mcp`. After it is indexed, commit `glama.json` (`maintainers`: your GitHub username) at the repository root, run Glama's claim flow, and add the Glama badge to the README.
- **PulseMCP:** nothing to do while submissions are paused; step 1 is the path.
- **mcp.so:** https://mcp.so/submit → Type `MCP Server`, Repository URL, Name. Choose the free review.
- **Smithery:** no form. Optional email to the address on https://smithery.ai/future.
- **awesome-mcp-servers:** fork `punkpeye/awesome-mcp-servers`, insert the line under Finance & Fintech after `laukikk/alpaca-mcp`, then open the PR with the given title and description. Do it after the Glama badge is live.

## 7. Claude Code plugin

- **Own marketplace:** after step 0, users run `/plugin marketplace add Leeway-mcp/Leeway-mcp` and `/plugin install leeway@leeway-mcp`. Every server release must bump `claude-plugin/.claude-plugin/plugin.json` `version`, or `claude plugin update` keeps users on the old copy.
- **Anthropic's directory** (https://claude.ai/directory/manage, paid claude.ai plan): **do not submit unless Anthropic agrees in writing first.** The policy says "We do not generally allow cryptocurrency software in our directory". If they do agree, a submission needs `leeway-mcp@<exact version>` in `.mcp.json` instead of `@latest`, plus three example prompts, a test account and a support contact.
