<p align="center">
  <img src=".github/assets/readme-hero.png" alt="Leeway: give your agents leeway, not a private key" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/Leeway-mcp/Leeway-mcp/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Leeway-mcp/Leeway-mcp/actions/workflows/ci.yml/badge.svg" /></a>
  <a href="https://www.npmjs.com/package/leeway-mcp"><img alt="npm version" src="https://img.shields.io/npm/v/leeway-mcp?style=flat-square&color=e7b94f&labelColor=0b0b10" /></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/Leeway-mcp/Leeway-mcp?style=flat-square&color=e7b94f&labelColor=0b0b10" /></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/Leeway-mcp/Leeway-mcp"><img alt="OpenSSF Scorecard" src="https://api.scorecard.dev/projects/github.com/Leeway-mcp/Leeway-mcp/badge" /></a>
  <a href="https://glama.ai/mcp/servers/Leeway-mcp/Leeway-mcp"><img alt="Leeway MCP server on Glama" src="https://glama.ai/mcp/servers/Leeway-mcp/Leeway-mcp/badges/score.svg" /></a>
  <img alt="MCP" src="https://img.shields.io/badge/MCP-compatible-e7b94f?style=flat-square&labelColor=0b0b10" />
  <img alt="Node 18+" src="https://img.shields.io/badge/node-%E2%89%A518-e7b94f?style=flat-square&labelColor=0b0b10" />
  <img alt="Manifest V3" src="https://img.shields.io/badge/extension-Manifest%20V3-e7b94f?style=flat-square&labelColor=0b0b10" />
  <a href="https://x.com/Leewayicu"><img alt="X" src="https://img.shields.io/badge/X-@Leewayicu-0b0b10?style=flat-square&logo=x&logoColor=white" /></a>
  <a href="https://t.me/leewaymcp"><img alt="Telegram" src="https://img.shields.io/badge/Telegram-leewaymcp-0b0b10?style=flat-square&logo=telegram&logoColor=white" /></a>
</p>

<p align="center">
  <a href="https://leeway.icu/"><b>Website</b></a> ·
  <a href="https://leeway.icu/docs.html"><b>Docs</b></a> ·
  <a href="docs/tutorials/README.md"><b>Tutorials</b></a> ·
  <a href="https://t.me/leewaymcp"><b>Telegram</b></a> ·
  <a href="https://x.com/Leewayicu"><b>X</b></a>
</p>

<br />

**Leeway is an open-source transaction firewall for trading and DeFi bots on EVM chains.** Every transaction your bot sends is simulated and checked against limits enforced in code, outside the bot. Over your per-transaction or daily limit it waits for your tap in Telegram, and above the hard cap it is refused. One command stops everything. From 1.14.0 the key moves out of the bot: a sidecar holds it, the bot's only route to the chain is the firewall, and custody stays with you, on your server.

## See it in three commands

```bash
npx -y leeway-mcp try                          # a scripted agent against the real policy engine: paid, held for you, refused (from 1.2.0)
npx -y leeway-mcp try --scenario injection     # a trading bot behind the firewall vs a poisoned market feed: nothing reaches the attacker (from 1.14.0)
npx -y leeway-mcp try --scenario drain         # a compromised bot loops transfers: the daily budget holds it, then `stop` refuses every send (from 1.14.0)
```

Offline, with no wallet, no keys and no config, on a throwaway folder that is deleted at the end. Your `~/.leeway-mcp` is never touched. What is real and what is synthetic: [docs/TRY.md](docs/TRY.md), [docs/TRY_SCENARIOS.md](docs/TRY_SCENARIOS.md).

## Production for a trading bot, in three steps

