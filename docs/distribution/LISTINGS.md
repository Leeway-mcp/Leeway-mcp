# Leeway 1.0.x: ready-to-paste directory entries

Checked on **2026-12-11** against `leeway-mcp@1.0.4`, the npm `latest` (this repository at the release commit). On the next release, replace the version in the fields below; nothing else here changes with it: `server/package.json`, `server/server.json`, `server/src/tools.js` and `server/src/profiles.js`. Owner steps per directory are in [README.md](README.md).

**Ground rules**
- Version **1.0.4** today (`npm view leeway-mcp version`). Claim only what the published package does.
- Developer listings never mention the project's token. Neither the MCP server nor Leeway Guard requires it, and no listing may suggest otherwise. No prices, no yield, earn or APY language, never "audited".
- Write "limits enforced in the server's code". Never write "on-chain limits": the 0.8 Coinbase Spend Permission support is opt-in (`LEEWAY_ONCHAIN_LIMITS`), and its end-to-end run is still pending (docs/ROADMAP.md).
- Signers (Privy, Turnkey, Safe), team approvals and Leeway Verified are **previews**. Say so, or leave them out.
- Never call our own red-team rounds or reviews "independent". Where it matters, say "internal red-team rounds and hands-on reviews".
- Not available today, so do not list: a published Docker image, a Claude Desktop `.mcpb` on a release, a listing in Anthropic's directory.

**Name.** Four unrelated servers in the official registry use the word Leeway (`io.github.leeway-run/leeway` and `to.leeway/drive` are titled exactly "Leeway"; also `tech.leeway/financial-data` and `com.leewaystudio/code-synapse`; checked 2026-12-05). Never use a bare "Leeway" as a title:
- Title (up to 100 chars): **`Leeway: spending guardrails for AI agents`** (41). This is the `title` in `server/server.json` on this branch.
- Short name (fields of about 30 chars or less): **`Leeway Wallet (leeway-mcp)`** (26).
- Always include `npx -y leeway-mcp` or `leeway.icu`; nobody else has them.

---

## 0. Shared facts

| Field | Value |
|---|---|
| Title | `Leeway: spending guardrails for AI agents` |
| Short name | `Leeway Wallet (leeway-mcp)` |
| Registry name | `io.github.Leeway-mcp/leeway-mcp` (the `mcpName` in the npm package) |
| npm | `leeway-mcp` 1.0.4 · https://www.npmjs.com/package/leeway-mcp |
| Install | `npx -y leeway-mcp` |
| Claude Code (MCP) | `claude mcp add -e LEEWAY_PROFILE=readonly -e LEEWAY_EXECUTION=off --transport stdio leeway -- npx -y leeway-mcp` |
| Claude Code (plugin) | `/plugin marketplace add Leeway-mcp/Leeway-mcp` then `/plugin install leeway@leeway-mcp` (since 1.0.0 on `main`) |
| Transport | stdio (local). Optional Streamable HTTP mode for self-hosting (`npx leeway-mcp http`, token required) |
| Language | JavaScript (Node 18.17 or later, ESM, no build step) |
| License | MIT |
| API keys needed | None |
| Tools | **36** with the default `full` profile: 22 read-only, 4 Equity Rails (read-only), 10 execution and approvals. The `readonly` profile lists 26 and none can sign. Two more (`onchain_limits`, `revoke_onchain_permission`) appear only with the opt-in `LEEWAY_ONCHAIN_LIMITS` |
| Chains | Ethereum, Base, Arbitrum, Optimism, Polygon, BNB Chain, Avalanche, Robinhood Chain, plus Base Sepolia, Sepolia and Polygon Amoy testnets |
| Default safety | Signs only on Base Sepolia until the owner enables a chain. `LEEWAY_EXECUTION=off` disables every signing tool, and the one-click installs and the plugin start with the `readonly` profile |
| Repository | https://github.com/Leeway-mcp/Leeway-mcp (server in `server/`) |
| Website / docs | https://leeway.icu/ · https://leeway.icu/docs.html |
| Security policy | https://github.com/Leeway-mcp/Leeway-mcp/blob/main/SECURITY.md |
| Threat model | https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/THREAT_MODEL.md |
| Privacy | https://leeway.icu/privacy.html |
| Support | support@leeway.icu |
| X | https://x.com/Leewayicu |
| Icon | `server/mcpb/icon.png` (512×512). Hosted: https://raw.githubusercontent.com/Leeway-mcp/Leeway-mcp/main/server/mcpb/icon.png · https://leeway.icu/assets/favicon.svg |

