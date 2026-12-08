# Distribution kit (1.0.x): owner steps

Everything here is prepared. **Nothing has been submitted, published or pushed.** Each owner step needs the owner's own account. The texts to paste are in [LISTINGS.md](LISTINGS.md), the Leeway Guard store update is in [GUARD-STORES.md](GUARD-STORES.md), and the plugin design is in [docs/design/claude-plugin.md](../design/claude-plugin.md). Every row was re-checked on **2026-12-06** (sources at the end).

Order matters: the official registry first (PulseMCP picks servers up from it once it reopens), then Glama, then the awesome-mcp-servers PR, which needs the Glama backlink.

| # | Where | Automatic or owner step | State on 2026-12-06 | Owner action |
|---|---|---|---|---|
| 1 | Official MCP Registry | **Owner step** (CLI publish with a PAT) | Not listed (`count: 0`). npm 1.0.3 carries `mcpName: io.github.Leeway-mcp/leeway-mcp`; `server/server.json` is valid against the `2025-12-11` schema | [docs/REGISTRY.md § 1](../REGISTRY.md#1-official-mcp-registry-registrymodelcontextprotocolio) |
| 2 | Glama | **Owner step** (its registry import covers hosted Streamable HTTP connectors only, not npm stdio servers) | No listing (`glama.ai/mcp/servers/Leeway-mcp/Leeway-mcp` returns 404) | Add MCP Server, claim with `glama.json`, add the badge ([LISTINGS §2](LISTINGS.md#2-glama-glamaaimcpservers--add-mcp-server)) |
| 3 | PulseMCP | **Automatic from the registry**, once PulseMCP reopens | Submissions paused; the page says it will pick registry servers up "automatically once we are back" | Nothing beyond step 1. If the form reopens: [LISTINGS §3](LISTINGS.md#3-pulsemcp-pulsemcpcomsubmit) |
| 4 | mcp.so | **Owner step** (web form) | Form open: type, Repository URL (required), Name; free review, or a paid instant listing (not needed) | Submit the free form ([LISTINGS §4](LISTINGS.md#4-mcpso-mcpsosubmit)) |
| 5 | Smithery | **Neither**: curated, no submission path since 2026-10-31 | Directory only, part of Arcade.dev | Optional email ([LISTINGS §5](LISTINGS.md#5-smithery-smitheryai)) |
| 6 | awesome-mcp-servers | **Owner step** (pull request) | Rules unchanged at `main` `807032c`: Glama backlink required, alphabetical order | Fork, add the line, open the PR after step 2 ([LISTINGS §6](LISTINGS.md#6-awesome-mcp-servers-punkpeyeawesome-mcp-servers-pull-request)) |
| 7 | Claude Code plugin | **Automatic** (our own marketplace on `main`) | On `main` since 1.0.0 | Nothing to submit. Anthropic's directory: do not submit for now ([LISTINGS §7](LISTINGS.md#7-claude-code-plugin)) |
| 8 | Leeway Guard 0.4.1 (Chrome, Firefox, Edge) | **Owner step** (store uploads) | 0.4.1 built on its own branch (`dist/leeway-guard-0.4.1-*.zip`), not uploaded; the stores serve 0.1.3 with 0.3.2 in review | Deploy the updated privacy page first, then upload after 0.3.2 is approved ([GUARD-STORES.md](GUARD-STORES.md)) |

Tool counts for every listing come from `server/src/profiles.js` (and `server/test/boot.js`, which expects 36): **26** with `LEEWAY_PROFILE=readonly` (none can sign), **32** with `payments`, **36** with `full` (the default). Two more appear only with the opt-in `LEEWAY_ONCHAIN_LIMITS`.

## 1. Official MCP Registry

All steps, the PAT requirement for the organization namespace and what was validated are in [docs/REGISTRY.md § 1](../REGISTRY.md#1-official-mcp-registry-registrymodelcontextprotocolio). In short (Windows): install `mcp-publisher` (v1.8.23), then in `server/`: `mcp-publisher validate`, `mcp-publisher login github --token <PAT with read:org>`, `mcp-publisher publish`. No form: everything comes from `server/server.json`.

## 2-6. Directories

Paste-ready fields, the PR line, PR title and description, and the Smithery email are in [LISTINGS.md](LISTINGS.md). In short:

- **Glama:** https://glama.ai/mcp/servers → **Add MCP Server** → repository URL `https://github.com/Leeway-mcp/Leeway-mcp`, display name, short description. Glama runs automated checks while indexing (license detection, security scan, health test). `glama.json` (`maintainers: ["Leeway-mcp"]`, the user account that owns the repository) is committed at the repository root; run the claim flow (listing URL + `/admin`) signed in as `Leeway-mcp`. Optional, for ranking: a Glama release (Admin → Dockerfile, then Admin → Releases; not a GitHub release). Then add the Glama badge to the README.
- **PulseMCP:** nothing to do while submissions are paused; step 1 is the path.
- **mcp.so:** https://mcp.so/submit → type `MCP Server`, Repository URL, Name. Choose the free review.
- **Smithery:** no form. Optional email to the address on https://smithery.ai/future (the page offers it for setup and migration questions, not for listings, so expect no answer).
- **awesome-mcp-servers:** fork `punkpeye/awesome-mcp-servers`, insert the line under Finance & Fintech after `laukikk/alpaca-mcp`, then open the PR with the given title and description. Do it after the Glama badge is live.

## 7. Claude Code plugin

- **Own marketplace:** users run `/plugin marketplace add Leeway-mcp/Leeway-mcp` and `/plugin install leeway@leeway-mcp`. Every server release must bump `claude-plugin/.claude-plugin/plugin.json` `version`, or `claude plugin update` keeps users on the old copy.
- **Anthropic's directory** (https://claude.ai/directory/manage): **do not submit unless Anthropic agrees in writing first.** The policy says "We do not generally allow cryptocurrency software in our directory". If they do agree, a submission needs `leeway-mcp@<exact version>` in `.mcp.json` instead of `@latest`, plus three example prompts, a test account and a support contact.

## Sources (fetched 2026-12-06)

- Registry: https://modelcontextprotocol.io/registry/quickstart, https://modelcontextprotocol.io/registry/authentication, https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json, `docs/reference/server-json/CHANGELOG.md` in modelcontextprotocol/registry, the registry releases page (latest `v1.8.23`), `https://registry.npmjs.org/leeway-mcp/1.0.1`
- Glama: https://glama.ai/mcp/faq, https://glama.ai/mcp/servers
- PulseMCP: https://www.pulsemcp.com/submit
- mcp.so: https://mcp.so/submit
- Smithery: https://smithery.ai/future
- awesome-mcp-servers: `README.md` and `CONTRIBUTING.md` at `807032c`