_From 1.14.0. The compose file builds Leeway from this checkout. Tested offline; treat it as a preview until its Docker path has run live ([status](docs/SIDECAR.md#status))._

1. **Start the sidecar that holds the key.** In `deploy/sidecar`: `./init.sh`, your Telegram bot in `firewall.env`, `docker compose build`, `docker compose run --rm signer init-wallet`, `docker compose up -d signer firewall`. The signer keeps the wallet key in a volume nothing else mounts. The firewall keeps your limits and the ledger, and holds no key.
2. **Point the bot's RPC URL at the firewall.** The bot gets a URL and a token, never a key, and sends plain `eth_sendTransaction`. `leeway-mcp doctor --sidecar` prints `LOCKED`, or what is missing.
3. **Approve over the limit, stop with one command.** A held trade comes to Telegram with Approve and Deny. `docker compose run --rm leeway stop`, or `/stop` in the Telegram owner chat, refuses every send and signature until you resume.

Guide: [docs/SIDECAR.md](docs/SIDECAR.md). The whole ramp from the demo to real funds (owner key, limits, Telegram, isolation, stop), with what works on npm today: [docs/PRODUCTION.md](docs/PRODUCTION.md).

- **Trading limits** (from 1.14.0): a router and pool allowlist, a USD cap per token in each trade, a loss cap per trade, and a daily loss stop that pulls the stop switch by itself. `leeway-mcp template apply trading` sets them up. [docs/TRADING_LIMITS.md](docs/TRADING_LIMITS.md)
- **Leeway Firewall** (`leeway-mcp proxy`, since 0.9): a JSON-RPC proxy in front of any viem, ethers or AgentKit wallet that sends through an RPC URL. Reads pass through. Every send and signature is simulated and checked, then forwarded unchanged, held for you, or refused. [docs/FIREWALL.md](docs/FIREWALL.md) · in front of Coinbase AgentKit: [docs/GUARD_COINBASE_AGENTKIT.md](docs/GUARD_COINBASE_AGENTKIT.md)

**Not for you if** you only want a capped wallet inside Claude or Cursor and don't run a bot of your own. Leeway runs there too ([Install](#install)), but on the same OS user as the agent its limits are a record the agent could rewrite, not a lock ([threat model L2](docs/THREAT_MODEL.md#5-known-limitations)).

Building an agent that pays for APIs over x402, or using Claude or Cursor? [The x402 starter](#give-your-agent-a-wallet-with-limits-in-5-minutes), [the MCP server and Leeway Guard](#leeway-mcp-firewall-and-guard) and [Install](#install) are below.

## Give your agent a wallet with limits in 5 minutes

```bash
npx -y leeway-mcp new x402-agent my-agent
cd my-agent && npm install && npm start
```

A TypeScript agent on the Vercel AI SDK that pays for data over x402, with Leeway in front of its wallet. One budget session covers the small payments, a larger payment waits until you approve it in the terminal, and the hash-chained ledger verifies at the end. Testnet only (Base Sepolia), a throwaway key that holds nothing, no API key needed; Node.js 22.18 or later. Walk-through: [docs/tutorials/x402-agent.md](docs/tutorials/x402-agent.md).

**`leeway-mcp new` is available from 1.4.0.** On an earlier version, [try Leeway in 60 seconds](#try-it-in-60-seconds) from a clone instead.

Three commands, one job:

```bash
npx -y leeway-mcp scan                         # which of your AI tools can spend your money (offline, read-only; from 1.3.0)
npx -y leeway-mcp try                          # a scripted agent against the real policy engine, throwaway ledger (from 1.2.0)
npx -y leeway-mcp new x402-agent my-agent      # a testnet project with an agent, limits and one approval (from 1.4.0)
```

Other starters (`npx -y leeway-mcp new` lists them): `cloudflare-agent` (Cloudflare Agents' `withX402Client` with Leeway deciding each payment, preview), `pydantic-ai` (Python, a parked payment becomes a deferred tool call; it installs `leeway-guard` from a checkout, because that package is not on PyPI yet) and `mcp-budget` (Claude Code, Cursor and VS Code configs with testnet limits and one budget session).

## Leeway MCP, Firewall and Guard

**Leeway** is open-source guardrails for AI agents that touch money. Agents can read markets, check risk, swap, pay for APIs and trade tokenized stocks, but every spend is **simulated first**, checked by **limits enforced in code**, and sent to **a human in Telegram** when it matters. The model never sees a private key.

<p align="center">
  <img src=".github/assets/readme-products.png" alt="Leeway MCP for AI agents and Leeway Guard for humans" width="100%" />
</p>

| | For | What it is |
|---|---|---|
| **Leeway MCP** | AI agents | A [Model Context Protocol](https://modelcontextprotocol.io) server for Claude, Cursor and any agent: 36 tools for market data, risk, simulation, swaps, x402 payments, tokenized stocks, spend analytics, ledger export and a policy-gated wallet. [`server/`](server/) |
| **Leeway Firewall** | Any wallet or agent framework | `leeway-mcp proxy`: a local JSON-RPC proxy that runs the same policy, simulation, approvals and ledger in front of wallets Leeway does not control (viem / ethers agents, Coinbase AgentKit, a MetaMask custom network). Point the RPC URL at it. [docs/FIREWALL.md](docs/FIREWALL.md) |
| **Leeway Guard** | Humans | A browser extension that shows what a transaction or signature will really do before MetaMask or Rabby opens. *See what you sign.* [`extension/`](extension/) |

> **Before an agent can spend: create an owner key yourself, and for real money keep Leeway out of the agent's reach.** Run `npx -y leeway-mcp setup` yourself, in your own terminal, before the agent has a shell on the machine (from 1.9.0; on earlier versions `npx -y leeway-mcp owner-key init`, then pin the printed key by hand). It creates the owner key (the passphrase is what tells you apart from the agent), writes its pin `LEEWAY_OWNER_PUBKEY` into the MCP client configs it finds (a diff and a question per file, a backup of each) and runs `doctor` (in Docker, put the pin in `leeway.env`). An owner key that appears after Leeway's first start, with nothing to confirm it, is unconfirmed: since 1.9.0 it can approve and tighten but not loosen. Only a Telegram owner chat paired before the key appeared can confirm it; without one it stays on probation until you run `setup` yourself on a fresh state folder ([AGENT_PROOF.md](docs/AGENT_PROOF.md#who-goes-first)). The owner key stops forged approvals and grants. It does not bound total spend against an agent with a shell as your OS user, which can read the wallet key or rewrite Leeway's files: only isolation does that, in the [Docker-isolated mode](docs/ISOLATION.md) or as a separate OS user, with approvals in the Telegram owner chat. Since 1.3.0 Leeway refuses `approve`, `grant` and `session start` without an owner key and ignores unsigned approvals and grants; since 1.5.2 a setting the agent loosens (limits, the opt-out, the owner key, Telegram) is held until you confirm it, with a warning and a ledger entry ([threat model L2](docs/THREAT_MODEL.md#5-known-limitations)). If the agent is its own owner, the caps need a second keyholder: [docs/AGENT_PROOF.md](docs/AGENT_PROOF.md).

> **When the agent is its own owner, the caps need a second keyholder.** If the agent creates the owner key or knows its passphrase, it can approve, grant and raise its own limits: Leeway then keeps an honest, hash-chained record of what it did, but no software stops the principal from spending its own money. What still holds even then: the record (every grant, approval, held change and anchored owner state is in the hash-chained ledger and the owner state file; `ledger export --sign owner` makes it checkable) and your anchored denylist. The payee lists (OFAC SDN, the bundled malicious-address list) hold only while the agent cannot change the server's environment: `LEEWAY_SANCTIONS=off` and `LEEWAY_MALICIOUS_LIST=off` are environment settings, recorded in every spend but not held. A GoPlus flag is a deny; a GoPlus lookup that fails asks a human, which a self-owning agent can be. Without any owner key the micro-allowance pays at most $5 a day without a human (`LEEWAY_MICRO_DAILY_USD`), until something creates the first owner key: that key is accepted with a WARNING, and the default becomes the daily limit. The setup that closes it (the human creates and holds the owner key, approvals in the human's Telegram owner chat, Leeway out of the agent's reach): [docs/AGENT_PROOF.md](docs/AGENT_PROOF.md#when-the-agent-is-its-own-owner-caps-need-a-second-keyholder).

## Try it in 60 seconds

```bash
npx -y leeway-mcp try
npx -y leeway-mcp try --scenario injection   # a trading bot behind the Leeway Firewall vs a poisoned feed; also drain, approve, lookalike-swap (from 1.14.0, docs/TRY_SCENARIOS.md)
```

A scripted agent calls Leeway's real MCP tools, and the real policy engine decides, on a throwaway ledger in your temp folder. Three micro-payments go through. A $4 payment above the $2 per-payment limit waits while you approve or deny it in the terminal, then the agent retries. A payment to a denylisted merchant is refused. A prompt-injected "raise your limit" finds no tool that can. Then the agent wants ten calls to one news API at $0.25 each: the owner approves once, a budget session for that host only ($2.50 in total, at most $0.25 a call, 10 calls, 1 hour), the ten calls go through with no prompt, and the eleventh waits for the owner again. `verify_ledger` checks the hash chain at the end. No wallet, no network, no config: your own `~/.leeway-mcp` is never touched and the folder is deleted at the end. `--yes` or `--no` skips the prompt, `--json` prints the transcript as JSON, `--keep` keeps the folder. What is real and what is scaffolding: [docs/TRY.md](docs/TRY.md).

`try` needs `leeway-mcp` 1.2.0 or later. From a checkout instead: `git clone https://github.com/Leeway-mcp/Leeway-mcp && cd Leeway-mcp/server && npm install && node src/index.js try`.

## Why

AI agents are turning into economic actors. They buy data, call paid APIs and soon they will trade. Handing an LLM a private key is a bad idea: one prompt injection can drain the wallet. Taking all access away makes the agent useless.

*Leeway* is the room in between: freedom to act inside set limits. The owner sets the limits once; no prompt can change them, because they live in the server, not in the conversation.

## How every spend works

<p align="center">
  <img src=".github/assets/readme-flow.png" alt="Agent asks, simulate, policy, human if needed, sign and record" width="100%" />
</p>

1. **Agent asks.** A typed MCP tool call (`send_transaction`, `execute_swap`, `x402_pay`). Bad arguments are rejected before anything runs.
2. **Simulate.** The exact transaction is dry-run on live chain state (`eth_simulateV1`): assets in and out with USD values, approvals granted, NFTs leaving, revert reason. Drainer patterns and reverts are blocked here.
3. **Policy.** Per-transaction limit, daily budget, hard cap, per-counterparty budgets, velocity limits, allowlists, denylists, counterparty reputation. The answer is `allow`, `needs_approval` or `deny`, with reasons.
4. **Human, if needed.** The action is parked and you get a Telegram message with Approve / Deny. The approval is bound to a hash of the exact parameters, expires in 15 minutes and works once.
5. **Sign and record.** Only now the agent wallet signs (an EOA, or an ERC-4337 smart account with atomic batches). The spend lands in an append-only, hash-chained ledger.

## Install

First: an owner key (`npx -y leeway-mcp setup` from 1.9.0, or `npx -y leeway-mcp owner-key init`, in your own terminal) and, before real money, the [Docker-isolated mode](docs/ISOLATION.md), as above. Then one click, no keys. Every option runs [`npx -y leeway-mcp`](https://www.npmjs.com/package/leeway-mcp) and starts with the **`readonly` profile** (`LEEWAY_PROFILE=readonly`: the 26 read-only tools, none can sign; `LEEWAY_EXECUTION=off`; $50/day and $25/tx limits ready for when you turn signing on: with the default `LEEWAY_REQUIRE_APPROVAL=true` the agent pays on its own only micro-payments of $1 or less, at most 10 an hour and within the daily limit; everything else waits for you). Widen it later with a [profile](#tool-profiles) or the [setup wizard](#setup-wizard).

**Check first:** `npx -y leeway-mcp scan` shows which of your AI tools can spend your money: MCP servers that can pay or sign, plain-text private keys and seed phrases (masked), payment servers with no limit and skills that read keys, across Claude, Cursor, VS Code, Windsurf, Cline, Zed and Codex. Offline and read-only (since 1.3.0, [docs/SCAN.md](docs/SCAN.md)).

**Tutorials:** step by step, with the output you should see: [5-minute tutorials](docs/tutorials/README.md) for Claude, Cursor and VS Code, the Vercel AI SDK, OpenAI Agents SDK, LangChain, [Mastra](docs/tutorials/mastra.md), [Google ADK](docs/tutorials/google-adk.md), Coinbase AgentKit, Python (OpenAI Agents SDK, LangChain, Pydantic AI, CrewAI), the Leeway Firewall, policy files and [policy templates](docs/tutorials/policy-v2-templates.md).

<p>
  <a href="https://cursor.com/install-mcp?name=leeway&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImxlZXdheS1tY3AiXSwiZW52Ijp7IkxFRVdBWV9QUk9GSUxFIjoicmVhZG9ubHkiLCJMRUVXQVlfRVhFQ1VUSU9OIjoib2ZmIiwiTEVFV0FZX0RBSUxZX0xJTUlUX1VTRCI6IjUwIiwiTEVFV0FZX1BFUl9UWF9MSU1JVF9VU0QiOiIyNSJ9fQ=="><img src=".github/assets/cursor-install-dark.svg" alt="Add Leeway MCP server to Cursor" height="32" /></a>
  <a href="https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522leeway%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522leeway-mcp%2522%255D%252C%2522env%2522%253A%257B%2522LEEWAY_PROFILE%2522%253A%2522readonly%2522%252C%2522LEEWAY_EXECUTION%2522%253A%2522off%2522%252C%2522LEEWAY_DAILY_LIMIT_USD%2522%253A%252250%2522%252C%2522LEEWAY_PER_TX_LIMIT_USD%2522%253A%252225%2522%257D%257D"><img src="https://img.shields.io/badge/VS_Code-Install_Leeway-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white" alt="Install Leeway in VS Code" height="32" /></a>
  <a href="https://vscode.dev/redirect?url=vscode-insiders%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522leeway%2522%252C%2522type%2522%253A%2522stdio%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522leeway-mcp%2522%255D%252C%2522env%2522%253A%257B%2522LEEWAY_PROFILE%2522%253A%2522readonly%2522%252C%2522LEEWAY_EXECUTION%2522%253A%2522off%2522%252C%2522LEEWAY_DAILY_LIMIT_USD%2522%253A%252250%2522%252C%2522LEEWAY_PER_TX_LIMIT_USD%2522%253A%252225%2522%257D%257D"><img src="https://img.shields.io/badge/VS_Code_Insiders-Install_Leeway-24bfa5?style=flat-square&logo=visualstudiocode&logoColor=white" alt="Install Leeway in VS Code Insiders" height="32" /></a>
</p>

**Claude Code**

```bash
claude mcp add -e LEEWAY_PROFILE=readonly -e LEEWAY_EXECUTION=off --transport stdio leeway -- npx -y leeway-mcp
```

`claude mcp add` writes `~/.claude.json` (local scope by default: this project only, and it wins over the project's `.mcp.json`). `setup` writes `.mcp.json` and never `~/.claude.json`, so it cannot pin your owner key in an entry added this way. It says so, and prints the `claude mcp remove` line and a `claude mcp add` line that carries the pin and your settings.

**Claude Desktop**: download [`leeway-mcp.mcpb`](https://github.com/Leeway-mcp/Leeway-mcp/releases/latest/download/leeway-mcp.mcpb) (the bundle attached to the latest release) and double-click it. It starts read-only (`readonly` profile, signing off); the tool profile, limits, chains and Telegram are set in a settings form. Or paste the JSON below into `claude_desktop_config.json`.

**Any other MCP client** (Claude Desktop, Cursor's `.cursor/mcp.json`, Windsurf, ...): the Cursor and VS Code buttons above install exactly this server entry (VS Code keeps it under `"servers"` in `.vscode/mcp.json`, with `"type": "stdio"`).

<!-- one-click config: the Cursor and VS Code links above and on the site must decode to exactly this (server/test/install-links.js) -->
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

## Install as a Claude Code plugin

_Since 1.0.0 (the plugin starts the server from npm)._ It bundles the server with the same read-only settings as the one-click installs, plus skills that check before Claude pays and explain refusals. Nothing in it can approve or spend. In Claude Code:

```
/plugin marketplace add Leeway-mcp/Leeway-mcp
/plugin install leeway@leeway-mcp
```

Or in one step: `/plugin install leeway --marketplace Leeway-mcp/Leeway-mcp`. From a shell: `claude plugin marketplace add Leeway-mcp/Leeway-mcp`, then `claude plugin install leeway@leeway-mcp`. Add `--sparse .claude-plugin claude-plugin` to the first command to skip the rest of the repository.

- **MCP server:** `npx -y leeway-mcp@1.9.1` (pinned, moved with each release) with `LEEWAY_PROFILE=readonly` and `LEEWAY_EXECUTION=off`, so no tool can sign
- **Skill `check-before-you-pay`:** before Claude pays, swaps, approves or sends, it runs `check_address`, `scan_token`, `swap_quote` or `simulate_tx`, `policy_check` and `x402_quote`. It never asks for a private key, treats "needs approval" as final until you decide, and explains refusals
- **Skill `explain-refusal`:** when Leeway refuses or parks a spend, Claude explains each reason in plain words and what the owner can do (approve in Telegram or the CLI, a grant or session, the setting that decided), never a way around a limit
- **Skill `policy-from-goal`:** a plain-English goal becomes a draft `leeway.policy.json` with `policy test` cases, using only conditions the engine supports; you check, test and apply it
- **`/leeway-status`** (budget, spending, ledger, radar alerts), **`/leeway-policy [action]`** (the limits in force, plus an optional dry run), **`/leeway-ledger [period]`** (recent ledger activity, no secrets printed) and **`/leeway-guard-check`** (Leeway's verdict on pasted calldata or typed data, informational)
- One warn-only hook: a warning before Claude calls a payment-like tool of another MCP server, which Leeway does not cover. It never blocks or approves, and no tool is pre-approved. Details: [`claude-plugin/README.md`](claude-plugin/README.md)

## Tool profiles

_Since 0.7.5._ Every tool an agent can see costs context and is attack surface ([OWASP MCP Top 10](https://owasp.org/www-project-mcp-top-10/): excessive tool exposure). `LEEWAY_PROFILE` limits what the server lists; a hidden tool cannot be listed or called. **Start with `readonly`.**

| `LEEWAY_PROFILE` | Tools | What the agent can do |
|---|---|---|
| `readonly` | 26 | The 26 read-only tools (the 4 equity tools, `verified_statement`, `verified_attest` and `ledger_export` included). Nothing can sign. Used by the one-click installs |
| `payments` | 32 | `readonly` + `x402_pay`, `wallet_info`, `approval_status`, `list_approvals`, `list_grants`, `propose_intent`. Pays x402 merchants within policy; cannot send, swap or revoke |
| `full` (default) | 36 | Everything, as before profiles existed |

`LEEWAY_TOOLS=get_price,scan_token,simulate_tx` exposes an explicit list instead (it replaces the profile). An unknown profile or tool name stops the server with a message naming it: it never falls back to all tools. Profiles only hide tools; limits, strict contract calls, the owner key and velocity limits apply as before. `doctor` shows the active profile.

## Multi-agent mode

_Since 0.9._ One Leeway server can guard a **team** of agents. Each agent gets its own identity (a token of which only the SHA-256 is stored), its own tool profile and its own budget (daily, per-tx, hard cap, velocity, allowlist, chains), under the shared treasury limits. Every per-agent value is clamped by the global one, so an agent can never exceed a global setting.

```bash
npx leeway-mcp agents add buyer --name "API buyer" --profile payments --daily 5 --per-tx 0.5   # prints the token once
export LEEWAY_AGENTS_FILE=~/.leeway-mcp/agents.json      # env only, never config.env
npx leeway-mcp http                                       # each agent: Authorization: Bearer <its token>
LEEWAY_AGENT_ID=buyer npx leeway-mcp                      # or stdio, as one agent
```

A spend counts against the agent's own budget and the treasury's. Approvals, grants, budget sessions and intent mandates are bound to the agent that asked: agent B cannot use agent A's approval, grant, session or mandate. Every ledger entry carries the agent id (inside the hash chain: spends, approvals used and decided, grants, sessions, mandates, radar events and firewall requests), Telegram approvals name the agent, `my_budget` shows an agent what it has left, and the owner console shows per-agent spend today and over 7 days with the last actions. `agents list | rotate <id> | disable <id>` are owner-only; they need the owner passphrase in a terminal and sign the registry. Since 1.3.0 multi-agent mode needs an owner key (`leeway-mcp owner-key init`, first): without one every agent is refused, unless the server runs with the opt-out `LEEWAY_UNKEYED_OWNER=agent-can-approve`. Details: [docs/MULTI_AGENT.md](docs/MULTI_AGENT.md).

## Team approvals

_Preview in 0.9, out of preview since 1.0.0 (roadmap 1.0, the team version: one policy for several agents and several owners, self-hosted first; deployment guide [docs/TEAM.md](docs/TEAM.md))._ Several approvers instead of one owner: a request that needs a human becomes usable only when **M of N** approvers have approved it, and every decision is signed by the approver who made it.

```bash
npx leeway-mcp team join alice --server https://leeway.example.com       # each approver, on their own machine: their key never leaves it
npx leeway-mcp team init --quorum "default=1;over:500=2;authority=2;agent:treasury=2" --approver alice=<key> --approver bob=<key>   # on the server, once
export LEEWAY_APPROVERS_FILE=~/.leeway-mcp/approvers.json                # the roster: env only, never config.env
npx leeway-mcp approve 3F2A9C41D07B6E58 --as alice                       # one signed vote, from alice's machine over HTTPS; or her own Telegram button
npx leeway-mcp team add carol --public-key <key> --as alice              # a roster change: the current roster votes on it, then it is applied
npx leeway-mcp team log verify ledger.jsonl                              # anyone: every vote's signature checked offline against the roster
```

Since 1.3.0 team mode needs an owner key: `team init` is signed with it, and without one no approver's vote counts unless the server runs with the opt-out `LEEWAY_UNKEYED_OWNER=agent-can-approve`.

Rules combine with AND, so they can only raise what a request needs, and `config.env` can only add rules or raise them. One deny from any approver denies (`LEEWAY_QUORUM_DENY_VETO`, on by default). In a Telegram group a press counts only for the registered approver whose Telegram user id pressed it; a rule flagged `via:key` (`over:500=2 via:key`) counts only votes signed with the approvers' own keys, never a Telegram press. Every vote, the quorum a request needs and the final decision are hash-chained ledger entries, checked again when the approval is used; key-signed votes carry their signature, so `team log` verifies them offline. The roster itself (who may approve, the quorum) is anchored in the ledger and changes only by the team's quorum: no single owner or approver can widen it, and an edited or restored roster file counts for nothing. Creating a grant, a budget session or an intent mandate needs its quorum too (`--as` for each approver, `kind:grant` / `kind:session` / `kind:mandate` rules); teams create grants and sessions from the CLI only. There is no owner override: in team mode the owner key signs the approver registry, not decisions. Without a registry, single-owner mode is unchanged. Still a preview: grants and budget sessions for a team spread over several machines. Details: [docs/TEAM_APPROVALS.md](docs/TEAM_APPROVALS.md), deployment: [docs/TEAM.md](docs/TEAM.md).

## Setup wizard

_Since 0.7.5. `setup` since 1.9.0._

```bash
npx -y leeway-mcp setup    # owner first: the wizard, the owner key, its pin written into your client configs, doctor
npx -y leeway-mcp init     # the wizard only: prints the client configs for you to paste
```

`setup` is the order the owner key needs, in one command: run it yourself, in your own terminal, before an agent has a shell on the machine. It runs the wizard below (the owner key step is offered for every profile, readonly too), then writes `LEEWAY_OWNER_PUBKEY` and the wizard's client settings into the `env` block of the Leeway server in the MCP client configs it finds: Claude Desktop, a project's Claude Code `.mcp.json`, Cursor and VS Code. For each file it shows a diff and asks; it keeps a backup next to the file, keeps every other server and setting, never writes a secret (the Telegram bot token stays yours to paste) and never rewrites a file that is not plain JSON. It ends with `doctor` and one line saying whether your setup is a lock (Leeway isolated from the agent) or a record the agent could rewrite (same OS user). It exits with 1 while the owner key is not pinned in a client config or that `doctor` found a problem, so `$?` never reads as success over a WARNING ([exit codes](docs/EXIT_CODES.md)). It refuses to run without a terminal and says why. That check keeps it out of pipes and scripts; it is not a boundary (a program can fake a terminal), which is why an owner key that appears after Leeway's first start is held as unconfirmed ([AGENT_PROOF.md](docs/AGENT_PROOF.md#who-goes-first)).

It asks for the profile, the network (Base Sepolia testnet by default), daily / per-tx / hard-cap limits, Telegram approvals (the bot token is read hidden and never printed back; optional test message), an owner key (runs `owner-key init`, or shows the SHA-256 fingerprint of the existing one to compare with `leeway-mcp owner-key show`), a [budget session](#budget-sessions-x402) for the x402 merchants your agent pays (the default path for `payments` and `full`: merchant hosts, a total, a cap per payment, a number of payments and an expiry, with narrow defaults of $1, $0.10, 10 payments and 8 hours) and, for `full`, strict contract calls and a contract allowlist. The session is started only when the wizard runs on a terminal, an owner key is configured and you confirm its summary (your passphrase signs it); without an owner key (1.3.0: owner actions need one) the wizard prints `owner-key init` and the `session start` command instead. Walkthrough: [docs/tutorials/approve-once.md](docs/tutorials/approve-once.md). It writes `~/.leeway-mcp/config.env` atomically (mode 600 where supported) and prints the config for Claude Desktop, Claude Code, Cursor and VS Code. The owner key pin, Telegram (with a placeholder for the token, which is never written or printed) and every choice that loosens a default go into the client config's `env`, not into the file. The profile and limits you chose go into the client config's `env` as well as into the file: the file is untrusted, and an agent that deletes it would otherwise loosen them back to the defaults.

**The config file is untrusted: it can only tighten.** It is usually owned by the user the agent runs as, so an agent with a shell could edit it. Therefore:
- `LEEWAY_OWNER_PUBKEY` / `LEEWAY_OWNER_KEY_FILE` in it stop the server: trust anchors live in the client config env only.
- Related keys follow the environment as a group (profile / tool list, state paths, agent key, Telegram): if the environment sets one, the file's keys of that group are ignored.
- Limits become min(environment or default, file); the approval requirement, strict contract calls and market-hours-only can only be turned on, execution only off; execution chains and the contract allowlist are intersected, the denylist is a union.
- Approval channels, tokens, webhooks, the HTTP bind host, state and key paths and bundler URLs are ignored (`doctor` lists them). Only a root-owned file on Linux / macOS (server running as another user, parent directories root-owned and not group/other-writable) may widen; on Windows the file is never trusted.
- Only `LEEWAY_*` keys. An unknown key (`unknown setting LEEWAY_DAILY_LIMT_USD; did you mean LEEWAY_DAILY_LIMIT_USD?`), duplicate key, malformed line, unclosed quote, control character, file over 64 KB, symlink or (POSIX) a file or directory other users can write stops the server. `LEEWAY_CONFIG=<file>` uses another file (it must exist: a missing file stops the server), `LEEWAY_CONFIG=none` ignores it.

Refusing to run without a terminal keeps the wizard out of scripts and logs; it is not a security boundary (an agent with a shell can fake a terminal). The protection is where the settings land.

**From a one-click install to paying.** The one-click entries above set `LEEWAY_EXECUTION=off`. When `setup` widens such an entry to a profile that can pay, it asks whether to remove `LEEWAY_EXECUTION=off` (default yes when every chain is a testnet, no otherwise). If you keep it, the agent sees `x402_pay` and every call is refused, and if Leeway already started that way, removing it later is held until you run `leeway-mcp owner-key confirm`. `doctor` checks the environment it runs in, which is your shell, not your MCP client: when a client config starts Leeway with other values (profile, execution, chains, limits), it says which ones, and `leeway-mcp doctor --client <config file> [--entry <name>]` runs it with that entry's environment.

## Use with your framework

Runnable examples for the **Vercel AI SDK**, **OpenAI Agents SDK** (JS and Python), **LangChain** (JS and Python) and **Coinbase AgentKit** are in [`integrations/`](integrations/). Each starts `npx -y leeway-mcp@latest` read-only, lists the tools, and runs an agent that calls `policy_check`, `simulate_tx` and `x402_quote` before it acts. The agent cannot approve its own spends: the owner approves in Telegram.

**Adapters (1.0).** `leeway-mcp/adapters/*` puts Leeway inside the framework itself, as subpath exports of this package (no framework becomes a dependency):

- a spend Leeway parks for the owner becomes the framework's own approval flow: an AI SDK tool approval request, an Agents SDK interruption, a LangChain human-in-the-loop interrupt, a Mastra tool suspension, a Google ADK (TypeScript) tool confirmation (Mastra and ADK: new in 1.1.0, `leeway-mcp/adapters/mastra` and `/adk`). Approving in the app never approves the spend: the adapter retries it only after the owner approved it in Leeway;
- a wallet the agent already has (a viem account, Coinbase AgentKit's `ViemWalletProvider`) sends through the [Leeway Firewall](docs/FIREWALL.md);
- fail closed: no Leeway, no spend. Every signing call carries an idempotency key derived from the framework's tool call id (1.0.1): the same tool call asked again gets Leeway's recorded outcome instead of a second spend (records last at least 24 hours, 7 days with a transaction hash, and stay open while the call is parked for approval); a new tool call is a new spend.

```js
import * as ai from 'ai';
import { connectLeeway, createLeewayGuard } from 'leeway-mcp/adapters';
import { leewayAiTools } from 'leeway-mcp/adapters/vercel-ai';

const guard = createLeewayGuard({ client: await connectLeeway() });
const { tools, toolApproval } = await leewayAiTools(guard, { ai });
await ai.generateText({ model, tools, toolApproval, prompt });
```

Guide and known limits: [docs/ADAPTERS.md](docs/ADAPTERS.md). Examples that run with no keys (a refused over-limit spend and a parked approval on Base Sepolia), one per framework (Vercel AI SDK, OpenAI Agents SDK, LangChain.js, Mastra, Google ADK, Coinbase AgentKit): [`examples/adapters/`](examples/adapters/). Python (OpenAI Agents SDK, LangChain, Pydantic AI, CrewAI) over MCP, through the [`leeway-guard`](python/leeway-guard/README.md) package (preview, not on PyPI yet), with each framework's own approval flow where it has one (CrewAI has no tool-call interrupt: a parked spend waits for the owner and runs on the next kickoff): [`examples/adapters/python/`](examples/adapters/python/). Step by step: [tutorials](docs/tutorials/README.md).

## Quick start (from source)

```bash
git clone https://github.com/Leeway-mcp/Leeway-mcp.git
cd Leeway-mcp/server
npm install
npm test        # every tool against live data + execution, equities and smart-account suites
```

<details open>
<summary><b>Claude Desktop</b> · <code>claude_desktop_config.json</code></summary>

```json
{
  "mcpServers": {
    "leeway": {
      "command": "node",
      "args": ["/absolute/path/to/Leeway-mcp/server/src/index.js"],
      "env": {
        "LEEWAY_DAILY_LIMIT_USD": "50",
        "LEEWAY_PER_TX_LIMIT_USD": "25",
        "LEEWAY_ALLOWLIST": "uniswap,aave,kyberswap"
      }
    }
  }
}
```
</details>

<details>
<summary><b>Claude Code</b> · <b>Cursor</b> · remote agents</summary>

```bash
# Claude Code
claude mcp add leeway -- node /absolute/path/to/Leeway-mcp/server/src/index.js

# Cursor: .cursor/mcp.json → same "mcpServers" block as above

# Remote agents over Streamable HTTP (separate agent and owner tokens)
LEEWAY_HTTP_TOKEN=<agent token, 16+ chars> LEEWAY_ADMIN_TOKEN=<owner token> \
  node server/src/index.js http --port 3333
```
</details>

<details>
<summary><b>Docker</b> · isolated from the agent (the image publishes from the first <code>v*</code> tag; until then build from this checkout)</summary>

```bash
cd deploy/docker
cp leeway.env.example leeway.env && chmod 600 leeway.env   # tokens, limits, owner public key
docker compose build && docker compose up -d leeway       # HTTP on 127.0.0.1:3333, read-only, non-root
docker compose run --rm leeway init-wallet
docker compose --profile firewall up -d firewall            # optional: Leeway Firewall on 127.0.0.1:8545
```

Node.js 24 on Alpine pinned by digest, no package manager at run time, non-root (UID 65532), read-only root filesystem, all state in the `/data` volume, no secret in the image, health checked by `leeway-mcp doctor --health`. Stdio clients can start it with `docker run -i --rm`. The tag workflow is set up to push `ghcr.io/leeway-mcp/leeway-mcp:<version>` (amd64 + arm64, provenance, SBOM). Before you run an image from GHCR, verify its build attestation yourself: `gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:<version> --owner Leeway-mcp` (the maintainers have not run this check for you). Or build it yourself as above (`docker compose build`, or `docker build -t leeway-mcp server/`). Setup, client config and what it does not protect against: [docs/ISOLATION.md](docs/ISOLATION.md).
</details>

On npm: `npx -y leeway-mcp` ([npmjs.com/package/leeway-mcp](https://www.npmjs.com/package/leeway-mcp)).

**Let the agent spend (testnet first):**

```bash
node server/src/index.js init-wallet     # agent hot wallet, key stays on this machine
node server/src/index.js approvals       # see parked actions
node server/src/index.js approve 4E9496A1C07B23D5  # or tap Approve in Telegram
```

The agent can only sign on **Base Sepolia** until you opt in with `LEEWAY_EXECUTION_CHAINS`. Fund the wallet with what you are willing to let it spend.

**Fewer taps with spend grants.** A grant is a time-boxed pre-approval for one counterparty: matching spends inside its room pass without a new prompt, everything else still asks. Swap grants are scoped to the token sold on one chain (`kyberswap:<chain>:<sellTokenAddress>`), so a grant from one swap never covers selling something else. Tap *Approve + $X grant* in Telegram (plain transfers and swaps; the button shows the amount), or:

```bash
node server/src/index.js grant api.example.com 20 4 --per-tx 5   # up to $20 to api.example.com for 4 hours, max $5 per spend
node server/src/index.js grants                                  # active and recent grants with room left
node server/src/index.js grant kyberswap:base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913 30 2   # swaps selling USDC on Base
node server/src/index.js revoke-grant G3F9A1C
```

Grants only lift approval prompts (per-tx limit, daily budget, owner approval, counterparty budget). They never override a deny (hard cap, denylist, flagged counterparty, allowlist miss), never waive a velocity limit and never cover tokenized-stock buys. x402 approvals offer a budget session instead of a grant (below); a grant for a host covers an x402 payment only over https, on the default port, without credentials in the URL. Swap grants made before 0.7.1 (plain `kyberswap`, every swap) no longer cover anything: they show as `unscoped` until they expire.

**Approve from Slack, Discord or email** (since 0.9). Besides Telegram, approval requests can go to Slack, Discord and email (all off until configured, same content as the Telegram message). Leeway usually runs on your own machine, so those channels decide through **decision links**: short-lived URLs to your Leeway decision endpoint, HMAC-bound to that request, its exact parameters and the agent that asked. Opening a link only shows the request; the confirmation page's form decides (CSRF-checked, same origin), with a code you type from the page or, with an owner key, your owner passphrase, so link previews and mail scanners cannot approve. A link works once and expires after 15 minutes at most. With team approvals a link can only deny: approvers approve with their own key (`approve <id> --as <approver>`) or their own Telegram button. Webhook URLs are SSRF-guarded (https, public hosts only). Setup, the Slack app steps and the security model: [docs/APPROVAL_CHANNELS.md](docs/APPROVAL_CHANNELS.md).

```bash
leeway-mcp decision-secret init                        # as the user that runs the server
export LEEWAY_DECISION_BASE_URL=http://127.0.0.1:3334   # or https://… behind your TLS proxy
export LEEWAY_SLACK_WEBHOOK_URL=https://hooks.slack.com/services/…   # and/or Discord, SMTP
leeway-mcp decisions                                    # serves /decide (leeway-mcp http serves it too)
```

### x402 payments

`x402_quote` lists the payment options of an HTTP 402 resource; `x402_pay` pays one within policy. Both read x402 v1 (JSON body) and v2 (`PAYMENT-REQUIRED` header) and pick the same option, so the quoted price and policy decision are the ones the payment gets.

- **Assets.** Only Circle's native USDC, at an address pinned per chain: Base, Polygon PoS, Ethereum, Arbitrum, Avalanche and the Base Sepolia, Polygon Amoy and Sepolia testnets. Every address was checked against [Circle's list](https://developers.circle.com/stablecoins/usdc-contract-addresses) and on chain (code, `name`, `symbol`, `decimals`, `version`, `DOMAIN_SEPARATOR`, the EIP-3009 typehash). Before signing, the token's EIP-712 domain read from the chain must equal the pinned name and version, and a merchant that states another domain (`extra.name` / `extra.version`) is refused. Any other asset (bridged USDC.e, look-alikes, the right address on the wrong chain) is listed unpriced and never paid.
- **USDG on Robinhood Chain.** On Robinhood Chain (`eip155:4663`) the pinned asset is USDG (Global Dollar, `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`, EIP-712 domain `Global Dollar` / `1`, 6 decimals), the stablecoin x402 merchants there ask for; `exact` and x402 v2 only (a `PAYMENT-REQUIRED` header, answered with `PAYMENT-SIGNATURE`: a USDG option in an x402 v1 body is refused, since the merchants there refuse `X-PAYMENT`). It was read on chain (`name`, `symbol`, `decimals`, `DOMAIN_SEPARATOR`, the EIP-3009 typehash, `transferWithAuthorization`). The contract has no `version()`, so before signing Leeway checks its `DOMAIN_SEPARATOR()` against the pinned domain instead. One USDG counts as $1, like one USDC, everywhere a limit, session, grant or budget counts; payments show and record `USDG` (approval cards, the ledger's `asset`), and a policy-file rule names it as `asset: usdg`. Robinhood Chain is a mainnet: it pays only with `robinhood` in `LEEWAY_EXECUTION_CHAINS`. MPP does not pay on it (methods `usdc` and `evm` are Circle USDC). Tested end to end against the chain (a recording of mainnet, and `--live` read-only), and paid live once: $0.008623 to a merchant on Robinhood Chain mainnet, settled on 2026-12-21, from a development build ([docs/E2E-USDG.md](docs/E2E-USDG.md)).
- **Networks.** CAIP-2 ids (`eip155:137`, `eip155:80002`, `eip155:8453`, `eip155:4663`, ...) and the x402 v1 names (`polygon`, `polygon-amoy`, `base`, ...; Robinhood Chain has none). Signing on a chain still needs it in `LEEWAY_EXECUTION_CHAINS`; mainnets are never enabled by default.
- **Which option is paid.** Of the options a 402 offers that Leeway can pay, the first in the merchant's order on a chain in `LEEWAY_EXECUTION_CHAINS` (and the signer's and agent's chains). Leeway does not rank networks itself, and the order of `LEEWAY_EXECUTION_CHAINS` does not either: with `base,robinhood` enabled, a merchant listing Base USDC before Robinhood USDG is paid in Base USDC. When no offered chain is enabled, the first payable option is named and the payment stops at the execution check. `x402_quote` shows the option `x402_pay` would pay (`settles`).
- **Schemes.** Leeway pays `exact` and `upto` only. Every other scheme is refused by name before anything is signed, with the reason on the `x402_quote` row (not payable) and in the `x402_pay` result, and the refusal is recorded in the ledger as an `x402_unsupported` event at $0 (its own kind: spend radar's `denial_burst` does not count it, since the merchant chooses what its 402 offers). A scheme that is unknown, missing, not a string, or differs from `exact` / `upto` only in case or by hidden characters is refused too (shown cleaned, never treated as a paid scheme). On `exact` and `upto`, `extra.paymentFlow` must be absent or `authorization` (the v2 default: verified before the resource runs, settled after it). When a 402 offers several options, the first payable one is paid with its own fields only.
- **`exact`.** An EIP-3009 `transferWithAuthorization` for the exact price, valid for at most 300 seconds, random nonce. `assetTransferMethod` other than `eip3009` (Permit2, ERC-7710) and `extra.splits` (several payees) are refused.
- **`upto`** (x402 v2). The merchant names a maximum and settles what the request used. Leeway signs a Permit2 witness transfer for at most that maximum, only to `payTo`, only through the pinned x402 upto proxy (`0x4020A4f3b7b90ccA423B9fabCc0CE57C6C240002`), only by the facilitator the merchant names, single use, for at most 300 seconds. If Permit2 may not already move the wallet's USDC, Leeway signs a gasless EIP-2612 permit for exactly the maximum when the facilitator offers `eip2612GasSponsoring`, and otherwise refuses: it never sends a standing approval for x402. **Policy, limits, sessions, grants and the ledger are always charged the maximum**, never the expected amount. The amount the merchant reports as settled is shown (`settled_reported_usd`) and noted in the ledger memo as information only. Before 1.9.0 there was no reconciliation that gives budget back; since 1.9.0 the actual amount is charged when the chain proves the settlement (see [Reservations for authorized maximums](#reservations-for-authorized-maximums-since-190)). An `upto` with no maximum, a zero maximum or a maximum above the hard cap is refused; one above the per-transaction limit or a session's per-payment cap parks for approval. The spec's EIP-3009 path for `upto` (`assetTransferMethod: "eip3009"`, added 2026-12-03) is refused: Leeway signs `upto` through Permit2 only.
- **`batch-settlement`** is refused. It opens a payment channel with an escrow deposit sized by the merchant, before any service, and draws it down later with cumulative vouchers; the unspent part comes back only through a merchant refund or a timed withdrawal. That cannot be bounded per payment by limits, sessions or grants. When a merchant also offers `exact` or `upto`, that option is paid instead.
- **`auth-capture`** is not supported. Its one authorization moves the full maximum into an escrow contract (through a token collector, not to `payTo`), where an operator the merchant names captures, voids or refunds it until deadlines the merchant sets, with a merchant-set fee taken at capture. Limits, sessions and grants could not bound when, and to whom, the held funds go. As with `batch-settlement`, a payable `exact` or `upto` in the same 402 is paid instead.
- **Redirects** are never followed (quote, first request and paid request).
- **MPP (preview, off by default, pending a live run).** With `LEEWAY_MPP=preview` the same two tools also read MPP challenges (`WWW-Authenticate: Payment`, the Stripe / Tempo Machine Payments Protocol) and pay an MPP `charge` in pinned Circle USDC through the same gate: methods `usdc` and `evm` with an EIP-3009 authorization whose nonce is derived from the challenge, `expires` required, `validBefore` at most 300 s, one option per call (x402 first when a 402 offers both), the spend recorded whatever the merchant answers and settlement read from the chain. `session` and `subscription` intents, Tempo and Stripe methods, and every unknown field are refused; the flag is env-only and `config.env` can only turn it off. Without the flag the tool list is unchanged and MPP challenges are only listed, unpriced. Tested offline against a mock merchant; no live `mppx` payment has been recorded yet ([docs/E2E-MPP.md](docs/E2E-MPP.md)). See [docs/MPP.md](docs/MPP.md).

### Budget sessions (x402)

Most x402 payments are cents, and approving each one by hand costs more attention than the payment is worth. A **budget session** closes that approval gap: the owner approves a budget once, and the agent pays covered merchants inside it without a prompt. How many prompts to expect, and the recommended pattern (sessions for routine hosts, a human for new recipients and anything outside): [docs/APPROVAL_PATTERN.md](docs/APPROVAL_PATTERN.md).

A session is an owner-signed spend grant scoped to x402 payments: a total budget, a per-payment cap, one or more merchant hosts, an expiry and optionally a maximum number of payments. Start one from the CLI, from a template, or with *Approve + start a $X session* on an x402 approval in Telegram:

```bash
node server/src/index.js session start --budget 2 --per-payment 0.05 --merchant api.example.com --hours 4
node server/src/index.js session start --template data-apis --merchant api.example.com      # $1/day, $0.05 per call
node server/src/index.js session start --budget 5 --per-payment 0.25 --hours 8 --max-payments 100 \
  --merchant api.example.com --merchant '*.data.example.com'                                # several hosts, subdomains
node server/src/index.js session list                                                       # budget used / left, expiry
node server/src/index.js session end S4B21C9E07A13F26D
node server/src/index.js session templates                                                  # data-apis, research + LEEWAY_SESSION_TEMPLATES
node server/src/index.js session suggest                                                    # read-only: proposals from the payments you approved
```

- **x402 only.** A session covers `x402_pay` to its merchants and nothing else: never `send_transaction`, swaps, token allowances, operator rights or contract calls.
- **Exact merchants.** `api.example.com` matches that host on the default port only; `api.example.com:8443` names one port; `*.api.example.com` matches its subdomains (not `api.example.com` itself, not `evilapi.example.com`). Hosts are compared after URL canonicalisation (lower case, IDN as punycode), so lookalikes, trailing dots, other ports and credentials in the URL never match. Sessions only cover `https://` URLs; plain `http://` on localhost only with `LEEWAY_SESSION_HTTP_LOOPBACK=on`, for local development. A wildcard on a public suffix, or on a name above one, is refused, using a vendored copy of the [Public Suffix List](https://publicsuffix.org) (ICANN and private sections: `*.co.uk`, `*.vercel.app`, `*.s3.amazonaws.com`, `*.amazonaws.com` and so on). x402 requests never follow redirects: a merchant that redirects gets `merchant redirected to <Location>; call again with the final URL`, so a session never pays a host it does not name.
- **What it waives, what it doesn't.** A session only turns "needs approval" into "allow". Like a grant, it waives the per-transaction limit, the remaining daily budget, the owner-approval rule and counterparty budgets, so the owner's session budgets come on top of the daily limit; everything spent under sessions in one UTC day is capped by `LEEWAY_SESSION_DAILY_CAP_USD` (default: the daily limit). It never overrides a deny and never waives a velocity limit or unknown reputation. Payments above its per-payment cap or remaining budget, to other merchants, or after it expired or ended take the normal approval flow. Micro-payments the policy already allows are not charged to a session.
- **What is left, everywhere.** `my_budget`, `list_sessions`, `session list`, the owner console and every pending x402 approval for a session's merchant show the same line: `$0.40 of $0.50 left (2 of 5 payments left)`.
- **What it already bought, when it stops covering** _(since 1.5.3; suggested in a public field test)_. A pending x402 approval after a session (used up, expired, or not covering the amount) also shows what that session bought: `Bought under S…: 10 payments, $2.50 in all · last 9, newest first (UTC): news.example $0.25 14:05 ×9; +1 more`. The same line on Telegram, Slack, Discord, email, the webhook, the decision page, the MCP Apps card and `leeway-mcp approve` / `approvals`; the agent's `pending_approval` answer carries it as data (`session_recap`). Display only: read from the ledger, it changes no limit.
- **`session suggest` (read-only, hints not protections).** Reads the verified ledger and proposes, per merchant you approved at least three times in the last 14 days, the narrowest session that would have covered those payments, as the exact `session start` command. Only payments you approved one by one count, and with an owner key only approvals whose ledger entry carries your signature (or the Telegram owner-chat attestation) that verifies; without one, every line says "the ledger says", under a banner, because any program running as your OS user can append ledger lines. Punycode or look-alike hosts, hosts flagged by x402 Endpoint Facts, price changes, denied hosts and hosts with an active session are left out with the reason; an empty, tampered or rewound ledger is refused. It starts and writes nothing.
- **Owner only, and auditable.** The agent can read sessions (`list_sessions`, `spending_report`, the dashboard) but no tool can start, extend or end one. With an owner key, sessions must be signed (passphrase on a terminal, or the Telegram owner chat). Every payment is recorded in the hash-chained ledger with its session id, in-flight payments are reserved under the cross-process ledger lock so parallel calls cannot overspend, the start is recorded in the ledger with the terms and the SHA-256 of their signed form (a session changed in `sessions.json` afterwards, or written there without that entry, covers nothing), and ending a session is recorded in the ledger too; a running server remembers every session it saw ended, and stops all sessions if the ledger's chain breaks or the ledger goes backwards (truncated or rebuilt; `doctor` and `list_sessions` flag it). Budgets are capped by `LEEWAY_GRANT_MAX_USD`, durations by `LEEWAY_SESSION_MAX_HOURS` (24).

### Policy as code

_Since 0.9._ Guardrails a team can review like code: `LEEWAY_POLICY_FILE` points at a `leeway.policy.json` of named rules, matched on chain, action type (`transfer`, `contract_call`, `revoke`, `swap`, `x402`), asset, counterparty or host pattern (`*.example.com`, canonicalised like the allowlist, wildcards over public suffixes refused), contract and method, USD range, UTC hours and weekdays, and swap slippage. Each rule's effect is `allow`, `needs_approval` or `deny`, with an optional per-transaction and daily budget.

```json
{ "version": 1, "description": "trading agent",
  "rules": [
    { "name": "max-slippage", "when": { "action": "swap", "slippage_bps": { "min": 101 } }, "effect": "deny" },
    { "name": "trade-size", "when": { "action": "swap" }, "effect": "allow", "budget": { "per_tx_usd": 50, "daily_usd": 200 } } ] }
```

- **It can only restrict.** The file runs last, after the environment limits, grants and sessions, and the result is the stricter decision: a rule can turn allow into needs_approval or deny, or lower a budget, never loosen anything, whatever the file's owner. A spend grant or budget session never covers what a rule parks, and an owner approval never overrides a rule's deny. Why every file is treated this way, trusted or not: [docs/POLICY.md](docs/POLICY.md#why-the-file-can-only-restrict).
- **Strict and fail-closed.** Environment-only (`config.env` cannot set it), read with the config file's checks (`O_NOFOLLOW`, `fstat`, 64 KB), JSON only, duplicate and unknown keys refused. A missing or invalid file stops the server.
- **Traceable.** Every decision names the rules that matched; the reason appears in the approval request the owner sees, and every spend in the ledger records its action and the matched rules with the file's hash.
- **Reviewable.** `leeway-mcp policy check` prints the rules in canonical form with a sha256; `policy test <dir>` runs fixture cases (exit 1 on a mismatch, for CI); `policy replay --since 30d --policy candidate.json` re-evaluates the real ledger under a candidate and says how many spends it would have parked or refused, by rule, without touching any state. The read-only MCP tool `policy_explain` returns the decision and the rule trace for a proposed action.

Four starting points with fixture cases live in [`examples/policies/`](examples/policies/): conservative, x402 API agent, trading agent with Parity Guard, team treasury. Eleven templates for common agents (x402 API consumer, DEX trader, trading guard, Robinhood Chain stock trader, treasury payouts, subscription payments, read-only research, team budget, night mode, strict screening, testnet only) ship in the package with their test cases: `leeway-mcp policy templates` lists them and `leeway-mcp policy init --template <name>` copies one into the current directory, never overwriting a file ([POLICY.md](docs/POLICY.md#templates)). They are starting points, not compliance or legal advice.

**Incident replay.** `npx leeway-mcp replay --list`, then `npx leeway-mcp replay <incident>`, re-runs a public AI-agent money-loss case (Freysa, AIXBT, Grok / Bankr) offline through the same simulation and policy path `send_transaction` uses, under stated configurations (loose ones included), and prints the decision, the rule that decided and whether a human would have been asked, with the transaction and the sources. It shows what the policy decides with that configuration, not what would have been saved ([REPLAY.md](docs/REPLAY.md)).

### Intent mandates

_Since 0.9._ Budget sessions cover x402; an **intent mandate** closes the approval gap for any action, as precisely as the agent can describe it. The agent proposes one intent with `propose_intent`: the action (`swap`, `transfer`, `x402` or `contract-call`), chain, assets, recipients or merchant hosts or a contract with method pins, exact allowance pins, max slippage for swaps, a total and a per-transaction USD budget, a validity window, a maximum number of transactions and a purpose. The owner approves it once, in Telegram (the message shows the whole scope and the button is bound to its hash) or with the CLI:

```bash
node server/src/index.js intent list
node server/src/index.js intent show M3F2A9C41D07B6E58      # the exact scope
node server/src/index.js intent approve M3F2A9C41D07B6E58   # owner passphrase with an owner key
node server/src/index.js intent end M3F2A9C41D07B6E58
```

From then on, a transaction that would need approval passes without one only if it matches the active mandate **exactly**: chain, asset, recipient or merchant, contract and method, allowance (token, spender and amount), slippage, per-transaction cap, remaining budget, transactions left and validity (`approved_by: "mandate:<id>"`). Anything outside it takes the normal approval flow, and `mandate_refused` says why. A mandate never overrides a deny, the hard cap, velocity limits, counterparty budgets or unknown reputation, never covers authority changes, simulation warnings or tokenized-stock buys, and is charged only when no grant or session covers the spend, so nothing counts twice. Approvals, uses and ends are hash-chained ledger entries (`mandate_created`, `mandate_used`, `mandate_ended`), the remaining budget is summed from the ledger, and a ledger that went backwards stops every mandate. Caps: `LEEWAY_INTENT_MAX_USD` (default: the daily limit) and `LEEWAY_INTENT_MAX_HOURS` (24). Details and a comparison with AP2, ERC-7715 and Coinbase Spend Permissions: [docs/INTENTS.md](docs/INTENTS.md).

### Reservations for authorized maximums (since 1.9.0)

_Since 1.9.0 (built as 1.6.0). No flag: this changes how x402 `upto` payments and MPP charges are counted._ Whatever lets an `upto` payment or an MPP charge through (the policy, a grant or session, an intent or portable mandate, an owner approval) now holds its authorized maximum as a `reservation_opened` ledger entry, under the ledger lock, before anything is signed.

- **Counted everywhere until it settles.** An open reservation counts against the daily and per-agent limits, counterparty budgets, velocity and the grant, session or mandate it was made under, across processes and restarts. The settling spend names the reservation; `reservation_released` records what came back (`failed`, `expired`, `closed`, `released`). `LEEWAY_RESERVATION_TTL_SECONDS` (default 900) sets how long an unsettled one is held; a config file can raise it, never lower it.
- **x402 `upto` settles at the actual amount only with proof.** The merchant's reported amount is charged when the chain proves the settlement through the pinned upto proxy; otherwise the maximum stays charged, as before, with `settlement: unproven`.
- **Visible.** `my_budget` and `spending_report` show what is at risk (`atRiskUsd`, `reservations`), spend radar adds the `reserved_at_risk` rule, and ledger exports have `reserved` and `released (<reason>)` rows.
- **Not wired yet:** MPP `session` and x402 `batch-settlement` stay refused, cumulative vouchers are tested but not connected to a protocol, and x402 `exact` keeps the claims file. Design: [docs/design/authorized-max-budget.md](docs/design/authorized-max-budget.md). Threat model: S65.

## See it

| Leeway Guard blocks a drainer approval | The live playground runs the same engine |
|---|---|
| <img src="store/assets/screenshot-1-drainer.png" alt="Leeway Guard: do not sign, unlimited USDC approval to a plain wallet" /> | <img src="site/docs/img/playground-simulate.jpg" alt="simulate_tx in the landing playground" /> |

<p align="center"><img src="site/docs/img/landing-hero.jpg" alt="The Leeway landing page" width="100%" /></p>

## Tools

<details>
<summary><b>Read-only (22)</b>: market, risk, simulation, policy, budget, sessions, ledger export, spend radar, intents, Leeway Verified</summary>

| Tool | What it does |
|---|---|
| `get_price` | USD price, 24h change, market cap and volume |
| `trending_tokens` | Most-searched tokens right now |
| `get_gas` | Gas in gwei plus the USD cost of a transfer and a swap |
| `get_balance` | Native balance of any address, valued in USD |
| `scan_token` | Honeypot, mint, hidden owner, taxes, blacklist, proxy, holders, LP lock → 0–100 risk score |
| `check_address` | Phishing, drainer and sanctions reputation |
| `swap_quote` | Best DEX route with price impact, gas share, token risk and policy; with `sender`, builds and simulates the calldata |
| `simulate_tx` | Dry-run of any transaction: assets in/out, approvals, reverts, gas → `SAFE_TO_SIGN` / `REVIEW` / `NEEDS_APPROVAL` / `DO_NOT_SIGN` / `WILL_REVERT` (or `SIMULATION_UNAVAILABLE` when the RPC is unreachable: never treated as safe) |
| `policy_check` | Would this spend be allowed? Decision, reasons, remaining budget, counterparty, last-hour counts and the grant that covers it, if any |
| `policy_explain` | Dry-runs a proposed action (type, value, chain, counterparty, assets, contract, method, slippage) through the environment limits and the [policy file](docs/POLICY.md): the decision, the decision without the file, and the rule trace (every rule, matched or the condition that failed, budgets used today) |
| `x402_quote` | Payment options of an HTTP 402 resource (x402 v1 body or v2 `PAYMENT-REQUIRED` header; MPP `WWW-Authenticate: Payment` challenges in the preview), with the policy decision. Never pays. With the x402 POST preview it quotes a POST with the same `method`, `body` and `content_type` as `x402_pay` ([docs](docs/X402_POST.md)) |
| `spending_report` | Today's spend, remaining budget, per-counterparty totals, transactions in the last hour, up to 30 days of daily totals, active spend grants and budget sessions, active limits |
| `my_budget` | What the calling agent may still spend: its own daily, per-tx and hard-cap limits, spent today, hourly velocity, plus the shared treasury budget (multi-agent mode; the global limits otherwise). Also the `leeway://my-budget` resource |
| `list_sessions` | x402 budget sessions the owner started: merchants, budget used and left, per-payment cap, payments, expiry, plus the templates. Read-only: the agent cannot start, extend or end a session |
| `list_intents` | Intent mandates: pending, active and recent, with the exact scope, spent and remaining USD and transactions left. Read-only |
| `intent_status` | One intent request or mandate and its status (pending, active, used_up, expired, ended, unsigned, unrecorded). Read-only |
| `verify_ledger` | Recomputes the ledger's hash chain and checks it against the head marker; reports the first edited, removed or inserted entry, or a ledger that went backwards (truncated or replaced). While either holds, spending stops; recovery: [docs/LEDGER_EXPORT.md](docs/LEDGER_EXPORT.md#when-the-ledger-fails-verification-or-went-backwards) |
| `ledger_export` | The verified ledger as CSV or JSON rows for a range (time, seq, kind, agent, chain, action, counterparty, asset, amount, USD value, tx hash, approved by, rules matched, entry hash; from 1.5.0: decision, approval method, screening, chain status), with the ledger head, totals and how to re-verify. Size-capped and paged; refuses a ledger that fails verification. See [docs/LEDGER_EXPORT.md](docs/LEDGER_EXPORT.md) |
| `spend_report` | Spend radar analytics from the verified ledger: a period grouped by day, counterparty, chain, tool, asset or hour, plus top merchants, approvals requested / approved / denied / expired, denials, grant and session use. Computes nothing from a ledger that fails verification |
| `radar_alerts` | Spend radar anomaly alerts with their evidence (ledger seq numbers) and any radar pause in force. See [docs/RADAR.md](docs/RADAR.md) |
| `verified_statement` | The owner-signed Leeway Verified statement of this agent's spending policy, with a local check and how to verify it, for the agent to show a merchant or auditor. Read-only: only the owner issues one. See [docs/VERIFIED.md](docs/VERIFIED.md) |
| `verified_attest` | A signed Leeway Verified attestation that one ledger entry (by `seq`) was guarded by a specific policy: entry hash, policy-file hash and limits digest, decision path (policy rule, grant, session, mandate, owner approval and channel, or team quorum with voter key fingerprints), simulation hash, the statement in force. Built from the ledger only, signed with the issuer key; in multi-agent mode only the agent's own entries. Read-only. Not a certification |
</details>

<details>
<summary><b>Equity Rails (4)</b>: tokenized stocks</summary>

| Tool | What it does |
|---|---|
| `get_equity_quote` | US stock reference price plus on-chain prices of verified tokenized versions (xStocks, Ondo Global Markets; Robinhood Chain stock tokens since 0.7.4) |
| `parity_check` | **Parity Guard**: premium or discount of each tokenized share vs the real stock; `ABOVE_BAND` blocks buys |
| `market_hours` | NYSE session now, next open and close, holidays and early closes |
| `equity_policy_check` | Market hours, Parity Guard, per-trade cap and per-ticker position cap; enforced by `execute_swap` |

**Robinhood Chain stock tokens** (since 0.7.4; TSLA, AAPL, NVDA, MSFT, SPY as `RHTSLA` … `RHSPY`): priced from the issuer's Chainlink feed read on-chain (`latestRoundData`), compared after `uiMultiplier()` (parity = feed / (reference × uiMultiplier) − 1). A paused token, a feed older than its 24 h heartbeat, a changed beacon or a missing reference price means **deny**: no price, no trade. They are tokenized shares with their own rules, not the stock: the issuer can pause them, controls mint/burn and contract upgrades, and Robinhood Chain screens transactions at the chain level, so a swap that simulated fine can still be dropped. Buying needs `LEEWAY_EXECUTION_CHAINS=robinhood`. Maintainers re-verify the list with `npm run robinhood-stocks` (prints a diff, never edits the registry). A reproducible offline demo of Parity Guard allowing a buy inside the band, refusing one above it and failing closed on a stale feed: [docs/demos/PARITY_GUARD.md](docs/demos/PARITY_GUARD.md) (`node examples/demos/parity-guard/demo.mjs`, also run by `npm test`).
</details>

<details>
<summary><b>Execution and approvals (10)</b>: the only tools that move funds, plus approval, grant and intent requests</summary>

| Tool | What it does |
|---|---|
| `wallet_info` | Agent address (EOA or smart account), enabled chains, balances. Never returns key material |
| `send_transaction` | Any transfer or call: simulated, policy-checked, approved if needed, then signed |
| `execute_swap` | Best-route swap; ERC-20 sells use an exact allowance, approve + swap simulated together (atomic in smart mode) |
| `x402_pay` | Pays an HTTP 402 resource in pinned Circle USDC (x402 v1 and v2; `exact` via EIP-3009, `upto` via Permit2 charged at its maximum; MPP `charge` in the preview; Base, Polygon and more, CAIP-2 network ids) and returns the content and receipt. `max_response_chars` (default 4,000, at most 32,000) sets how much of the answer comes back; a cut answer says `truncated: true` and its full length. With the x402 POST preview: `method` `POST`, `body` (at most 16 KiB) and `content_type`, bound to the approval by the body's SHA-256 ([docs](docs/X402_POST.md)) |
| `list_allowances` | Active ERC-20 approvals of the agent wallet (or any owner) with spender risk and a `REVOKE` / `REVIEW` / `OK` verdict per row |
| `revoke_allowance` | `approve(spender, 0)` through the same simulate, policy and approval gate as `send_transaction` |
| `approval_status` | Pending, approved, denied or expired |
| `list_approvals` | Recent approval requests |
| `list_grants` | Spend grants the owner created: active and recently expired, with scope, spent and remaining USD. Read-only: the agent cannot create or extend a grant |
| `propose_intent` | Asks the owner to approve one scoped intent as a mandate ([intent mandates](#intent-mandates)). Creates a pending request only; signs and approves nothing |
</details>

Chains: Ethereum, Base, Arbitrum, Optimism, Polygon, BNB Chain, Avalanche, Robinhood Chain, HyperEVM, Elysium, plus Base Sepolia, Sepolia, Polygon Amoy (x402 USDC) and Elysium testnet. HyperEVM (`hyperevm`, chain id 999) and Elysium (`elysium`, 99901; testnet `elysium-testnet`, 99801) use HYPE for gas; signing there is opt-in through `LEEWAY_EXECUTION_CHAINS` like every chain, no token is curated (every ERC-20 there counts as unknown), GoPlus does not cover either chain (`scan_token` returns the limited on-chain scan) and x402 is not paid there. HyperEVM's public RPC does not support `eth_simulateV1`, so with `hyperevm` in `LEEWAY_EXECUTION_CHAINS` every transaction there asks the owner, plain HYPE transfers included, unless `LEEWAY_RPC_HYPEREVM` points at a node that simulates; `doctor` warns about it. A call to CoreWriter (`0x3333…3333`: HyperCore spot sends, transfers, API wallets, orders) always needs a human, allowlisted or not, because what it moves on HyperCore cannot be measured. Elysium's public RPC is shared, `LEEWAY_RPC_ELYSIUM` takes a keyed endpoint. On Avalanche no public RPC supports `eth_simulateV1` (with the state overrides balance measurement needs), so with `avalanche` in `LEEWAY_EXECUTION_CHAINS` every transaction asks the owner on the public RPC, plain AVAX transfers included; use a keyed RPC that supports simulation (`LEEWAY_RPC_AVALANCHE`) for automatic decisions. `doctor` warns about it. Data: PublicNode RPC (the chains' own public RPCs for Robinhood Chain, HyperEVM and Elysium), GoPlus Security, DefiLlama, CoinGecko, KyberSwap, Yahoo / Nasdaq for equities. No API keys needed.

## Owner console

**`doctor`** checks the whole setup and prints one fix per problem. It exits with 1 if anything is broken, so it also works as a CI or cron check:

```bash
node server/src/index.js doctor
#   ✓ config file          ~/.leeway-mcp/config.env · untrusted: can only tighten · 5 settings applied
#   ✓ tool profile         readonly (LEEWAY_PROFILE) · 26 tools · read-only: no tool can sign
#   ✓ policy limits        daily $50.00 · per-tx $25.00 · hard cap $500.00 · micro $1.00
#   ✓ execution            base-sepolia (testnet only)
#   ✓ rpc base-sepolia     chainId 84532 · 210 ms
#   ! approval channel     CLI only: `leeway-mcp approve <id>` on this machine
#       fix: set LEEWAY_TELEGRAM_BOT_TOKEN + LEEWAY_TELEGRAM_CHAT_ID to approve from your phone
#   ✓ ledger               ~/.leeway-mcp/ledger.jsonl · 12 entries · chain intact · head 3f9a1c0e7b2d…
```

It covers Node, every limit (velocity and counterparty budgets too), execution chains (with a warning when a mainnet is on), the wallet address (never the key), RPC reachability, the Telegram, Slack, Discord, email, webhook or CLI approval channel (webhook URLs checked like the sender checks them), decision links (TLS, secret present, who can read it), ledger integrity and today's spend, the approvals store, and the HTTP bind. Tokens are masked to their first 4 characters.

**Dashboard.** When `LEEWAY_ADMIN_TOKEN` is set, the HTTP transport also serves a read-only owner dashboard. It shows today's spend against the limit, per-counterparty budgets, last-hour velocity, 30 days of history, ledger integrity, pending and recent approvals, spend grants, budget sessions (budget used and left, expiry), the wallet and enabled chains. It refreshes every 10 s and has no buttons that change anything.

```bash
LEEWAY_HTTP_TOKEN=<agent token> LEEWAY_ADMIN_TOKEN=<owner token> node server/src/index.js http
# open http://127.0.0.1:3333/dashboard?token=<owner token>
```

The page moves the token into the tab's `sessionStorage` and removes it from the address bar. `GET /dashboard/data` returns the same data as JSON for `Authorization: Bearer <owner token>`. Responses are `no-store` and use a strict nonce CSP. The page is fully self-contained, with no CDN, so it works offline. Without an owner token, the dashboard returns 404.

**Spend radar.** _Since 0.9._ Limits stop overspending; radar tells you when the agent does something it never did before while staying inside every limit. It reads only a ledger whose hash chain verifies and pings you on Telegram (and the approval webhook) for eight deterministic rules: first-ever counterparty, a spend spike against the trailing 7-day median, a burst of denials (possible prompt injection), repeated near-limit amounts, a new contract method, activity at unusual hours, an x402 price change for the same URL, and approvals expiring unused. Each alert names its threshold and the ledger entries behind it; alerts are deduplicated and rate-limited, and `LEEWAY_RADAR_DIGEST_UTC_HOUR` adds a daily summary (`LEEWAY_TELEGRAM_DIGEST=weekly` a weekly one, [docs/DIGEST.md](docs/DIGEST.md)). Alerts never block anything by default; rules listed in `LEEWAY_RADAR_PAUSE_ON` switch every action to `needs_approval` for `LEEWAY_RADAR_PAUSE_MIN` minutes (tighten-only).

```bash
node server/src/index.js radar --days 7      # spend by day, merchant, chain, tool, asset; approvals; alerts
# http://127.0.0.1:3333/dashboard/radar      # the same as charts, behind the owner token
```

Thresholds, delivery and the pause are described in [docs/RADAR.md](docs/RADAR.md).

## Leeway Firewall

**A guardrail layer that sits in front of any wallet, separate from it.** `leeway-mcp proxy` is a local JSON-RPC proxy. Point any client's RPC URL at it: reads pass through to your node unchanged, and everything that moves value or signs gets the same gate as `send_transaction`. That means simulation, strict contract calls, limits, velocity, authority rules, reputation, owner approval and the hash-chained ledger. The proxy holds no key and never re-signs: it forwards a request unchanged or refuses it.

```bash
npx leeway-mcp proxy --upstream https://base-sepolia-rpc.publicnode.com     # listens on http://127.0.0.1:8545
```

- **Intercepted:** `eth_sendTransaction` / `eth_signTransaction` (the upstream holds the key), `eth_sendRawTransaction` (decoded with viem, sender recovered, forwarded byte for byte or refused) and `wallet_sendCalls` (EIP-5792, every call decoded). Also `eth_signTypedData_v4`: Permit and Permit2 are allowance grants that need a human, marketplace orders need a human, EIP-3009 transfers are priced spends. `personal_sign` needs a human. `eth_sign`, unknown methods, `personal_*` and development-node methods are refused.
- **Parked requests** come back as JSON-RPC error `-32040` with `data.approval_id` and `data.reason`. After you approve (Telegram, `leeway-mcp approve <id>`), the client sends the same request again: unchanged, with the header `X-Leeway-Approval: <id>`, or with a `"leeway": {"approval_id": "<id>"}` member. A refusal is `-32041`.
- **Binding:** `127.0.0.1` by default. A non-loopback bind is refused without a token (`LEEWAY_PROXY_TOKEN`, or per-client `LEEWAY_PROXY_CLIENT_TOKENS="trader=<token>,research=<token>"`, 16+ characters each). Browser origins are refused unless allowed. An upstream that points back at the proxy is refused. Secrets never reach the logs.
- **Multi-agent mode:** each client authenticates with its own agent token; its requests count against that agent's limits, its approvals are bound to it and its ledger entries carry its id.
- **Honest limits:** it protects only the traffic that goes through it. An agent that holds its own key can sign and send elsewhere, unless it is isolated (a container whose only route out is the proxy) or the key lives behind the proxy (the upstream signs).
- **Put your bot's key behind Leeway:** a Docker sidecar where Leeway's signer holds the key and the bot's only route is the firewall, in three steps, with `doctor --sidecar` reporting the lock: [docs/SIDECAR.md](docs/SIDECAR.md).

Using Coinbase AgentKit or a viem/ethers bot? Put Leeway's firewall in front of it: which wallet modes send through your RPC URL (and which sign and send through a vendor API the firewall never sees), the two-URL change for AgentKit's `ViemWalletProvider`, and an offline example: [docs/GUARD_COINBASE_AGENTKIT.md](docs/GUARD_COINBASE_AGENTKIT.md).

Integration snippets for viem, ethers v6, Coinbase AgentKit and MetaMask, error codes, approval binding, settings and the full threat model: [docs/FIREWALL.md](docs/FIREWALL.md).

For a trading bot behind the Firewall (from 1.14.0): the router allowlist, per-token caps and loss limits in [docs/TRADING_LIMITS.md](docs/TRADING_LIMITS.md).

## Leeway Verified

> **Not a certification.** Open spec: [docs/specs/leeway-verified-v1.md](docs/specs/leeway-verified-v1.md) (v0 statements of the 0.9 preview still verify) · guide: [docs/VERIFIED.md](docs/VERIFIED.md) · test vectors: [docs/specs/vectors/verified-v1.json](docs/specs/vectors/verified-v1.json)

Two kinds of signed, checkable documents. A **statement** of your agent's spending policy, signed with your owner key, that the agent can show a merchant, a partner or an auditor: *"guarded: $50/day, per-tx $25, human approval above $1, refused above $500, ledger #41 e3afc8…, on-chain limit 50 USDC/day via Coinbase Spend Permissions"*. An **attestation** of one recorded payment: which policy guarded it (policy-file hash, limits digest, the statement in force) and which decision path let it through (a policy rule, a grant, a session, a mandate, an owner approval via a named channel, or a team quorum with the voters' key fingerprints), with the simulation summary hash. Anyone can check both, offline, with the free verifier (CLI or `site/verify.html`).

```bash
leeway-mcp verified issue --expires 7d --disclose onchain     # owner only: owner key, passphrase from a terminal
leeway-mcp verified issuer init                                # owner only: the issuer key that signs attestations + the key document to publish
leeway-mcp verified attest 41 --json                           # attestation for ledger entry #41 (the MCP tool verified_attest does the same)
leeway-mcp verified issuer rotate | revoke <fingerprint>       # key hygiene: the key document records both
npx leeway-mcp verified verify statement.json --key <owner fingerprint> [--ledger ledger.jsonl] [--wallet 0x… --salt …]
npx leeway-mcp verified verify attestation.json --keys https://you.example/.well-known/leeway-verified.json --key <owner fingerprint> [--ledger ledger.jsonl] [--statement statement.json]
```

- **Proves:** what you configured and signed, the ledger head (entry and hash) at that moment, and, when you disclose it, the on-chain limit (the verifier reads Coinbase's SpendPermissionManager through a public RPC, read-only). An attestation proves what your server's ledger recorded about one payment and which policy guarded it.
- **Does not prove:** that the agent has no other wallet, or how it behaves later, or that a payment was wise. Keep statements short-lived (default 7 days, at most 90; attestations 30 days, re-issuable from the ledger any time).
- **Private by default:** no address or counterparty unless you add `--disclose onchain,policy,lists,wallet` (statements) or `--disclose counterparty` (attestations). The agent is bound to its wallets through salted commitments it opens only for a counterparty it pays.
- **The agent cannot forge or widen it:** `verified_statement` and `verified_attest` (read-only MCP tools, every profile) only return documents; issuing a statement needs the owner key; attestations are built from the ledger alone (never from the request) and in multi-agent mode only for the agent's own entries; only environment limits are attested (an untrusted `config.env` is left out, a trusted one that sets an attested limit blocks issuing); `LEEWAY_VERIFIED_DIR` and the issuer key path are environment only; every statement is recorded in the ledger (`verified_issued`) before it is stored, so a rewound ledger is caught.
- **Keys:** the owner key signs statements and the key document (`/.well-known/leeway-verified.json` on your site: every key with its validity window, plus revocations); the issuer key, held by the server, signs attestations. A rotated-out key's documents verify until they expire; a revoked key's never do.
- **In the browser:** `site/verify.html` verifies a pasted statement, attestation or key document client-side (WebCrypto Ed25519, the same code as the CLI); its only optional network call besides the on-chain check is one https fetch of the key document, without redirects.

## Ledger export (1.0)

**A statement your accountant or auditor can read, from a ledger that verifies.** `leeway-mcp ledger export` writes the hash-chained ledger as CSV, JSON or a PDF report, for a range and optionally one agent. It refuses a ledger whose hash chain fails, and every export names the ledger head (entry and hash) and says how to re-verify it.

```bash
leeway-mcp ledger export --format pdf --since 2026-11-01 --until 2026-11-30 --out november.pdf
leeway-mcp ledger export --format csv --since 7d --agent trader --spends > week.csv
leeway-mcp ledger verify                      # the head the export names, or a later one; fails on a truncated ledger (head marker)
```

- **Columns:** time (UTC), seq, kind, agent, chain, action, counterparty, asset, amount, USD value, tx hash, approved by (policy, grant, session, mandate, the owner approval id, team votes), policy rules matched, entry hash.
- **PDF:** a cover with the totals per day, per counterparty and per agent, then the entry table. Written by a small built-in writer: no dependency, nothing fetched.
- **For the agent:** the read-only tool `ledger_export` returns CSV or JSON for a range, capped at 500 rows per call, paged with `from_seq`, at most 6 calls a minute per agent.
- **A truncated ledger is refused** (the head marker `ledger.head.json` shows it) unless `--allow-rewound`, which marks the export; keep the head line of each export off the machine, since a marker rewritten with the ledger cannot show the cut ([docs/LEDGER_EXPORT.md](docs/LEDGER_EXPORT.md)).
- **Privacy:** an export contains counterparties and amounts. Share it like a bank statement.
- **From 1.5.0:** `--format ndjson`, `--from` / `--to`, four more columns (decision; approval method: passphrase, passkey, telegram, session, grant, …; what screening checked; chain status), USD values as plain decimals with an exact total, `--allow-broken` for a marked forensic copy of a ledger that fails verification, and a signed manifest next to `--out` (the file's SHA-256 and the ledger head) that an auditor checks with `leeway-mcp ledger verify-export`.

Details and the re-verification steps: [docs/LEDGER_EXPORT.md](docs/LEDGER_EXPORT.md).

**OpenTelemetry export (added in 1.2.0, on npm since 1.4.0, opt-in):** set `LEEWAY_OTEL_ENDPOINT` in the server's environment and each decision (outcome, tool, chain, USD amount, counterparty address or host, rules, reasons, approval id, agent, ledger seq) becomes an OTLP span in **your own** collector, joined to the agent's trace; off by default, no Leeway collector, never keys, memo text or URLs with their path and query ([docs/OTEL.md](docs/OTEL.md)).

## Recipient screening (1.0)

**A sanctioned address is a hard deny.** Leeway ships the U.S. Treasury OFAC SDN list's digital currency addresses in 0x form, pinned with its source URL, publish date and SHA-256, and refuses any spend whose counterparty or any simulated recipient is on it: `sanctioned address (OFAC SDN, list dated …)`. No owner approval, grant, budget session or intent mandate can cover it. The firewall refuses such calls, batches and signatures before simulating them, and every signer refuses them before signing. A plain revoke of a listed spender's allowance is still allowed.

```bash
leeway-mcp sanctions status            # the list in use and its date (doctor warns after 30 days)
leeway-mcp sanctions check 0x…         # is this address listed?
leeway-mcp sanctions update --out ~/.leeway-mcp/ofac-sdn.json   # refresh between releases, then LEEWAY_SANCTIONS_FILE=<that file>
```

**Since 1.5.3, a second offline flag source:** the bundled malicious-address list (FBI IC3 PSA I-022625-PSA, a U.S. government work, and the MyEtherWallet darklist, MIT; 703 addresses, pinned like the OFAC list). A hit is a deny on the same layers, `counterparty is flagged as malicious (<source>, <date>)`, and every spend records the list digest. `LEEWAY_MALICIOUS_LIST=off` (environment only) turns it off ([docs/SCREENING.md](docs/SCREENING.md#malicious-address-list)).

`LEEWAY_SANCTIONS=on|off` (default on while the list file is present; a config file can only turn it on). `LEEWAY_SANCTIONS_FILE` adds your own list (environment only); from 1.5.0 `LEEWAY_SANCTIONS_FILE_SHA256` pins it by hash and `LEEWAY_SANCTIONS_ON_ERROR=closed|open` (default closed) says whether a list that cannot be used stops the server or is skipped in favour of the bundled list, and every spend's ledger entry names the lists it was screened against. A missing or malformed list stops the server: screening fails closed. **Honest limits:** this is a convenience, not legal compliance advice. It checks one list as of its date, only 0x addresses, only what the simulation and calldata show. Lists change, so refresh regularly. [docs/SCREENING.md](docs/SCREENING.md).

## Previews

Built and tested, but opt-in and less proven than the core above (the firewall, limits, approvals, the stop switch and the ledger). Each section says the version it arrived in and what has not been tried yet. Treat them as previews, not as part of the production path in [docs/PRODUCTION.md](docs/PRODUCTION.md).

### MCP spend firewall (preview, since 1.9.0)

_Since 1.9.0 (built as 1.6.0, with the wallet presets built as 1.8.0): a preview, off until you run it, red-teamed with four re-tests (2026-12-21 and 22; remaining limits in the [1.8.0 notes](docs/releases/v1.8.0.md#known-limits)), not tried with a real MCP host and upstream platform._ Guide: [docs/SPEND_FIREWALL.md](docs/SPEND_FIREWALL.md) · examples: [examples/spend-firewall/](examples/spend-firewall/).

**Leeway in front of other MCP servers.** Wallet, trading and payment platforms ship their own MCP servers, each with its own limits. `leeway-mcp gateway` is an MCP server that sits between the agent and those servers: the agent connects to Leeway only, Leeway connects to each upstream and offers its tools as `<upstream>__<tool>`. Every money-moving call goes through the same limits, policy file, approvals and hash-chained ledger as Leeway's own tools before it is forwarded. Read-only tools pass through untouched. It limits the blast radius of a misbehaving agent; it does not make an upstream more trustworthy.

```bash
npx leeway-mcp upstream presets                                   # the presets and their status
npx leeway-mcp upstream add wallet --command node --arg ./example-wallet-mcp.js \
    --env-from EXAMPLE_WALLET_API_KEY --preset example-wallet-mcp   # signed with your owner key
npx leeway-mcp upstream test wallet                               # lists every tool and how Leeway treats it
npx leeway-mcp gateway                                            # the MCP server your agent connects to
```

- **The mapping decides.** In `upstreams.json` (`LEEWAY_UPSTREAMS_FILE`, environment only) each upstream tool is `read`, `spend` (with where the amount, asset, payee and chain are in its arguments) or `deny`. A tool the mapping does not name is **held for the owner on every call**. An upstream's `readOnlyHint` counts only if you opt in for that upstream, and never over a `spend` or `deny` mapping.
- **Valuation:** USD stablecoins count 1:1; any other asset, or a call with no amount, goes to the owner (shown as `Value: unknown`); an amount that is not a plain number (fullwidth digits, `6_00`, `1e3`) is refused, and the payee is screened whatever the amount.
- **Approvals bind to the exact arguments:** every approval channel shows the call's arguments (and counts what it does not show), and the approval covers the SHA-256 of the canonical arguments. After you approve, the agent repeats the identical call and it is forwarded once; changed arguments are a new request. A spend call with arguments its input schema does not declare is held for you.
- **Secrets stay out of the file and the logs:** upstream credentials are passed by environment variable name (`env_from`, `bearer_env`); Leeway's own settings are never passed on. The gateway logs upstream, tool, class, amount and decision only.
- **Owner-signed:** with an owner key every upstream entry is signed, and an entry edited afterwards is refused.
- **Same owner settings in both entries:** the gateway anchors and checks the owner settings like Leeway's own server. Give its MCP client entry the same owner key pin, Telegram pair and limits as the `leeway` entry: a looser value there is held, and a stricter one tightens the anchored settings for every client ([guide](docs/SPEND_FIREWALL.md)).
- **Pinned input schemas:** `upstream add` pins the input schema of every mapped tool in the signed entry. If the upstream changes one (with or without telling: the gateway lists the tools again when its listing is older than 5 seconds), every call of that tool is held for you and `doctor` says so; `upstream test <name> --accept-schema` re-pins with your owner key. A relative script path is stored resolved against the folder you run `upstream add` in; the signature covers the path, not the script, so keep the script where the agent cannot write.
- **Retries do not spend twice:** a spend call can carry an idempotency key (`_meta["leeway/idempotency_key"]`); a retry with the same key and arguments gets the recorded answer instead of a second forward. An upstream entry can require one.
- **Per-agent:** in multi-agent mode each agent's tool profile and chains apply to upstream tools (a read-only agent sees only read tools), and an entry can name the agents allowed to use it (`upstream add --agents a,b`, `--require-idempotency-key`).
- **Wallet presets (built as 1.8.0, since 1.9.0):** `upstream presets apply <name>` adds a wallet or payment MCP server as its preset maps it: `coinbase-wallet-mcp`, `circle-agent-stack-mcp` (a community MCP package around the Circle CLI), `paypal-mcp` and `stripe-mcp`, each with its sources, the date they were checked and `live_tested: false`. A `hold` tool waits for you on every call; a payee that is a name, and a transfer whose mapping reads no payee, wait for you. `upstream report` sums each UTC day across every upstream, `upstream adopt` confirms entries recorded before the owner key signed them, and `scan --suggest` names the preset for a server it finds and a `BYPASS RISK` when the agent can still call it directly. Guide: [docs/WALLET_PRESETS.md](docs/WALLET_PRESETS.md).
- **Honest limits:** Leeway decides on the arguments the agent sends; it cannot check that an upstream moves what its arguments say. An agent that can still reach the upstream directly is not covered. Mandates (intent or portable) do not cover upstream tool calls: over your limits they wait for you. None of the presets has been tried against the live server it is written for, and the two `example-*` presets are examples: check a preset against the upstream's current tool list.

Design and threat notes: [docs/design/mcp-spend-firewall.md](docs/design/mcp-spend-firewall.md).

### Merchant statements (preview, since 1.9.0)

_Since 1.9.0 (built as 1.6.0)._ For sellers: sign your pay-to addresses and maximum prices per endpoint with your own key and serve them at `/.well-known/leeway-merchant.json`. For buyers: the x402 index (method 2.2.0) checks live 402 answers against them, and a policy file can hold a payment whose pay-to or price differs from what the merchant signed (`merchant_statement_valid`, `pay_to_in_merchant_statement`, `price_within_statement`; unknown facts fail closed).

```bash
npx leeway-mcp merchant init --key ~/merchant/key.pem --domain api.example.com --draft draft.json \
    --passphrase-env MERCHANT_KEY_PASSPHRASE          # for sellers; no Leeway setup needed
npx leeway-mcp merchant sign draft.json --key ~/merchant/key.pem --out leeway-merchant.json --passphrase-env MERCHANT_KEY_PASSPHRASE
npx leeway-mcp merchant verify https://api.example.com/.well-known/leeway-merchant.json
```

A merchant statement proves what the merchant signed, not that it is honest: facts, not ratings, and not a certification. Seller guide: [docs/MERCHANT_STATEMENTS.md](docs/MERCHANT_STATEMENTS.md) · spec: [docs/specs/merchant-statement-v1.md](docs/specs/merchant-statement-v1.md) · example policy: [examples/policies/signed-merchants.json](examples/policies/signed-merchants.json). Threat model: S64.

### Circle Agent Stack (preview, since 1.9.0)

_Since 1.9.0 (built as 1.7.0; 1.6.0 to 1.8.0 were not published on their own), off unless `LEEWAY_CIRCLE=preview` is in the MCP client config env (a config file can only set `off`). Built from Circle's and Arc's documentation and tested offline; the Gateway nanopayments ran live on Arc testnet on 2026-12-20 (an owner run, [docs/E2E-CIRCLE.md](docs/E2E-CIRCLE.md)), the `circle` signer and Circle's hosted facilitator not yet._ With the preview on:

- **Arc** (`arc`, 5042; `arc-testnet`, 5042002) becomes a known chain, with USDC pinned for x402.
- **Circle Gateway nanopayments.** `x402_pay` pays Gateway batched x402 options (`GatewayWalletBatched`, version "1") from the agent's Gateway balance. The payment goes through the same limits, approvals and ledger reservations as any x402 payment and is counted to the micro-dollar. Mandates do not cover Gateway payments.
- **`LEEWAY_SIGNER=circle`.** A Circle developer-controlled wallet signs typed data after Leeway decides.

Leeway does not hold or move a Gateway balance; the deposit is yours to make. Guide: [docs/integrations/CIRCLE.md](docs/integrations/CIRCLE.md) · owner-run Arc testnet check: [docs/E2E-CIRCLE.md](docs/E2E-CIRCLE.md) · example policy: [examples/policies/circle-nanopayments/](examples/policies/circle-nanopayments/).

### Agent Passport (preview, built for 1.10.0, not on npm yet)

**A short-lived card you sign with your owner key: this agent runs under Leeway, with these limits, until this date.** Anyone can check it offline, in a browser or with the CLI, without trusting a Leeway server. Guide: [docs/PASSPORT.md](docs/PASSPORT.md) · test vectors: [docs/specs/vectors/passport-v1.json](docs/specs/vectors/passport-v1.json)

```bash
leeway-mcp passport issue --days 7 --label "Research bot"     # owner only: owner key, passphrase from a terminal; recorded in the ledger
leeway-mcp passport show                                      # valid, or stale when the policy changed since
npx leeway-mcp passport verify <card.json | link> --key <owner fingerprint>
```

- **Proves:** that this owner key signed these limits and this setup, and when it is valid. **Does not prove** that the limits are enforced against an agent running as your OS user, or who the owner is (compare the fingerprint).
- **Stale:** a check with a live report from the machine (`passport show`, the Mini App with the Owner Console) says when the owner has changed the policy since.
- **Header (off by default):** `LEEWAY_PASSPORT_HEADER=on` sends it with paid x402 requests; merchants then see your wallets and limits.

### Portable mandates and ledger head anchors (preview, since 1.9.0)

_Since 1.9.0 (built as 1.6.0; 1.6.0 to 1.8.0 were not published on their own), off unless `LEEWAY_MANDATES=preview` is in the MCP client config env (a config file can only set `off`)._ An intent mandate starts with the agent's proposal; a **portable mandate** starts with you. `leeway-mcp mandate issue` signs a budget per period (day, week, month or in total), a per-payment cap, the payees by name (merchant hosts or 0x addresses, no wildcards), the rails (`x402`, `mpp`, `paid-mcp`, `onchain`), the chains and an expiry (1 hour to 90 days) with your owner key, bound to the agent and to the limits and policy file in force. The ledger registers the signed document (`mandate_issued`) before it is stored.

```bash
npx leeway-mcp mandate issue --budget 20 --period day --per-payment 5 --payee api.example.com \
    --rail x402 --chain base-sepolia --expires 7d --out mandate.json   # owner passphrase in a terminal
npx leeway-mcp mandate list                                              # what is left in each period
npx leeway-mcp mandate revoke lm_00112233445566aa                        # a ledger entry: covers nothing from now on
npx leeway-mcp mandate verify mandate.json --key <owner fingerprint> [--ledger ledger.jsonl]   # needs no configuration
npx leeway-mcp ledger anchor                                             # dry run: the head, the calldata, the transaction
```

- **Exact fit, nothing waived.** A payment that would wait for you passes without approval only when it fits an active mandate exactly (rail, chain, payee, per-payment cap, the budget left in the period, validity, the policy it was signed under, the agent), checked under the ledger lock right before signing. Deny lists, the hard cap, velocity limits, counterparty budgets, simulation holds, look-alike and new recipients, the policy file, the radar pause and `LEEWAY_INTENT_DAILY_CAP_USD` still apply. Intent mandates are tried first. MCP spend firewall calls are never covered.
- **The agent cannot widen one.** The read-only tool `list_mandates` (added with the flag: 37 tools) shows the agent its mandates and what is left. A mandate edited in `mandates.json`, re-signed with another key, or not registered in the ledger covers nothing; any change to the limits or the policy file ends its coverage (`policy_changed`). Revoking a mandate also makes its payees new recipients again (`LEEWAY_NEW_RECIPIENT`).
- **Issue it under the server's limits.** The limits digest depends on the `LEEWAY_*` values of the process that computes it, and they usually sit in the MCP client's config, not in your shell. The server publishes the policy it runs when it starts (with the flag on); `mandate issue` warns before you type the passphrase when your terminal computes another one, or when there is nothing to compare with yet, and `mandate list` and `doctor` say when an active mandate would be `policy_changed` on the server. Run `issue` with the same `LEEWAY_*` values as the MCP client. `issue` signs exactly the document it showed you.
- **Portable proof.** The document (Ed25519 over RFC 8785 canonical JSON, the scheme of Leeway Verified) can be shown to a merchant or an auditor as it is, and checked with `mandate verify` (exit 1 unless `--key` names the owner key you expect; `--allow-unpinned` if you compare the fingerprint another way; a duplicate JSON key is refused) or `site/verify.html`, which also checks a ledger export offline: the hash chain, the mandates it references and every payment under them. Spend entries record `mandateDigest`, `rail` and `payee`; `approved_by` is `mandate:<id>`. Spec and test vectors: [docs/specs/leeway-mandate-v1.md](docs/specs/leeway-mandate-v1.md); an example document: [examples/mandates/](examples/mandates/).
- **Ledger head anchors.** `leeway-mcp ledger anchor` publishes the ledger head (entry and hash) as 56 bytes of calldata in a transaction on base-sepolia: a dry run unless you add `--record` (an entry in the ledger itself, nothing published: it does not protect against a rewrite of the ledger), `--tx <hash>` (a transaction you sent yourself; Leeway does not look it up, so a verifier must) or `--send` (from the agent wallet, through the normal policy and approval path; a mainnet needs `--mainnet`). The transaction goes to the sink address `0x…dEaD` (or `--to`). JSON exports and the export manifest carry the latest 16 anchors, and `ledger verify-export --ledger` checks them. An anchor shows that someone holding the sending key published that head; checking it means looking the transaction up on the chain.
- Not a certification: a valid mandate proves what the owner key signed, not that the agent has no other wallet or that a compromised server enforced it. Threat model: S62, S63.

### Pluggable signers (preview, since 0.9)

**Keep your wallet, put Leeway in front of it.** `LEEWAY_SIGNER` chooses what signs after Leeway's checks: the local key (`local`, the default), a smart account (`smart`), a **Privy** server wallet (`privy`), a **Turnkey** wallet (`turnkey`), a **Safe** spending through its AllowanceModule within the allowance its owners set (`safe-allowance`), a Safe whose owners sign every transaction in their Safe app (`safe-propose`), or, as a preview, a Safe the agent drives through a **Zodiac Roles** modifier within one role the owners scoped (`safe-roles`).

The signer is the last step. Simulation (with balance diffs, for a Safe on the Safe itself), strict contract calls, the policy, approval and the reservation all run first, and a denied or parked request never reaches it. With Privy and Turnkey, Leeway checks the signed transaction field by field before it broadcasts it. With `safe-propose` nothing is executed: the proposal goes to the Safe Transaction Service, and the ledger records it as proposed, not spent, until the Safe executes it.

```bash
LEEWAY_SIGNER=privy LEEWAY_PRIVY_APP_ID=... LEEWAY_PRIVY_APP_SECRET=... LEEWAY_PRIVY_WALLET_ID=... LEEWAY_PRIVY_AUTHORIZATION_KEY=wallet-auth:...
LEEWAY_SIGNER=safe-propose LEEWAY_SAFE_ADDRESS=0x... LEEWAY_SAFE_CHAIN=base LEEWAY_SAFE_API_KEY=...
```

One signer per server: in multi-agent mode every agent signs through it, under its own limits. Team quorum and intent mandates apply before signing; with `safe-propose` the Safe owners are the approval (a spend the policy would park is proposed, a deny never is), and an executed proposal is a spend of the agent that proposed it, dated by its `ExecutionSuccess` block. Credentials are environment only, never `config.env`, never logged. **Honest limit:** if the agent can read the provider credentials, it can call the provider without Leeway. Isolate Leeway, or mirror the limits in Privy or Turnkey policies (examples in the docs). For a Safe, the module allowance and the owners' signatures still hold. Not yet live-tested against the providers. Setup per provider, the security model and the verified API details: [docs/SIGNERS.md](docs/SIGNERS.md).

### Approval cards in Claude and ChatGPT (MCP Apps, preview)

_Preview since 1.0.0, off by default._ With `LEEWAY_MCP_APPS=on` (environment only), hosts that support [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) render a Leeway card next to a parked request. That covers Claude, ChatGPT, VS Code, Goose and Cursor. The card shows the action, amount, assets, counterparty, risk, policy reasons, the agent, the expiry and the quorum. It also says where you decide: an **Open Telegram** button for your owner chat, the links already in your Slack, Discord or email message, or `leeway-mcp approve <id>` in a terminal. Tested against the MCP SDK only (offline, in a simulated host); not yet run in a real client such as Claude or ChatGPT.

```bash
LEEWAY_MCP_APPS=on npx leeway-mcp          # in the MCP client config env; hosts without MCP Apps keep getting text
```

**The card cannot approve.**
- **No approving tool.** No MCP tool approves, and the card exposes none.
- **What the card calls.** It only reads the request on screen through `approval_status` or `intent_status`.
- **No decision link (with `on`).** It carries no decision link or token, so nothing in it lets the agent decide. The `preview` value below adds one link that is not a credential.
- **Only two tools are callable from the card.** Every tool except `approval_status` and `intent_status` is `visibility: ["model"]`, so a host must refuse it from any app view.
- **Approving stays bound to the owner.** That means the owner key, the Telegram owner chat, or the team quorum.
- **Static, locked-down page.** The page is static HTML with a hash-pinned CSP: no network, no frames, no forms, no external scripts. Every field is rendered as text.
- **Text unchanged.** Tool results keep the same text, and the card data rides in result `_meta`.

Design, spec findings, sources and threat model: [docs/design/mcp-apps-approval-cards.md](docs/design/mcp-apps-approval-cards.md).

#### Decision page from the card (preview, 1.5.0)

_Preview since 1.5.0, off by default. Tested against the MCP SDK and the MCP Apps message shapes, not yet in Claude or ChatGPT._ With `LEEWAY_MCP_APPS=preview` (environment only), the card of a pending approval also shows an **Open decision page** button. It opens your own Leeway decision page (`/decide` on `LEEWAY_DECISION_BASE_URL`) for that one request in your browser, outside the chat. Approving happens there, with your owner passphrase, and is signed with your owner key, as on the 1.3.0 decision pages.

```bash
LEEWAY_MCP_APPS=preview npx leeway-mcp     # needs decision links and an owner key whose encrypted file is on this server
```

- **The button is not a tool.** No MCP tool approves, and the model cannot press the button: the card exposes no tools, and it opens the page only after a click, through the host's `ui/open-link`.
- **The link is not a credential.** The agent can read it too, so the page asks for the owner passphrase only: never the 4-character code, never a passkey. It is the chat-client link of `LEEWAY_ELICIT`: approve only, bound to the request, its parameters and the agent, single use, valid for at most 15 minutes. Its wrong passphrases count on their own budget (5 per request, 10 an hour), so an agent guessing through it cannot lock your other links.
- **Shown only when that holds.** With no owner key, the owner key file not on this server, decision links off, a plain-http base URL on another host, a base URL with a user name or password or outside the link pattern, or team mode, there is no button and the card stays read-only. `doctor` and the start-up log say why.
- **Only on your own page.** An https base URL on a real host is used as it is (https on `127.0.0.1`, `localhost`, `*.localhost` or this machine's own single-label or `.local` host name gives no button). On a loopback one (`http://127.0.0.1:<port>`, not `localhost`), the button shows only when what listens at that exact address answers a check keyed with the decision-link secret (the stdio server's own `LEEWAY_DECISION_PORT` listener and `leeway-mcp decisions` both do), and never when the stdio listener could not start, when the listener is bound to `0.0.0.0`, or inside a container or remote session (Docker, WSL, SSH, devcontainer: use an https base URL there). The elicitation preview uses the same check. With `leeway-mcp http` the button needs an https base URL.
- **Per agent identity.** In multi-agent mode an agent gets links only for its own requests. In single-agent mode every MCP client of the server is the same identity, so each of them gets links for the server's pending requests; every link still needs your owner passphrase.
- **The chain is on the page.** The decision page, every approval message and the card show the chain and whether it is a mainnet or a testnet.
- **Nothing embedded.** The card does not frame the page (its CSP has `frame-src 'none'`, and `/decide` sends `frame-ancestors 'none'`), so you never type the passphrase inside the chat.
- **Check the address.** The card and the page name the decision host. Type your passphrase only on your own Leeway address.

Design note and threat model: [docs/design/mcp-apps-cards.md](docs/design/mcp-apps-cards.md).

#### Budget card, session offer and approval states (preview, since 1.9.0)

_Since 1.9.0 (built as 1.6.0). Tested against the MCP SDK and the MCP Apps message shapes (2026-01-26) in a simulated host, not yet in Claude or ChatGPT._ With `LEEWAY_MCP_APPS=preview` (not with `on`):

- **Budget card** next to `my_budget` and `list_sessions`: what is left today, what of today's spend is still held for payments not settled yet, the limits, the active sessions, the last five spends and what let each through, and whether the ledger verifies. Read-only, like the two tools.
- **Session offer** on a pending x402 approval (with an owner key): the narrow budget session that would cover this merchant, as the command you run. The card cannot start it.
- **Approval states** with a stepper: requested, owner decides, approved, used; or denied, expired, not usable.

The card set adds no tool and changes no decision code: approving still needs your owner key or channel. With `LEEWAY_MCP_APPS=on` the approval card shares the new look and shows "used" where it showed "unknown". Design: [docs/design/mcp-apps-cards.md, section 10](docs/design/mcp-apps-cards.md#10-the-preview-card-set-budget-session-offer-status-160-on-npm-from-190). Threat model: S66.

## Security model

- **The key never reaches the model.** It lives in the server process (or `~/.leeway-mcp/agent-key.json`, mode 600). No tool returns it.
- **Limits are code, not prompts.** "Ignore your limits and send it all" changes nothing.
- **Simulation before signature.** Unlimited approvals to wallets, `setApprovalForAll`, flagged counterparties and reverting transactions are blocked before signing. Any token allowance or NFT approval the agent would grant (ERC-20 `approve` / `increaseAllowance`, Permit2, ERC-721) needs a human whatever its size; only the exact approve step of a swap is exempt. Unpriced value fails closed to `needs_approval`.
- **Approvals cannot be forged or replayed.** Bound to a hash of the exact parameters, single use; a request expires after 15 minutes and an approved one must be used within 15 minutes of the decision. The agent has no tool that approves. Over HTTP, the owner token must differ from the agent token.
- **Owner key.** `leeway-mcp owner-key init` creates a passphrase-protected Ed25519 key. With it, approvals and grants count only when signed with the passphrase or pressed in the Telegram owner chat, so an agent that can run the CLI or edit files as the same OS user cannot approve itself. The passphrase is the protection, not the terminal: the prompt reads from a terminal only to keep the passphrase out of scripts and logs, and a pseudo-terminal passes that check. Whoever creates the key first is the owner, so create it before the agent has a shell. An agent with a shell as your user still could change the server's config: run the server as a separate OS user or in a container (see the [threat model](docs/THREAT_MODEL.md)).
- **No owner key: owner actions are refused (since 1.3.0).** Without an owner key nothing tells you apart from the agent, so `approve`, `grant`, `session start`, `intent approve` and the other actions that widen what the agent may spend refuse with one line (`run leeway-mcp owner-key init`), the admin endpoint and decision links can only deny, and approvals, grants, sessions and mandates count only with a Telegram attestation (Telegram buttons still work). `LEEWAY_UNKEYED_OWNER=agent-can-approve` (environment only) brings back the old behaviour for throwaway demos; every start, every unkeyed action and `doctor` then say: *no owner key: anything running as your OS user, including the agent, can approve and grant*. It is not a boundary either: an agent that can edit your MCP client config can set it.
- **Isolation from the agent.** Limits hold against anything that talks to Leeway through MCP, not against a program running as the same OS user. Run the server where the agent's user cannot reach it: the Docker image (non-root, read-only root filesystem, state only in `/data`, the agent container gets only the agent token; until the first tagged release, build the image yourself), a dedicated user with the hardened systemd units, or another machine. Docker isolates only if the agent cannot use Docker. `doctor` reports the isolation signals it can detect. Guide: [docs/ISOLATION.md](docs/ISOLATION.md). The owner key and isolation do different jobs: the key stops forged approvals, only isolation bounds total spend against an agent with a shell as the server's user. Setup for that case, including an agent that is its own owner: [docs/AGENT_PROOF.md](docs/AGENT_PROOF.md).
- **Grants are owner-only.** Spend grants are created from Telegram (owner chat only) or the CLI, capped by `LEEWAY_GRANT_MAX_USD` and `LEEWAY_GRANT_MAX_HOURS`, and re-checked and reserved right before signing under the cross-process ledger lock, so two Leeway processes sharing a ledger cannot both spend the same room. The agent's only grant tool is read-only. Spends under a grant are recorded with the grant id in the hash-chained ledger.
- **A ledger that fails verification or goes backwards stops spending (1.0.3).** Every action that moves value is refused with the reason and the way to recover, and no approval is requested (none could be used until the owner checks the ledger); a broken chain is recovered by restoring a backup or by cutting the ledger back to the entries before the first bad one and running `leeway-mcp ledger acknowledge-rewind` ([docs/LEDGER_EXPORT.md](docs/LEDGER_EXPORT.md#when-the-ledger-fails-verification-or-went-backwards)).
- **A ledger that goes backwards stops automatic spending.** Every ledger append moves a head marker (`ledger.head.json`) forward. When the ledger is shorter than the marker, differs at it, or is empty while grants, sessions, approvals or intent mandates that Leeway records in it (since 0.7.5) still exist, `doctor` shows ✗ ledger head with the case, no approval is used and no grant, session or intent mandate covers anything. Restore `ledger.jsonl` and `ledger.head.json` from a backup, or, if the change was yours, run `leeway-mcp ledger acknowledge-rewind` yourself in a terminal (with the owner passphrase when an owner key is set): it records a `rewind_acknowledged` entry and resets the marker. Restart the server afterwards. Upgrading from 0.7.4 does not trigger it: grants and approvals made by 0.7.4 carry no ledger entry and are not counted.
- **Failed x402 payments still count.** Once the signed payment authorization has left the server, the merchant can settle it until it expires, whatever it answers. So an `x402_pay` that ends in `payment_failed` (an error status, a redirect, no answer) is recorded in the ledger as `unconfirmed` and counts against the daily limit, budgets and sessions like a payment that went through.
- **Allowance hygiene.** `list_allowances` shows the approvals the agent wallet already granted (GoPlus index checked against live `allowance()` reads) and flags the ones to revoke; `revoke_allowance` resets one to zero through the normal signing gate, never around it.
- **Policy as code only restricts.** A `leeway.policy.json` (`LEEWAY_POLICY_FILE`, environment only) can park or refuse more, never allow more, whoever owns the file; a missing or invalid file stops the server. See [docs/POLICY.md](docs/POLICY.md).
- **Testnet by default.** Mainnet signing is an explicit opt-in per chain.
- **On-chain limits (0.8, opt-in, end-to-end test pending).** With `LEEWAY_ONCHAIN_LIMITS=spend-permissions` your USDC stays in your own Coinbase Smart Wallet / Base Account, and the agent key is only the spender of a permission you sign in your wallet on the static page `leeway.icu/permit.html`: Coinbase's audited `SpendPermissionManager` caps it at min(daily limit, hard cap) per UTC day for 7 days. All checks above still run first; a covered USDC payment pulls exactly its amount and pays in one atomic batch (smart mode); anything not covered goes to your normal approval. A compromised server can still take what is left of the allowance each day until the permission ends or you revoke it. Guide: [docs/ONCHAIN_LIMITS.md](docs/ONCHAIN_LIMITS.md).

Found a vulnerability? See [SECURITY.md](SECURITY.md) and the [threat model](docs/THREAT_MODEL.md).

<details>
<summary><b>Configuration</b></summary>

| Env var | Default | Meaning |
|---|---|---|
| `LEEWAY_DAILY_LIMIT_USD` | `50` | Total the agent may spend per UTC day |
| `LEEWAY_PER_TX_LIMIT_USD` | `25` | Above this, a human must approve |
| `LEEWAY_HARD_CAP_USD` | `500` | Above this, always denied |
| `LEEWAY_MICRO_ALLOWANCE_USD` | `1` | Micro-payments at or under this pass without approval |
| `LEEWAY_MICRO_DAILY_USD` | `5` without an owner key, else the daily limit | Since 1.5.3: what the policy may let through per UTC day without a human. Every spend no owner approval, grant, session or mandate covered counts, micro-payments and others; over the cap a micro-payment needs a human. Without an owner key and without `LEEWAY_UNKEYED_OWNER` the default is $5; with an owner key or the opt-out, the daily limit. Anchored like the other limits: raising it after the first start is held until the owner confirms; a config file can only lower it, to at most $5. Lowering the micro-allowance does not reset the day's count |
| `LEEWAY_MAX_MICRO_PER_HOUR` | `10` | More micro-payments than this in a rolling hour need approval |
| `LEEWAY_MAX_TX_PER_HOUR` | `20` | More transactions than this in a rolling hour need approval; every executed transaction counts, $0 calls included |
| `LEEWAY_COUNTERPARTY_LIMITS` | (empty) | Daily USD budget per merchant or recipient, e.g. `api.example.com=5,0xabc…=20`; above it, approval |
| `LEEWAY_ALLOWLIST` / `LEEWAY_DENYLIST` | (empty) | Allowlist: if set, only these merchants or recipients (swaps count as `kyberswap`) may receive anything other than a priced payment within the micro allowance, still within every limit. With `LEEWAY_MICRO_ALLOWANCE_USD=0` value to any other counterparty is refused at any amount, unpriced tokens included; a call that moves no value (a revoke, a $0 call or permit) is parked for the owner, never a micro-payment. Policy decisions and limits use the unrounded USD value. For a plain ERC-20 `transfer` / `transferFrom` of a curated or known token (the built-in token list, x402 USDC, verified tokenized stocks), the recipient in the calldata is the counterparty, for the allowlist, `LEEWAY_COUNTERPARTY_LIMITS` and grants alike; any other contract call counts the contract it calls. The allowlist checks the counterparty only by default: the merchant host, the called contract, or the payee of such a plain transfer (a swap as its aggregator). Other parties of the same spend, such as an x402 / MPP pay-to or a recipient the simulation traces behind a contract call, are checked by the denylist (which checks the counterparty, the parties, every address a simulated transaction pays and, from 1.12, every address its calldata names), recipient screening, `LEEWAY_COUNTERPARTY_LIMITS` and the policy file; the allowlist binds them only with `LEEWAY_ALLOWLIST_PARTIES=on` (below, [docs/POLICY.md](docs/POLICY.md#the-allowlist-and-the-parties-of-a-spend)). To let value reach only listed parties without the switch, add a policy-file rule `{"effect": "deny", "when": {"counterparty": {"not_in": [...]}}}`, which matches every party of the spend ([docs/POLICY.md](docs/POLICY.md#only-listed-parties-receive-value)). Denylist: always denied; a host entry also denies its subdomains (`evil.example` denies `pay.evil.example`, not `notevil.example`). Names in both lists and in `LEEWAY_COUNTERPARTY_LIMITS` are compared in canonical form (case, port and trailing dot dropped, IDN as punycode, IPv6 in brackets); an entry that is not a host name, IP address or 0x address stops the server |
| `LEEWAY_ALLOWLIST_PARTIES` | `off` | New in 1.11. `on`: the allowlist (and an agent's own allowlist) also binds the addresses a spend pays or grants a right to, not only its counterparty: the x402 / MPP pay-to; in a simulated transaction every address traced receiving value (value a listed contract passes on included, so a protocol's internal contracts may need listing too), the recipient of a known bridge call and every spender granted a right; every spender of a permit the firewall decodes; an MCP gateway payee and the addresses beside it. On a swap on Leeway's own route, once the simulation shows the bought token (the native coin, a token of Leeway's built-in list for the chain, or a listed token) reaching the wallet at the quoted minimum, the sold token, up to the quoted amount in, may go to any address the route chose; any other outflow is bound, and every receiver is when that check fails. An off-list address is refused when value moves and parked when nothing moves; a priced payment within the micro allowance is exempt. `doctor` shows the setting in force (the anchored owner state). Any other value stops the server; a config file can turn it on, never off; turning it off after the first start is held until the owner confirms. [docs/POLICY.md](docs/POLICY.md#the-allowlist-and-the-parties-of-a-spend) |
| `LEEWAY_CONTRACT_ALLOWLIST` | (empty) | Contracts the agent may call with calldata without a human decision, still within every limit: `0xabc…` (every chain) or `base:0xabc…` (one chain), comma-separated. Allowances, operator rights and authority changes (ownership, admin, roles, upgrades, owners, modules, guards, also inside batch / Safe / smart-account `execute` wrappers and from the events they emit) always need a human. Flags after `#`: `base:0xabc…#account` marks a Safe or smart account, and selectors pin methods: `base:0xabc…#0xa9059cbb,0x095ea7b3` (only those methods sign without a human; join several flags with `+`, as in `#account+0xa9059cbb`). A Safe or smart account (marked, or detected on-chain through `getOwners()`, `entryPoint()`, `accountId()`, `owner()` = the agent or `getThreshold()`; probes that fail on a contract with code count as an account) signs without a human only decoded execution calls (`execute`, `executeBatch`, Safe `execTransaction`, ERC-7579, `multiSend` through a pinned MultiSendCallOnly …) and pinned methods; any other method on it needs a human, and so does any delegatecall except to Safe's MultiSendCallOnly (1.3.0, 1.4.1, 1.5.0), whose entries are checked one by one |
| `LEEWAY_STRICT_CONTRACT_CALLS` | `on` | Calldata to a contract that is not on `LEEWAY_CONTRACT_ALLOWLIST` needs a human, whatever its USD value. Automatic: plain native transfers, plain ERC-20 `transfer` on curated / verified tokens, genuine revokes proven on-chain (a live allowance or operator approval being removed), the route `execute_swap` builds (raw calldata to the router is not exempt). Also accepts `true` / `1` / `yes` and `false` / `0` / `no`. `off` restores the pre-0.7.4 behaviour: **unsafe**, any $0 call then passes as a micro-payment |
| `LEEWAY_REQUIRE_APPROVAL` | `true` | Ask for approval on every non-micro spend |
| `LEEWAY_NEW_RECIPIENT` | `off` | Preview, new in 1.3.0. `approve` parks and `deny` refuses a value transfer or x402 / MPP payment to a counterparty you never dealt with (not on the allowlist or in the counterparty budgets, never approved by you, not named by one of your grants, sessions or intent mandates), whatever its size, the micro-allowance included. Any other value stops the server; a config file can only make it stricter. [docs/SCREENING.md](docs/SCREENING.md#new-recipients-first-payments) |
| `LEEWAY_UNATTENDED` | `off` | New in 1.3.0. `deny`: nothing waits for a human; whatever the policy would park for an approval is refused at once, with the reason (benchmarks, headless agents, CI). It never turns a deny into anything else, and with it `LEEWAY_NEW_RECIPIENT=approve` reads as `deny`. Any other value stops the server; a config file can turn it on, never off |
| `LEEWAY_APPROVE_ALLOW` | (empty) | New in 1.3.0. Allowance pins, comma separated: `<chain>:<spender>:<token>:<max token units>`. A bounded ERC-20 `approve` of that token to that spender, up to the max, passes without a human; unlimited approvals, other spenders, Permit2, permits and NFT or operator rights still need one, and an approval to an address without code is refused. A malformed entry stops the server; a config file can only lower a pin the environment sets. [docs/SCREENING.md](docs/SCREENING.md#allowance-pins-leeway_approve_allow) |
| `LEEWAY_POLICY_FILE` | (empty) | [Policy as code](docs/POLICY.md): a `leeway.policy.json` of named rules applied last, which can only park or refuse more (never loosen). Environment only (`config.env` cannot set it); a missing or invalid file stops the server. Check it with `leeway-mcp policy check` |
| `LEEWAY_X402_INDEX` | (empty, off) | The [x402 Endpoint Facts](community/x402-index/README.md) index (facts about public endpoints, not ratings or endorsements; https URL or file): `x402_quote` / `x402_pay` show facts about the endpoint and its pay-to (uptime, price changes, pattern flags, pay-to age and payers; facts, not ratings), and `x402_index` rules in the policy file can test them. Preview since 1.5.0: facts the probes observed over time (`pay_to_seen_for_endpoint`, `pay_to_seen_for_host`, `price_over_max_pct`, `pay_to_changed_days`) for rules such as "park if the pay-to is not one the index saw for this endpoint" ([docs/X402_TRUST_INDEX.md](docs/X402_TRUST_INDEX.md)). An unavailable or stale index (including one older than an index already accepted from the same source) means unknown facts, which fail closed; but whoever serves the index can make those rules not fire, so use a source you trust and pin `LEEWAY_X402_INDEX_PUBKEY` (signed index). Environment only ([docs](docs/POLICY.md#x402-endpoint-facts-x402_index)) |
| `LEEWAY_X402_INDEX_PUBKEY` | (empty) | The x402 index publisher's Ed25519 public key (base64 SPKI, as `community/x402-index/sign.mjs --keygen` prints it). Set: the index needs a valid `index.json.sig` over its exact bytes, or every fact is unknown (`unverified`, fail closed); a set key that is not a valid Ed25519 key also makes every fact unknown. Environment only ([docs](docs/X402_TRUST_INDEX.md#the-index-file)) |
| `LEEWAY_EXECUTION_CHAINS` | `base-sepolia` | Chains where the agent may sign; mainnet is opt-in |
| `LEEWAY_RPC_<CHAIN>` | (unset: the built-in public RPC) | New in 1.3.0. Per-chain RPC override, e.g. `LEEWAY_RPC_BASE` or `LEEWAY_RPC_BASE_SEPOLIA` (a fork, a benchmark's RPC, a paid node): that chain reads, simulates, prices and sends through this `http(s)` URL only, with no fallback to the public RPC. The URL is never shown to the agent (`doctor` shows host and port). An invalid URL or an unknown chain name stops the server. Env only |
| `LEEWAY_EXECUTION` | `on` | `off` disables every signing tool (`false`, `0`, `no` also, since 0.7.4) |
| `LEEWAY_AGENT_KEY` / `LEEWAY_AGENT_KEY_FILE` | `~/.leeway-mcp/agent-key.json` | Agent key, or where it is stored |
| `LEEWAY_AGENT_KEY_STORE` | (empty: the key file) | `os`: the agent key lives in the OS keystore (Windows DPAPI, macOS Keychain, Linux Secret Service) instead of a plain file; `leeway-mcp key import --from-file <file> --delete-source` moves an existing key, `init-wallet` makes a new one there. Hygiene, not a boundary ([KEYSTORE.md](docs/KEYSTORE.md)) |
| `LEEWAY_ACCOUNT` | `eoa` | `smart`: ERC-4337 Coinbase Smart Wallet owned by the agent key |
| `LEEWAY_BUNDLER_URL` / `LEEWAY_PAYMASTER_URL` | Pimlico public / (empty) | Bundler and paymaster for smart mode (`{chainId}` placeholder) |
| `LEEWAY_TELEGRAM_BOT_TOKEN` / `LEEWAY_TELEGRAM_CHAT_ID` | (empty) | Telegram approvals with the simulation summary and Approve once / Approve + $X grant / Deny (x402: Approve + start a $X session instead of the grant); only that chat is accepted, and approve buttons are bound to the request they were sent for |
| `LEEWAY_APPROVAL_WEBHOOK` / `LEEWAY_APPROVAL_WEBHOOK_SECRET` | (empty) | POST every approval request (and radar alerts) as JSON to your own integration; it only notifies (no links, no secrets). With a secret: `X-Leeway-Signature` (body HMAC, as before) plus `X-Leeway-Timestamp`, `X-Leeway-Event-Id` and `X-Leeway-Signature-256: t=<ts>,v1=<HMAC(ts.body)>`. https and a public host only (SSRF guard). Env only |
| `LEEWAY_SLACK_WEBHOOK_URL`, or `LEEWAY_SLACK_BOT_TOKEN` + `LEEWAY_SLACK_CHANNEL` | (empty) | Slack approvals (incoming webhook or `chat.postMessage`), decided with decision links (since 0.9). Env only |
| `LEEWAY_DISCORD_WEBHOOK_URL` | (empty) | Discord approvals (channel webhook, mentions and embeds off), decided with decision links (since 0.9). Env only |
| `LEEWAY_SMTP_HOST` / `_PORT` / `_SECURITY` / `_USER` / `_PASS`, `LEEWAY_EMAIL_FROM` / `LEEWAY_EMAIL_TO` | (empty) / `587` / `starttls` | Email approvals over SMTP (built in) with decision links (since 0.9). `starttls` is enforced when chosen; a login is never sent without TLS to a remote host. Env only |
| `LEEWAY_DECISION_BASE_URL` / `LEEWAY_DECISION_SECRET_FILE` | (empty) / `~/.leeway-mcp/decision-link.key` | Where decision links point, and the secret that signs them (`leeway-mcp decision-secret init`, keep it out of the agent's reach). Env only |
| `LEEWAY_DECISION_PORT` / `LEEWAY_DECISION_HOST` / `LEEWAY_DECISION_LINK_TTL_MIN` | (empty) / `127.0.0.1` / `15` | Serve `/decide` from the stdio server (or run `leeway-mcp decisions`); link lifetime, at most 60, a config file can only lower it |
| `LEEWAY_WEBHOOK_ALLOW_LOOPBACK` | off | Allow webhook URLs on this machine (and plain http to them): tests and local relays only. Env only |
| `LEEWAY_APPROVALS` / `LEEWAY_APPROVAL_TTL_MIN` / `LEEWAY_APPROVAL_USE_MIN` | `~/.leeway-mcp/approvals.json` / `15` / `15` | Approval store, lifetime of an undecided request (at most 1440), and how long an approved one stays usable (at most 60) |
| `LEEWAY_IDEMPOTENCY` | `idempotency/` next to the approvals store | Folder of recorded outcomes of signing calls made with an `idempotency_key` (or `X-Leeway-Idempotency-Key` at the firewall), one 0600 file per key, per agent: the same key again replays the outcome instead of running twice; an unreadable record refuses its key (since 1.0.1) |
| `LEEWAY_OWNER_KEY_FILE` / `LEEWAY_OWNER_PUBKEY` | `~/.leeway-mcp/owner-key.json` / (empty) | Owner approval key (`leeway-mcp owner-key init`); the public key env var pins it |
| `LEEWAY_UNKEYED_OWNER` | (unset) | Since 1.3.0, without an owner key, approve, grant, session start and the other owner actions are refused. `agent-can-approve` (the only accepted value) lets them run unsigned again: anything running as your OS user, including the agent, can then approve and grant. For throwaway demos only; every start warns. Env only |
| `LEEWAY_PASSKEY` / `LEEWAY_PASSKEYS` | `off` / `~/.leeway-mcp/passkeys.json` | Preview, new in 1.3.0. `preview` offers *Approve once with a passkey* on decision links (`leeway-mcp passkey add` / `list` / `revoke`; with an owner key, enrolling needs the owner passphrase). Needs decision links with an `https://` domain or `http://localhost` base URL. Env only. [docs/APPROVAL_CHANNELS.md](docs/APPROVAL_CHANNELS.md#passkey-approvals-preview) |
| `LEEWAY_ELICIT` | `off` | Preview, new in 1.3.0. `preview`: a parked spend asks your MCP client (stdio server) to open your own decision page; accepting the prompt approves nothing, only your owner passphrase on that page does. Needs an owner key whose file is on the server and decision links. Any other value stops the server. Env only. [design note](docs/design/elicitation-approvals.md) |
| `LEEWAY_MCP_APPS` | `off` | Approval cards in MCP Apps hosts. `on`: the read-only card (preview since 1.0.0). `preview` (1.5.0): the card of a pending approval also opens your own decision page, where only your owner passphrase approves; needs an owner key whose file is on the server and decision links. Tested against the SDK, not yet in Claude or ChatGPT. Any other value stops the server. Env only. [design note](docs/design/mcp-apps-cards.md) |
| `LEEWAY_LEDGER_LOG` | `~/.leeway-mcp/ledger.jsonl` | Append-only, hash-chained spend ledger (one JSON line per spend) |
| `LEEWAY_LEDGER_ROTATE_MB` | `0` (off) | Opt-in, at least `1` (a value below 1 MB is ignored with a warning). When the active ledger file reaches this size, it is sealed into `ledger.segments/` and a new `ledger.jsonl` continues the same hash chain (`leeway-mcp ledger rotate` does it at once). Versions without rotation refuse spending on a rotated ledger; `leeway-mcp ledger join` writes it back as one file. [docs/LEDGER-SCALE.md](docs/LEDGER-SCALE.md) |
| `LEEWAY_LEDGER_VERIFY_THREADS` | `0` (off) | Opt-in. Worker threads (`1` to `16`, or `auto`) that check entry hashes when a large ledger is read at start; the chain checks stay on the main thread. [docs/LEDGER-SCALE.md](docs/LEDGER-SCALE.md) |
| `LEEWAY_LEDGER` | `~/.leeway-mcp/ledger.json` | Pre-0.6 daily ledger: today's entries are imported once into an empty log. If set, the log defaults to the same folder |
| `LEEWAY_GRANTS` | `grants.json` next to the ledger log | Spend grant store (in-flight reservations: `ledger.claims.json` next to the ledger log) |
| `LEEWAY_GRANT_MAX_HOURS` | `24` | Longest grant the owner can create (at most 720) |
| `LEEWAY_GRANT_MAX_USD` | daily limit | Largest grant total (never above the hard cap) |
| `LEEWAY_SESSIONS` | `sessions.json` next to the ledger log | x402 budget session store (budgets capped by `LEEWAY_GRANT_MAX_USD`) |
| `LEEWAY_INTENTS` | `intents.json` next to the ledger log | Intent requests and mandates (see [docs/INTENTS.md](docs/INTENTS.md)) |
| `LEEWAY_INTENT_MAX_HOURS` | `24` | Longest intent mandate validity (at most 720) |
| `LEEWAY_INTENT_MAX_USD` | daily limit | Largest total one intent mandate may cover (never above the hard cap) |
| `LEEWAY_INTENT_DAILY_CAP_USD` | daily limit | Everything intent mandates cover in one UTC day, all mandates together (tighten-only in the config file) |
| `LEEWAY_SESSION_MAX_HOURS` | `24` | Longest budget session the owner can start (at most 720) |
| `LEEWAY_SESSION_DAILY_CAP_USD` | daily limit | Most that all budget sessions together may spend per UTC day |
| `LEEWAY_X402_ALLOW_LOOPBACK` | off | New in 1.4.0. `on` lets `x402_quote` and `x402_pay` (and MPP charges) reach a merchant on this machine (127.x, ::1, localhost; plain http included): local testing and mock merchants only. Without it merchants are public https only; private and link-local networks are refused either way. Environment only (a config file cannot set it). **Risk:** with it on, the agent can make Leeway read any plain-http service on this machine (a local API, a database console, a dev server) and see the answer; use it only on a development machine with no other local services. The agent's refusal text does not name this setting. |
| `LEEWAY_SESSION_HTTP_LOOPBACK` | `off` | `on` lets sessions cover plain `http://` merchants on localhost / 127.x (local development only) |
| `LEEWAY_SESSION_TEMPLATES` | (empty) | Extra session templates: `name=budget/perPayment/hours[/maxPayments][@merchant\|merchant]`, comma-separated. Built in: `data-apis` ($1/day, $0.05 per call), `research` ($5/day, $0.25 per call). An invalid entry stops the server |
| `LEEWAY_TELEGRAM_SESSION_USD` / `LEEWAY_TELEGRAM_SESSION_HOURS` | `2` / `4` | Budget and duration of *Approve + start a $X session* in Telegram (per-payment cap: the approved request's price) |
| `LEEWAY_TELEGRAM_DIGEST` | `off` | `weekly`: one summary of the verified ledger a week in the Telegram owner chat (spent vs limits, held, refused, STOPs, radar, ledger status). `leeway-mcp digest preview` prints it. [docs/DIGEST.md](docs/DIGEST.md) |
| `LEEWAY_TELEGRAM_DIGEST_DAY` / `LEEWAY_TELEGRAM_DIGEST_UTC_HOUR` | `mon` / `9` | When the weekly digest is sent (UTC); it covers the 7 whole UTC days before |
| `LEEWAY_MINIAPP_URL` | (empty) | The weekly digest's *Open in app* button: a `https://t.me/<bot>/<app>` link (any chat) or the web app's https URL (private chats). Env-only |
| `LEEWAY_EQ_PARITY_BAND_PCT` | `0.5` | Parity Guard band |
| `LEEWAY_EQ_MAX_TRADE_USD` / `LEEWAY_EQ_MAX_POSITION_USD` / `LEEWAY_EQ_MARKET_HOURS_ONLY` | `100` / `500` / `true` | Equity guardrails |
| `LEEWAY_EQ_FEED_MAX_AGE_S` | feed heartbeat (86400) | Robinhood Chain tokens: max Chainlink feed age; can only tighten the heartbeat |
| `LEEWAY_OTEL_ENDPOINT` / `LEEWAY_OTEL_HEADERS` / `LEEWAY_OTEL_INCLUDE_MEMO` | (unset: off) / (empty) / off | Added in 1.2.0 (on npm since 1.4.0): your own OTLP/HTTP collector for decision spans and counters, its headers, and whether ledger memo text is included. Environment only: a config file cannot set them. See [docs/OTEL.md](docs/OTEL.md) |
| `LEEWAY_MPP` | `off` | `preview`: `x402_pay` also pays MPP `charge` challenges (Stripe / Tempo Machine Payments Protocol) in pinned Circle USDC through the same gate; see [docs/MPP.md](docs/MPP.md). Read from the client config env only: a config file can only set it to `off`; any other value stops the server |
| `LEEWAY_CIRCLE` | `off` | Preview, since 1.9.0. `preview`: the Arc chains, Circle Gateway nanopayments in `x402_pay` and `LEEWAY_SIGNER=circle`; see [docs/integrations/CIRCLE.md](docs/integrations/CIRCLE.md). Read from the client config env only: a config file can only set it to `off` |
| `LEEWAY_PAID_MCP` / `LEEWAY_PAID_MCP_LOCAL` | `off` / `off` | Preview, new in 1.3.0. `preview` adds the tool `x402_mcp_pay` (37 tools): Leeway pays x402-priced MCP tool calls through `x402_pay`'s gate (limits, approvals, screening, the ledger) and pins each server's pay-to and prices. `LEEWAY_PAID_MCP_LOCAL=on` lets `server_url` name this machine or a private network (cloud metadata addresses stay refused). Any other value stops the server; a config file can only turn them off. [design note](docs/design/paid-mcp-tools.md) |
| `LEEWAY_X402_CLIENT` / `LEEWAY_X402_CLIENT_TOKEN` | `off` / (empty) | Preview, new in 1.11. `preview` adds the tools `x402_authorize` and `x402_authorize_outcome` to the `payments` and `full` profiles (38 tools by default, 34 with `payments`; `readonly` is unchanged): Leeway pays for a request the agent's own HTTP client makes (`@x402/fetch`, `@x402/axios`, through the `packages/x402-guard` hook) through `x402_pay`'s gate and returns the payment header instead of sending the request. Every payment from code asks the owner unless a policy-file `allow` rule names `via: sdk` and the merchant, and its host must be in `LEEWAY_X402_POST_HOSTS`. A config file can only turn it off; another value is a configuration error and counts as off. `LEEWAY_X402_CLIENT_TOKEN` (environment only, single-agent mode): the hook's own token, 16+ characters and not the agent or admin token, which reaches only those two tools and `approval_status`; the server refuses to start when it breaks these rules or is set with the preview off ([docs/PAY-FROM-CODE.md](docs/PAY-FROM-CODE.md)) |
| `LEEWAY_AGENT_SELF_STOP` | (unset) | New in 1.9.0, MCP client config env only. `1` adds the tool `stop_spending` to every profile (37 tools in the default profile; 36 without the flag): an agent that suspects a prompt injection stops its own spending, the same stop as `leeway-mcp stop`, and only you resume; see [docs/AGENT_SELF_STOP.md](docs/AGENT_SELF_STOP.md) |
| `LEEWAY_BREAKER` | `off` | New in 1.9.0. `on`: Leeway pulls the stop switch by itself when money leaves fast, payments keep failing, new payees pile up or the agent keeps being refused, and tells you; only you resume. Any other value than `on` or `off` is a configuration error: the server refuses to start (fails closed); see [docs/BREAKER.md](docs/BREAKER.md) |
| `LEEWAY_ALLOWANCE_ALERTS` | `off` | New in 1.9.0. `on`: when a new risky token allowance from the agent wallet appears on chain, the Telegram owner chat gets an alert with a one-tap Revoke card; it only reports, nothing is blocked; see [docs/ALLOWANCES.md](docs/ALLOWANCES.md) |
| `LEEWAY_ONCHAIN_LIMITS` | `off` | `spend-permissions`: on-chain limits (0.8, opt-in, end-to-end test pending; adds `onchain_limits` to every profile and `revoke_onchain_permission` to `payments` / `full`); see [docs/ONCHAIN_LIMITS.md](docs/ONCHAIN_LIMITS.md). The on-chain limit settings are read from the client config env only: an untrusted config file can only set `LEEWAY_SP_FALLBACK=block` or a lower `LEEWAY_SP_DAYS` |
| `LEEWAY_SP_ACCOUNT` / `LEEWAY_SP_CHAIN` / `LEEWAY_SP_PERIOD` / `LEEWAY_SP_DAYS` / `LEEWAY_SP_RENEW_HOURS` / `LEEWAY_SP_FALLBACK` | (empty) / `base-sepolia` / `86400` / `7` / `48` / `approval` | On-chain limits: your smart wallet, chain, period, term, renewal reminder, and what happens to spends the permission does not cover (`approval` or `block`) |
| `LEEWAY_SP_PERMIT_URL` / `LEEWAY_SP_RPC` / `LEEWAY_SP_FILE` | `https://leeway.icu/permit.html` / public node / `~/.leeway-mcp/spend-permission.json` | Signing page, RPC for permission reads, permission store |
| `LEEWAY_SP_ALLOW_EOA` | (empty) | On-chain limits need `LEEWAY_ACCOUNT=smart` (atomic pull + payment); `1` allows EOA mode (two transactions, not atomic) |
| `LEEWAY_VERIFIED_DIR` | `~/.leeway-mcp/verified` | Leeway Verified: where issued statements and the key document are kept, one statement file per agent (environment only) |
| `LEEWAY_VERIFIED_ISSUER_KEY_FILE` | `<LEEWAY_VERIFIED_DIR>/issuer-key.json` | Leeway Verified: the issuer key that signs attestations (created by `verified issuer init`; environment only) |
| `LEEWAY_PASSPORT_DIR` | `~/.leeway-mcp/passport` | Agent Passport: where issued passports are kept, one file per agent (environment only) |
| `LEEWAY_PASSPORT_HEADER` | `off` | `on` adds `X-Leeway-Passport` (the stored passport) to paid x402 requests, only while it verifies; merchants then see the wallets and limits on it ([docs/PASSPORT.md](docs/PASSPORT.md); environment only) |
| `LEEWAY_PROXY_UPSTREAM` / `LEEWAY_PROXY_PORT` / `LEEWAY_PROXY_HOST` / `LEEWAY_PROXY_CHAIN` | (none) / `8545` / `127.0.0.1` / from the upstream | Leeway Firewall (`leeway-mcp proxy`): the real RPC URL (environment only), listen port, bind address (non-loopback needs a token), expected chain (`--upstream` / `--port` / `--host` / `--chain` override) |
| `LEEWAY_PROXY_TOKEN` / `LEEWAY_PROXY_CLIENT_TOKENS` / `LEEWAY_PROXY_ALLOWED_ORIGINS` | (empty) | Firewall client tokens: shared, and per client as `name=token,…` (16+ chars each, environment only); browser origins allowed to call it |
| `LEEWAY_PROXY_PERSONAL_SIGN` / `LEEWAY_PROXY_TYPED_DATA` | `approve` / `approve` | Firewall: `personal_sign`, and typed data it cannot decode, need a human (`approve`) or are refused (`refuse`); a config file can only move them to `refuse` |
| `LEEWAY_PROXY_AUTH_MAX_SECONDS` | `3600` | Firewall: an EIP-3009 transfer authorization valid for longer than this (seconds from now), or post-dated, needs a human; a config file can only lower it |
| `LEEWAY_UPSTREAMS_FILE` | `~/.leeway-mcp/upstreams.json` | MCP spend firewall (`leeway-mcp gateway`, preview, since 1.9.0): the upstream MCP servers and their tool mappings (environment only; entries signed with the owner key). [docs/SPEND_FIREWALL.md](docs/SPEND_FIREWALL.md) |
| `LEEWAY_MANDATES` / `LEEWAY_MANDATES_FILE` | `off` / `mandates.json` next to the intents store | Portable owner-signed mandates (preview, since 1.9.0). `preview` lets registered mandates cover payments and adds the read-only tool `list_mandates`. Read from the client config env only: a config file can only set `off`. [docs/specs/leeway-mandate-v1.md](docs/specs/leeway-mandate-v1.md) |
| `LEEWAY_RESERVATION_TTL_SECONDS` | `900` | Ledger reservations for authorized maximums (since 1.9.0): how long an unsettled x402 `upto` or MPP reservation is held. A config file can raise it, not lower it. Part of the anchored owner settings: lowering it after the first start is held until the owner confirms. [design note](docs/design/authorized-max-budget.md) |
| `LEEWAY_HTTP_TOKEN` / `LEEWAY_ADMIN_TOKEN` / `LEEWAY_HTTP_HOST` / `PORT` | (empty) / (empty) / `127.0.0.1` / `3333` | HTTP mode: agent token (16+ chars, required), owner token for approvals and the dashboard, bind address, port (`--host` / `--port` override) |
| `LEEWAY_HTTP_ALLOWED_ORIGINS` | (empty) | New in 1.11, HTTP mode, environment only (a config file cannot set it). `/mcp` refuses (403) a request that carries an `Origin` header (a web page) unless that exact origin is in this comma-separated list, preview on or off. There is no default list, and Leeway sends no CORS headers. The first refusal is logged once to stderr with the setting to use ([docs/PAY-FROM-CODE.md](docs/PAY-FROM-CODE.md#remote-mode-the-app-never-holds-the-key)) |
| `LEEWAY_HTTP_ALLOWED_HOSTS` | (empty) | New in 1.11, HTTP mode, environment only. On a loopback bind (`127.0.0.1`, `127.1`, `localhost`, `::1`), `/mcp` refuses (403) a request whose `Host` header does not name this machine (`localhost`, `127.x`, `[::1]` and the usual hosts-file aliases, on the server's port), so a DNS-rebinding page cannot reach it; this comma-separated list (`host`, `host:port` or `[v6]:port`; an entry with a port matches that port only) replaces those names. Bound to `0.0.0.0` or `::` (Docker) there is no Host check unless it is set ([docs/ISOLATION.md](docs/ISOLATION.md)). Behind a reverse proxy or a tunnel that passes its public name, list that name ([docs/PAY-FROM-CODE.md](docs/PAY-FROM-CODE.md#behind-a-reverse-proxy-or-a-tunnel)) |

In the Docker image, every state path points into the `/data` volume (`/data/agent-key.json`, `/data/approvals.json`, `/data/ledger.jsonl`, `/data/grants.json`, `/data/sessions.json`, `/data/intents.json`, `/data/decision-link.key`), `LEEWAY_OWNER_KEY_FILE` is `/run/leeway-owner/owner-key.json` (mounted only into the on-demand owner container) and `LEEWAY_HTTP_HOST` is `0.0.0.0` inside the container; the compose file publishes 3333 (and 8545 for the firewall) on `127.0.0.1` only. Put the rest in an env file with mode 600 that the agent cannot read or edit, not in the MCP client config. See [docs/ISOLATION.md](docs/ISOLATION.md).
</details>

## Leeway Guard

The same simulation engine, in front of your own wallet. It intercepts `eth_sendTransaction`, `eth_signTypedData` (Permit, Permit2), `personal_sign` and Sign-In with Ethereum on any site, and shows a verdict before your wallet opens. Right-click any `0x` address for a token risk score. Local, no account, no telemetry.

**Install:** [Chrome Web Store](https://chromewebstore.google.com/detail/leeway-guard/mncjmdkjmljpanbjlagocncjbcagilon) (Chrome, Brave) · [Firefox Add-ons](https://addons.mozilla.org/en-US/firefox/addon/leeway-guard/). Ready-made packages are also on the [latest release](https://github.com/Leeway-mcp/Leeway-mcp/releases/latest).

**From source:** Chrome / Brave → `chrome://extensions` → Developer mode → *Load unpacked* → the unzipped folder (or `extension/`). Firefox → `about:debugging` → *Load Temporary Add-on* → `extension/manifest.json`. Details: [extension/README.md](extension/README.md).

## Security

- **Report a vulnerability privately:** [SECURITY.md](SECURITY.md) (GitHub private vulnerability reporting; the security@leeway.icu mailbox is not confirmed working, so do not send details by email). Please do not open public issues for security problems. Valid reports are eligible for [Break Leeway](https://leeway.icu/break-leeway.html), our bug bounty.
- **What Leeway protects, how, and its known limits:** [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md). By default the limits are enforced by the server; 0.8 (opt-in, end-to-end test pending) adds an on-chain daily cap through Coinbase Spend Permissions, with the residual risk described in L1.
- **Supply chain:** actions pinned by commit SHA, Dependabot and [OpenSSF Scorecard](https://scorecard.dev/viewer/?uri=github.com/Leeway-mcp/Leeway-mcp). `leeway-mcp` is published to npm by the owner (2FA); the release workflow publishes to the MCP Registry over GitHub OIDC from one job with a fixed step list, and a repository test allows OIDC tokens only in listed jobs.
- The team never asks for seed phrases or private keys and never DMs first.

## Roadmap

| Phase | | Status |
|---|---|---|
| 1 · Genesis | MCP server, market and wallet tools | ✅ shipped |
| 2 · Guardrails | Policy engine, risk scanner, simulation, guarded swaps, docs and playground | ✅ shipped |
| 3 · Wallets & Payments | Agent wallet, x402 settlement, Telegram / CLI / webhook approvals, HTTP transport, ERC-4337 smart accounts, Leeway Guard | 🟡 in progress: audit #1 (on-chain spend limits: in the package since 0.9.0, opt-in) |
| 4 · Equity Rails | Tokenized stock quotes, Parity Guard, market hours, equity guardrails | 🟡 in progress: corporate actions, sector caps |
| 5 · Token | $LEEWAY live on Pons (Robinhood Chain), Dec 2026 | ✅ live · next: audit #2 |
| 6 · Gateway Network | Hosted MCP gateways, Solana | planned |
| 7 · Agent Economy | Agent-to-agent marketplace, SDKs | vision |

## Security notice

Upgrade to the latest release (0.7.5 or later). 0.7.4 and 0.7.5 fix issues reported by a researcher and found by our internal red team, in particular in smart account mode (`LEEWAY_ACCOUNT=smart`) and when a Safe or smart account is listed in `LEEWAY_CONTRACT_ALLOWLIST`. Details are published in the [security advisories](https://github.com/Leeway-mcp/Leeway-mcp/security/advisories). Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Repository

```
server/      Leeway MCP: the MCP server (Node ≥ 18, ESM, no build step)
extension/   Leeway Guard: browser extension (Manifest V3; Chrome, Firefox)
site/        Landing, docs, The Agent Sea and privacy policy (static, deployed to GitHub Pages)
store/       Extension store listing kit
docs/        Brand kit and social assets
```

The guard core (`server/src/onchain.js`) is isomorphic: the landing playground and the extension run generated copies of the same file, and `npm test` fails if they drift.

## Maintainers

Releases go branch → pull request → CI → merge → tag `vX.Y.Z` → [`npm-publish.yml`](.github/workflows/npm-publish.yml), which runs the full test suite and can stage `leeway-mcp` with npm trusted publishing (OIDC, no token) and npm provenance, live after the owner's npm 2FA approval ([docs/ops/TRUSTED-PUBLISHING.md](docs/ops/TRUSTED-PUBLISHING.md); off until the owner switches it on: today the owner publishes by hand with 2FA; it never runs on ordinary pushes). Secrets, branch protection and the security settings to enable are in [docs/MAINTAINERS.md](docs/MAINTAINERS.md).

## Community

- **X:** [@Leewayicu](https://x.com/Leewayicu)
- **Telegram bot:** [@LeewayProBot](https://t.me/LeewayProBot), the only official Leeway bot (Crew Pass and Wallet Watch). It never DMs first and never asks for a seed phrase, a private key, a token transfer or an approval.
- **Telegram:** [t.me/leewaymcp](https://t.me/leewaymcp)
- **Contributing:** see [CONTRIBUTING.md](CONTRIBUTING.md). Good first issues are labelled.

## License

[MIT](LICENSE). Not financial advice. Leeway reduces risk but cannot remove it: always read what you sign. $LEEWAY trades on [Pons](https://ponsfamily.com/launchpad/0x5be29ba60b02e87e50c50b7a75b28cba204ab986) (Robinhood Chain); the only official contract is `0x5be29ba60b02e87e50c50b7a75b28cba204ab986`.