### One-liners

| Id | Length | Text | Use for |
|---|---|---|---|
| L60 | 61 | `Spending guardrails for AI agents. Every spend checked first.` | tagline fields |
| L80 | 75 | `Spending guardrails for AI agents: simulate, limit and approve every spend.` | short fields of 80 or less |
| L100 | 92 | `Policy-guarded on-chain tools for AI agents: risk scans, guarded swaps, tx simulation, x402.` | the `description` in `server/server.json` (registry limit 100) |
| L160 | 151 | `Spending guardrails for AI agents: risk scans, pre-sign simulation, guarded swaps and x402 payments under limits enforced in code, with human approval.` | Glama, mcp.so, PulseMCP |

### Long description (plain text)

```
Leeway (npm: leeway-mcp) is an open-source MCP server that puts spending guardrails between an AI agent and a wallet. Agents can read markets, scan tokens and addresses for risk, simulate transactions, swap, pay HTTP 402 (x402) resources and check tokenized stocks, but every spend goes through the same gate:

1. Simulate: the exact transaction is dry-run on live chain state (assets in and out, approvals, reverts). Drainer patterns and reverts are blocked.
2. Policy: per-transaction limit, daily budget, hard cap, per-counterparty budgets, velocity limits, allow and deny lists, and an optional policy file. Calls to contracts that are not allowlisted, and anything that changes who controls an account or contract, always need a human. The answer is allow, needs_approval or deny, with reasons.
3. Human: anything that needs approval goes to the owner in Telegram, Slack, Discord, email or the CLI. Approvals are bound to the exact parameters and single use.
4. Sign and record: only then does the agent wallet sign, and the spend lands in a hash-chained ledger.

Limits live in the server's code, not in the prompt, and no tool returns key material. If a risk data source is down, Leeway fails closed. Since 0.9, the Leeway Firewall (a local JSON-RPC proxy) puts the same checks in front of a wallet the agent already uses, with intent mandates, multi-agent budgets and spend radar alerts. 36 tools (26 in the read-only profile, where none can sign), 8 mainnets plus testnets, no API keys. Signing is testnet-only until the owner opts in. MIT.
```

### Medium description (Markdown)

```markdown
**Leeway** (`npx -y leeway-mcp`) puts spending guardrails between AI agents and a wallet. Agents can scan tokens, simulate transactions, swap and pay x402 resources, but every spend is **simulated first**, checked against **limits enforced in code** (per-tx, daily, hard cap, per-counterparty, velocity, allow and deny lists, policy file) and sent to **a human** (Telegram, Slack, Discord, email or CLI) when it needs approval. Unknown contract calls and control changes always need a human. No tool returns key material.

- 36 tools: market data, risk, simulation, policy, swaps, x402, tokenized-stock parity checks, spend radar, ledger export, Leeway Verified (preview), wallet and approvals. Start with the `readonly` profile (26 tools, none can sign)
- Leeway Firewall (0.9): the same checks in front of the wallet your agent already uses, as a local JSON-RPC proxy
- Signing is testnet-only until you opt in; fails closed when risk data is unavailable
- Hash-chained spend ledger, `doctor` setup check, no API keys, MIT
```

### Tool list

