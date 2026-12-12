# Distribution kit (1.0.x): owner steps

Everything here is prepared. **Nothing has been submitted, published or pushed.** Each owner step needs the owner's own account. The texts to paste are in [LISTINGS.md](LISTINGS.md), the Leeway Guard store update is in [GUARD-STORES.md](GUARD-STORES.md), and the plugin design is in [docs/design/claude-plugin.md](../design/claude-plugin.md). Every row was re-checked on **2026-12-06**, row 1 again on **2026-12-09** (sources at the end).

**What is live right now:** `node server/scripts/check-listings.mjs` reports the registry versions, the Glama page and score badge, the PyPI version of `leeway-guard`, whether the GHCR image can be pulled anonymously, and the release assets (`leeway-mcp.mcpb` and its `.sha256`). Read-only, no token; it always exits 0. The `check-listings` job at the end of release.yml writes the same table to the job summary on every plain `vX.Y.Z` tag, and never fails the release.

Order matters: the official registry first (PulseMCP picks servers up from it once it reopens), then Glama, then the awesome-mcp-servers PR, which needs the Glama backlink.

| # | Where | Automatic or owner step | State on 2026-12-06 | Owner action |
|---|---|---|---|---|
| 1 | Official MCP Registry | **Automatic** for every plain `vX.Y.Z` tag on `main` once the `publish-mcp-registry` job (GitHub OIDC, no secret) is merged; **one owner step** before that (CLI publish, browser login, no PAT) | Not listed (`count: 0` on 2026-12-09). npm 1.0.4 (`latest`) carries `mcpName: io.github.Leeway-mcp/leeway-mcp`; the `v1.0.4` tag's `server/server.json` names 1.0.4 | Publish 1.0.4 by hand ([docs/REGISTRY.md § 1](../REGISTRY.md#1-official-mcp-registry-registrymodelcontextprotocolio-manual-publish)); later tags: watch the job ([§ 1a](../REGISTRY.md#1a-automatic-publish-from-the-release-workflow-publish-mcp-registry)) |
| 2 | Glama | **Owner step** (its registry import covers hosted Streamable HTTP connectors only, not npm stdio servers) | No listing (`glama.ai/mcp/servers/Leeway-mcp/Leeway-mcp` returns 404) | Add MCP Server, claim with `glama.json`, add the badge ([LISTINGS §2](LISTINGS.md#2-glama-glamaaimcpservers--add-mcp-server)) |
| 3 | PulseMCP | **Automatic from the registry**, once PulseMCP reopens | Submissions paused; the page says it will pick registry servers up "automatically once we are back" | Nothing beyond step 1. If the form reopens: [LISTINGS §3](LISTINGS.md#3-pulsemcp-pulsemcpcomsubmit) |
| 4 | mcp.so | **Owner step** (web form) | Form open: type, Repository URL (required), Name; free review, or a paid instant listing (not needed) | Submit the free form ([LISTINGS §4](LISTINGS.md#4-mcpso-mcpsosubmit)) |
| 5 | Smithery | **Neither**: curated, no submission path since 2026-10-31 | Directory only, part of Arcade.dev | Optional email ([LISTINGS §5](LISTINGS.md#5-smithery-smitheryai)) |
| 6 | awesome-mcp-servers | **Owner step** (pull request) | Rules unchanged at `main` `807032c`: Glama backlink required, alphabetical order | Fork, add the line, open the PR after step 2 ([LISTINGS §6](LISTINGS.md#6-awesome-mcp-servers-punkpeyeawesome-mcp-servers-pull-request)) |
| 7 | Claude Code plugin | **Automatic** (our own marketplace on `main`) | On `main` since 1.0.0 | Nothing to submit. Anthropic's directory: do not submit for now ([LISTINGS §7](LISTINGS.md#7-claude-code-plugin)) |
| 8 | Leeway Guard 0.4.1 (Chrome, Firefox, Edge) | **Owner step** (store uploads) | 0.4.1 built on its own branch (`dist/leeway-guard-0.4.1-*.zip`), not uploaded; the stores serve 0.1.3 with 0.3.2 in review | Deploy the updated privacy page first, then upload after 0.3.2 is approved ([GUARD-STORES.md](GUARD-STORES.md)) |

Tool counts for every listing come from `server/src/profiles.js` (and `server/test/boot.js`, which expects 36): **26** with `LEEWAY_PROFILE=readonly` (none can sign), **32** with `payments`, **36** with `full` (the default). Two more appear only with the opt-in `LEEWAY_ONCHAIN_LIMITS`.

## 1. Official MCP Registry

`Leeway-mcp` is a GitHub **user account** (`https://api.github.com/users/Leeway-mcp` answers `"type": "User"`, 2026-12-09), so `io.github.Leeway-mcp/*` is its personal namespace: the browser device flow `mcp-publisher login github`, signed in as `Leeway-mcp`, can publish it, and no personal access token is needed. Manual steps for the released version are in [docs/REGISTRY.md § 1](../REGISTRY.md#1-official-mcp-registry-registrymodelcontextprotocolio-manual-publish). In short (Windows): download the pinned `mcp-publisher` (v1.8.23) and check its sha256, fetch the tag's `server/server.json`, then `mcp-publisher validate`, `mcp-publisher login github`, `mcp-publisher publish`, `mcp-publisher logout`. No form: everything comes from `server/server.json`.

From the release that carries it, the `publish-mcp-registry` job in `.github/workflows/release.yml` does this on every plain `vX.Y.Z` tag on `main`: it waits for npm to serve the version with the right `mcpName`, verifies the pinned `mcp-publisher` with its sha256 and Sigstore bundle, logs in with GitHub OIDC (`id-token: write` on that job only), validates, publishes and fails unless the registry API lists the version. A manual run of the workflow only validates. Details, including what the OIDC token can publish (all of `io.github.Leeway-mcp/*`), in [docs/REGISTRY.md § 1a](../REGISTRY.md#1a-automatic-publish-from-the-release-workflow-publish-mcp-registry).

## 2-6. Directories

Paste-ready fields, the PR line, PR title and description, and the Smithery email are in [LISTINGS.md](LISTINGS.md). In short:

- **Glama:** https://glama.ai/mcp/servers → **Add MCP Server** → repository URL `https://github.com/Leeway-mcp/Leeway-mcp`, display name, short description. Glama runs automated checks while indexing (license detection, security scan, health test). `glama.json` (`maintainers: ["Leeway-mcp"]`, the user account that owns the repository) is committed at the repository root; run the claim flow (listing URL + `/admin`) signed in as `Leeway-mcp`. Optional, for ranking: a Glama release (Admin → Dockerfile, then Admin → Releases; not a GitHub release). Then add the Glama badge to the README.
- **PulseMCP:** nothing to do while submissions are paused; step 1 is the path.
- **mcp.so:** https://mcp.so/submit → type `MCP Server`, Repository URL, Name. Choose the free review.
- **Smithery:** no form. Optional email to the address on https://smithery.ai/future (the page offers it for setup and migration questions, not for listings, so expect no answer).
- **awesome-mcp-servers:** fork `punkpeye/awesome-mcp-servers`, insert the line under Finance & Fintech after `laukikk/alpaca-mcp`, then open the PR with the given title and description. Do it after the Glama badge is live.

## 7. Claude Code plugin

- **Own marketplace:** users run `/plugin marketplace add Leeway-mcp/Leeway-mcp` and `/plugin install leeway@leeway-mcp`. Every plugin change, including a new pinned `leeway-mcp@X.Y.Z` in `claude-plugin/.mcp.json`, must bump `claude-plugin/.claude-plugin/plugin.json` `version` (the plugin has its own version since 1.1.0), or `claude plugin update` keeps users on the old copy.
- **Anthropic's directory** (https://claude.ai/directory/manage): **do not submit unless Anthropic agrees in writing first.** The policy says "We do not generally allow cryptocurrency software in our directory". If they do agree, a submission needs `leeway-mcp@<exact version>` in `.mcp.json` instead of `@latest`, plus three example prompts, a test account and a support contact.

## 8. GitHub Marketplace: the policy check action

Marketplace lists only a public repository with `action.yml` at its root and no workflow files, so the action gets its own repository (suggested: `Leeway-mcp/policy-check-action`). `node scripts/export-action-repo.mjs <empty folder>` writes that layout from `actions/policy-check/`: `action.yml`, README (monorepo links made absolute, `uses: Leeway-mcp/policy-check-action@v1.0.0`), LICENSE, `src/`, `test/`, `engine/` (the action's default leeway-mcp with every dependency locked, written by `node scripts/action-engine-lock.mjs`), a `package.json` with `leeway-mcp` pinned as the only devDependency and a `package-lock.json` from the same lock (so `npm ci --ignore-scripts && npm test` works there), and `EXPORT.json` (source commit and file hashes). `--force` replaces only a previous export of this action: the folder may hold only the files its `EXPORT.json` lists (plus `.git` and `node_modules`), and only those are deleted. The CI job `policy-check-pinned-engine` runs the suite in that layout against `leeway-mcp` from npm once the default version is published. The standalone repository must never get a workflow with `id-token: write` (any OIDC token of the account can publish to the MCP Registry, docs/REGISTRY.md). `actions/policy-check/test/export.test.mjs` runs the action's suite inside the export. The owner creates the repository, pushes the export, tags `v1.0.0` and publishes the release to Marketplace. Publish only once the action's default `leeway-version` (an exact version) is on npm. The scan action (task 5.3) will follow the same way.

## Sources (fetched 2026-12-06; registry rows again 2026-12-09)

- Registry: https://modelcontextprotocol.io/registry/quickstart, https://modelcontextprotocol.io/registry/authentication, https://modelcontextprotocol.io/registry/github-actions (2026-12-09), https://api.github.com/users/Leeway-mcp (2026-12-09), https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json, `docs/reference/server-json/CHANGELOG.md` in modelcontextprotocol/registry, the registry releases page (latest `v1.8.23`), `https://registry.npmjs.org/leeway-mcp/1.0.1`
- Glama: https://glama.ai/mcp/faq, https://glama.ai/mcp/servers
- PulseMCP: https://www.pulsemcp.com/submit
- mcp.so: https://mcp.so/submit
- Smithery: https://smithery.ai/future
- awesome-mcp-servers: `README.md` and `CONTRIBUTING.md` at `807032c`