```
Read-only (22): get_price, trending_tokens, get_gas, get_balance, scan_token, check_address, swap_quote, simulate_tx, policy_check, policy_explain, x402_quote, spending_report, my_budget, list_sessions, list_intents, intent_status, verify_ledger, ledger_export, spend_report, radar_alerts, verified_statement (preview), verified_attest (preview)
Equity Rails (4): get_equity_quote, parity_check, market_hours, equity_policy_check
Execution and approvals (10): wallet_info, send_transaction, execute_swap, x402_pay, list_allowances, revoke_allowance, approval_status, list_approvals, list_grants, propose_intent (asks the owner for an intent mandate; signs nothing)
Profiles: readonly (26) = Read-only + Equity Rails; payments (32) adds x402_pay, wallet_info, approval_status, list_approvals, list_grants, propose_intent; full (36) is everything
```

### Tags and categories

Primary: `wallet`, `ai-agents`, `security`, `spend-limits`, `transaction-simulation`, `x402`, `human-in-the-loop`, `crypto`, `defi`
Secondary: `payments`, `ethereum`, `base`, `evm`, `swap`, `risk-scanner`, `telegram`, `tokenized-stocks`, `policy`, `guardrails`

Categories: **Finance / Fintech** first, **Security** second. Where "Blockchain / Crypto" exists, use it first.

### Client config (for sites that ask for JSON)

```json
{
  "mcpServers": {
    "leeway": {
      "command": "npx",
      "args": ["-y", "leeway-mcp"],
      "env": {
        "LEEWAY_PROFILE": "readonly",
        "LEEWAY_EXECUTION": "off",
        "LEEWAY_DAILY_LIMIT_USD": "50",
        "LEEWAY_PER_TX_LIMIT_USD": "25"
      }
    }
  }
}
```

### Images (on GitHub `main`; raw URL: `https://raw.githubusercontent.com/Leeway-mcp/Leeway-mcp/main/<path>`)

| File | Shows |
|---|---|
| `.github/assets/social-preview.png` (1280×640) | Brand cover |
| `.github/assets/readme-flow.png` (1600×420) | Agent asks → simulate → policy → human → sign and record |
| `site/docs/img/policy-decisions.jpg` | `policy_check` ALLOW / NEEDS_APPROVAL / DENY |
| `site/docs/img/playground-simulate.jpg` | `simulate_tx` in the playground |
| `site/docs/img/agent-chat.jpg` | An agent refuses a risky buy after `scan_token` + `policy_check` |
| `site/docs/img/landing-hero.jpg` | leeway.icu |

Caveats: `agent-chat.jpg` has an old "9 tools" label in its sidebar, and `policy-decisions.jpg` shows the old `ledger.json` path. Crop them or skip them where a reviewer could read the label. Do not use `docs/twitter/creatives/mcp-pin/leeway-mcp-pin.png` (old tool and chain counts), Leeway Guard store screenshots (that is the browser extension), or anything with token content.

---

## 1. Official MCP Registry

**Owner step** (CLI, browser login as `Leeway-mcp`, no token) for the released version; automatic from the release that carries the `publish-mcp-registry` job. No form: everything comes from `server/server.json` (name `io.github.Leeway-mcp/leeway-mcp`, title as above, description L100, version 1.0.4, icons, `repository.subfolder: server`, 24 documented environment variables). Steps: [docs/REGISTRY.md § 1](../REGISTRY.md#1-official-mcp-registry-registrymodelcontextprotocolio-manual-publish) and [§ 1a](../REGISTRY.md#1a-automatic-publish-from-the-release-workflow-publish-mcp-registry).

## 2. Glama (glama.ai/mcp/servers → **Add MCP Server**)

**Owner step.** Glama imports hosted Streamable HTTP connectors from the official registry, but servers that run from source are added from GitHub (https://glama.ai/mcp/faq, checked 2026-12-06), so the registry publish does not list us here. The form asks for the repository URL, a display name and a short description; Glama then runs automated checks (license detection, security scan, health test).

- **Repository URL:** `https://github.com/Leeway-mcp/Leeway-mcp`
- **Display name:** `Leeway: spending guardrails for AI agents` (short field: `Leeway Wallet (leeway-mcp)`)
- **Short description:** L160 · **About (if asked):** the medium description
- **Category:** Finance (second: Security)
- **Claim** after indexing: `glama.json` is committed at the repository root, naming `Leeway-mcp`, the GitHub **user** account that owns the repository (the FAQ requires the file only for organization-owned repositories, so it is belt and braces). Run the claim flow on the listing's `/admin` page signed in as `Leeway-mcp`; to add another maintainer, add their GitHub username to the list:

```json
{
  "$schema": "https://glama.ai/mcp/schemas/server.json",
  "maintainers": ["Leeway-mcp"]
}
```

- **Optional, for ranking:** a Glama release (Admin → Dockerfile, then Admin → Releases; not the same as a GitHub release). `server/Dockerfile` is the starting point.
- **README badge** (awesome-mcp-servers requires a Glama backlink). Use the slug Glama assigns; if it differs, replace both paths:

```markdown
<a href="https://glama.ai/mcp/servers/Leeway-mcp/Leeway-mcp"><img alt="Leeway MCP server on Glama" src="https://glama.ai/mcp/servers/Leeway-mcp/Leeway-mcp/badges/score.svg" /></a>
```

## 3. PulseMCP (pulsemcp.com/submit)

**Automatic from the official registry, once PulseMCP reopens.** Submissions are **paused**. The page says "We are not accepting new MCP server or client submissions right now", recommends publishing to the official MCP Registry, and says it will "pick it up automatically once we are back" (checked 2026-12-06). So step 1 covers PulseMCP. If the form reopens:

- **Name:** `Leeway: spending guardrails for AI agents`
- **URL:** `https://github.com/Leeway-mcp/Leeway-mcp`
- **Description:** L160
- **Official registry name:** `io.github.Leeway-mcp/leeway-mcp`

## 4. mcp.so (mcp.so/submit)

**Owner step.** The form asks for a **Type** (MCP Server, Remote Server, MCP Client, AI Product), a **Repository URL** (required) and a **Name**. Free review, or a paid instant listing, which is not needed (checked 2026-12-06).

- **Type:** `MCP Server`
- **Repository URL:** `https://github.com/Leeway-mcp/Leeway-mcp`
- **Name:** `Leeway: spending guardrails for AI agents`
- If the listing is editable afterwards: description L160, the tags, the client config and the tool list above.

## 5. Smithery (smithery.ai)

**Neither automatic nor a form:** there is **no submission path** today. Smithery is part of Arcade.dev. Its connection management, accounts, API, CLI and SDKs shut down on 2026-10-31, and smithery.ai stays online as a public, non-proxied directory with a curated set of verified servers (https://smithery.ai/future, checked 2026-12-06). The page does not describe how servers get into that set. The `smithery mcp publish` steps in older docs no longer work. The only address on the page (ani [at] smithery [dot] ai) is offered for setup and migration questions, not listings; an optional email:

```
Subject: Listing request: Leeway (npm leeway-mcp, io.github.Leeway-mcp/leeway-mcp)

Hi,

Leeway: spending guardrails for AI agents (npm: leeway-mcp 1.0.4, MIT, https://github.com/Leeway-mcp/Leeway-mcp). Local stdio server, run with npx -y leeway-mcp, no API keys. Risk scans, pre-sign simulation, guarded swaps and x402 payments under limits enforced in code, with human approval in Telegram, Slack, Discord or email. Official MCP Registry name: io.github.Leeway-mcp/leeway-mcp.

Could it be considered for the Smithery directory?

Thanks,
Leeway maintainers · support@leeway.icu
```

## 6. awesome-mcp-servers (punkpeye/awesome-mcp-servers, pull request)

**Owner step** (pull request). Checked against `README.md` and `CONTRIBUTING.md` on `main` at commit `807032c` (2026-12-03), re-fetched 2026-12-06 (still the head of `main`).

- **Rules:** public GitHub repository, something you install and run yourself (remote-only servers go to awesome-remote-mcp-servers); alphabetical order within the category; follow the README's format; **"PRs must include a backlink to your https://glama.ai/mcp/servers MCP server listing"** (a README badge counts), checked before merge. So do this after Glama (step 2) and after the badge is in our README.
- **Category:** `### 💰 <a name="finance--fintech"></a>Finance & Fintech`
- **Position:** case-insensitive alphabetical. Insert directly after `- [laukikk/alpaca-mcp](...)` and before `- [lightningfaucet/lightning-wallet-mcp](...)` (README lines 2797 and 2798 at that commit).
- **Legend:** 📇 TypeScript/JavaScript · ☁️ talks to remote APIs (RPC, GoPlus, prices, KyberSwap) · 🏠 local service (wallet and ledger on your machine) · 🍎 🪟 🐧. Not 🎖️ (that marks an official implementation of a third-party service).

**The line:**

```markdown
- [Leeway-mcp/Leeway-mcp](https://github.com/Leeway-mcp/Leeway-mcp) [![Leeway-mcp/Leeway-mcp MCP server](https://glama.ai/mcp/servers/Leeway-mcp/Leeway-mcp/badges/score.svg)](https://glama.ai/mcp/servers/Leeway-mcp/Leeway-mcp) 📇 ☁️ 🏠 🍎 🪟 🐧 - Spending guardrails for AI agents: token and address risk scans, pre-sign transaction simulation, guarded swaps, x402 payments and tokenized-stock parity checks. Limits are enforced in code, calls to unknown contracts and larger spends go to a human (Telegram, Slack, Discord, email), and no tool returns key material. Signs only on testnet until you opt in. `npx -y leeway-mcp`
```

**PR title:** `Add Leeway-mcp/Leeway-mcp to Finance & Fintech`

**PR description:**

```
Adds [Leeway](https://github.com/Leeway-mcp/Leeway-mcp) (npm: leeway-mcp) to Finance & Fintech, in alphabetical order.

Leeway is an open-source (MIT, JavaScript) MCP server that puts spending guardrails between agents and a wallet: token and address risk scans, pre-sign transaction simulation, guarded swaps, x402 payments and tokenized-stock parity checks. Every spend is simulated, checked against limits enforced in the server's code (per-tx, daily, hard cap, per-counterparty, velocity) and sent to the owner when it needs approval; calls to contracts that are not allowlisted always need a human. Signing is testnet-only until the owner opts in.

- npm: `npx -y leeway-mcp` (1.0.4)
- Official MCP Registry: `io.github.Leeway-mcp/leeway-mcp`
- Glama listing backlink: badge in the project README: <link to the README line with the badge>
```

## 7. Claude Code plugin

Our own marketplace is the repository itself. There is nothing to submit: once `claude-plugin/` and `.claude-plugin/marketplace.json` are on `main`, users install with:

```
/plugin marketplace add Leeway-mcp/Leeway-mcp
/plugin install leeway@leeway-mcp
```

Listing text (for the README, the site or a post):

```
Leeway for Claude Code: one plugin adds the leeway-mcp server, read-only (no tool can sign), and a check-before-you-pay skill. Before Claude pays, swaps, approves or sends, it checks the recipient, the token and the exact transaction with Leeway's simulation and policy tools, never asks for a private key, and treats "needs approval" as final until you decide. Plus /leeway-status and /leeway-policy.
```

**Anthropic's directory (claude.ai/directory): do not submit for now.** The directory policy says "We do not generally allow cryptocurrency software in our directory" (section 4A, page dated October 27, 2026), and the portal blocks `npx ...@latest` ("Unpinned npx launcher"). Details: [docs/design/claude-plugin.md](../design/claude-plugin.md#anthropics-directory).
