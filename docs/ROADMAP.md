# Leeway engineering roadmap

Leeway is **a guardrail layer for AI agents that spend money, separate from the wallet it guards**. Every spend is simulated first, checked against limits that live in code, approved by a human where the policy says so, and written to a ledger anyone can verify. It sits on top of a wallet instead of replacing it: it signs with its own agent key, and since 0.9 it also guards spends signed by the wallet you already use, through Leeway Firewall in front of any wallet and, as a preview, through pluggable signers (Privy, Turnkey, Safe). On-chain limits through Coinbase Spend Permissions (0.8) are in the package as an opt-in.

Two products share one engine: **Leeway MCP** (the MCP server) and **Leeway Guard** (a browser extension that shows what a transaction or signature really does). The direction does not change: the agent gets more autonomy only when the owner gets more control and better proof.

Status keys: ✅ shipped · 🔨 in progress · 🧭 planned

Last updated 2027-01-01. This page gives order, not dates: "Now" is being built, "Next" follows it, "After" comes after that. Nothing below has a promised ship date. Only what is on npm is called shipped: today that is Leeway MCP 1.14.0 (1.14.0 carried everything built as 1.10.0, 1.11.0, 1.12.0 and 1.13.0, which were not published on npm separately; 1.9.0 carried everything prepared for 1.6.0, 1.7.0 and 1.8.0, which were not published on npm separately; 1.5.1 carried everything prepared for 1.5.0, which was not published on npm; 1.4.0 carried everything prepared for 1.1.0, 1.2.0 and 1.3.0, which were not published on npm separately). 1.10.0 to 1.13.0 were never published on npm; everything labelled with them ships first in 1.14.0.

The [$LEEWAY token track](#leeway-token-track) and what we will [not do](#not-doing) with the token are at the end.

## Where we are

| Area | State |
|---|---|
| Leeway MCP | 1.14.0 live on npm (`npx -y leeway-mcp`), published 2027-01-01: release notes [v1.14.0](releases/v1.14.0.md), for teams that run a trading or DeFi bot: trading limits enforced outside the bot, a sidecar that keeps the wallet key out of its reach (preview), four offline attack demos (`try --scenario`) and the Firewall in front of Coinbase AgentKit and viem/ethers bots, with the work built as 1.10.0 to 1.13.0. 1.9.1 (published 2026-12-25, [v1.9.1](releases/v1.9.1.md)): the remaining low-rated Break Leeway Round 1 fixes, one exit-code rule and `<command> --help` on top of 1.9.0. 1.9.0 (published 2026-12-24, [v1.9.0](releases/v1.9.0.md)) was the first npm release with the 1.6.0, 1.7.0 and 1.8.0 work ([v1.8.0](releases/v1.8.0.md)). From 1.9.0: the owner-first setup (`leeway-mcp setup`), the stop switch (`leeway-mcp stop`) and `leeway-mcp watch`, the allowance watchdog; off by default or opt-in: the agent self-stop tool, the circuit breaker, allowance alerts, the agent key in the OS keystore and `leeway-mcp isolate`. Also from 1.9.0, as previews off by default and not yet through a dedicated red-team pass: the MCP spend firewall (`leeway-mcp gateway`) with four wallet presets (none tried against its live server yet) and a daily spend report across upstreams, Circle Gateway nanopayments on Arc (a live testnet run passed), portable owner-signed mandates and ledger head anchors, merchant statements and the MCP Apps card set; without a flag, authorized maximums held as ledger reservations until they settle. 1.5.3 (published 2026-12-21, [v1.5.3](releases/v1.5.3.md)): an approval request after a budget session shows what the session already bought, a bundled malicious-address list flags payees offline next to the OFAC list, `LEEWAY_MICRO_DAILY_USD` caps what the policy lets through without a human per UTC day ($5 by default without an owner key), a removed owner key cannot be confirmed from Telegram, and a custom ledger path says at every start that rewind protection is off. 1.5.2 (published 2026-12-16, [v1.5.2](releases/v1.5.2.md)): the owner settings (owner key, Telegram owner chat, limits, lists) are anchored at the first start, looser settings are held until the anchored owner key or Telegram owner chat confirms them, the owner state is checked against the ledger, `owner-state reset` is loud until accepted, owner key rotation is held, and the ledger head is pinned in the Telegram owner chat; defense in depth against an agent running as the server's OS user, not a boundary ([AGENT_PROOF.md](AGENT_PROOF.md)). 1.5.1 (published 2026-12-15, [v1.5.1](releases/v1.5.1.md)): 1.5.0 was not published on npm and is in 1.5.1, with four follow-up fixes (approval records completed from the ledger, `ledger verify` reports a lagging head marker, a stricter `/attest`). From 1.5.0: ledger export v2 (NDJSON, four more columns, exact totals) with a signed export manifest checked by `leeway-mcp ledger verify-export`, pinned screening lists (`LEEWAY_SANCTIONS_FILE_SHA256`, `LEEWAY_SANCTIONS_ON_ERROR`), approvals that survive a failed write, a leaner ledger cache, merchant guard follow-ups; previews, off by default: x402 Trust Index facts, a decision page from the MCP Apps approval card (tested against the SDK, not yet in Claude or ChatGPT), owner-signed passkey revocations. 1.4.0 (published 2026-12-12, [v1.4.0](releases/v1.4.0.md)) was the first npm release after 1.0.4; 1.1.0, 1.2.0 and 1.3.0 were not published on npm separately and are in it. Without an owner key, owner actions are refused (since 1.3.0). From 1.4.0: starter projects (`leeway-mcp new`, four testnet templates), budget sessions offered by `init` and proposed by `session suggest`, `scan --repo` with SARIF and the "Leeway scan" GitHub Action, `scan --suggest`; from 1.3.0: `leeway-mcp scan`, incident replay, new-recipient guards (preview), the policy check action; from 1.2.0: the policy playground, `leeway-mcp try`, OpenTelemetry export (opt-in); from 1.1.0: policy file version 2, look-alike recipients, ten policy templates, Mastra and ADK adapters; from 1.0.4: allowlist and limit fixes ([v1.0.4](releases/v1.0.4.md)); from 1.0.3: x402 schemes Leeway does not pay and EIP-7702 delegation signatures refused before anything is signed, a ledger that fails verification or went backwards stops spending; from 1.0.2: grants and budget sessions for a distributed team in preview, signed `/team` requests v2, hex input bounds, MPP replay fixes; from 1.0.1: idempotency keys on every signing path (MCP tools and the Firewall), used by the adapters, which ask Leeway again under the same key after an "outcome unknown"; Python examples (OpenAI Agents SDK, LangChain); 1.0.0's framework adapters (Vercel AI SDK, OpenAI Agents SDK, LangChain, Coinbase AgentKit), ledger export, recipient screening on by default, the team version and Leeway Verified out of preview, a Claude Code plugin, x402 Endpoint Facts (MVP), the Parity Guard demo, the Docker image workflow (no image published yet: build it from the checkout), 36 tools; previews, off by default: approval cards in MCP Apps hosts, MPP payments (e2e against a local reference server done, live run pending), pluggable signers (the Zodiac Roles signer since 1.0.1, tested against a mocked modifier only); 0.8 on-chain limits as an opt-in, e2e on a Base Sepolia fork done, live testnet run pending. Everything 0.9 shipped (Leeway Firewall, intent mandates, policy as code with replay, multi-agent budgets, spend radar, Slack / Discord / email approvals, x402 v2 `upto`) stays |
| Distribution | Listed in the official MCP Registry as `io.github.Leeway-mcp/leeway-mcp` (1.5.2 is the latest there, published 2026-12-16; first listed with 1.4.0 on 2026-12-13) and on Glama. Not yet in awesome-mcp-servers or other curated lists |
| Leeway Guard | 0.4.2 in the Chrome Web Store and Firefox Add-ons (both list 0.4.2, checked 2026-12-19): Uniswap Universal Router transactions step by step, Permit2 signatures in plain words, EIP-7702 delegations held for a verdict, on top of 0.4.1: inner calls of Multicall3 and Safe transactions checked one by one, revoke rows only when the simulation confirms them, on top of 0.4.0's sanctions screening and "Guarded by Leeway" badge check ([distribution/GUARD-STORES.md](distribution/GUARD-STORES.md)) |
| Trust baseline | Private vulnerability reporting, a standing bug bounty policy ([BUG_BOUNTY.md](BUG_BOUNTY.md)), a public threat model, an OWASP MCP Top 10 mapping, OpenSSF Scorecard, CodeQL scanning, a staged npm publishing flow with provenance (ready, switched on by the owner; releases so far were published by hand), Dependabot, a public weekly metrics page (real numbers from public sources only). No external audit yet |
| $LEEWAY community tools | Live burn ledger, hardened payout runner for contest, season and bounty prizes, provably fair contest draw. No holder rewards, no staking, no points for holding. Leeway Crew Pass (access for holders, no lockups, nothing paid out) is live, in beta. Kept separate from the developer product: MCP and Guard never require the token |

## Shipped ✅

### Earlier releases: 0.1 to 0.5 ✅

The first phases on the [homepage roadmap](https://leeway.icu/#roadmap) (Genesis, Guardrails, the start of Wallets & Payments and Equity Rails). Details in the [CHANGELOG](../CHANGELOG.md).

| Release | What | Status |
|---|---|---|
| 0.1 | MCP server on stdio, MIT licensed; market and wallet tools on 7 EVM chains; zero-key setup on free public data; policy engine with a persistent ledger; token risk scanner and address reputation; x402 payment quotes | ✅ |
| 0.2 | Guarded swap quotes (DEX aggregator) with risk and policy checks; pre-sign transaction simulation | ✅ |
| 0.3 | Agent wallet with policy-gated execution (testnet first); x402 settlement in USDC (v1 and v2); human approvals via Telegram, CLI and an owner-only HTTP endpoint; Streamable HTTP transport | ✅ |
| 0.3.1 | ERC-20 sells with exact allowances; approval webhooks (email through Zapier, Make, n8n, Resend) | ✅ |
| 0.4 | Equity Rails, read only: tokenized stock quotes (xStocks and Ondo for TSLA, AAPL, NVDA, SPY), Parity Guard, market hours (NYSE calendar) | ✅ |
| 0.5 | ERC-4337 smart accounts (atomic approve + swap, optional sponsored gas); equity guardrails: trade and position caps, 1:1 tokens only, no leverage | ✅ |
| Site and package | Docs, live playground and policy simulator on leeway.icu; npm package live (`npx -y leeway-mcp`) | ✅ |
| Leeway Guard | Browser extension live on Chrome and Firefox | ✅ |

### 0.6 · Control & Proof ✅

| Area | What | Status |
|---|---|---|
| Policy v2 | Velocity limits (`LEEWAY_MAX_TX_PER_HOUR`, `LEEWAY_MAX_MICRO_PER_HOUR`); per-counterparty daily budgets (`LEEWAY_COUNTERPARTY_LIMITS`) | ✅ |
| Proof ledger | Append-only JSONL, SHA-256 hash chain, 30-day history, `verify_ledger`, cross-process lock | ✅ |
| Allowance hygiene | `list_allowances` (REVOKE / REVIEW / OK), `revoke_allowance` through the normal execution gate | ✅ |
| Guard 0.2 | Address-poisoning detector (look-alike recipients), local recipient memory | ✅ |

### 0.7 · Delegation ✅

Goal: fewer taps for the owner without giving up control.

| Area | What | Status |
|---|---|---|
| Budget sessions (spend grants) | The owner approves once "up to $X to counterparty Y for N hours"; matching spends pass without a new prompt, everything else still asks. Sessions never override a deny, never cover tokenized-stock buys or token allowances, are revocable and recorded in the ledger. In the code and CLI they are called *grants* (`leeway-mcp grant`, `list_grants`) | ✅ |
| Approval cards in Telegram | The approval message carries the simulation summary (what leaves, what arrives, risk) and offers Approve once / Approve + 1h session / Deny | ✅ |
| Ledger performance | Evaluation keeps an in-memory index and reads only what was appended since the last call | ✅ |
| Owner console | `leeway-mcp doctor` (config, RPC, approval channel, ledger integrity) and a read-only local dashboard on the HTTP transport, protected by the owner token | ✅ |

### 0.7.1 · Fixes ✅ (published in 0.7.2)

| Area | What | Status |
|---|---|---|
| x402 v2 | `x402_quote` reads v2 payment requirements from the `PAYMENT-REQUIRED` header and shares one parser with `x402_pay`; only USDC on Base / Base Sepolia is priced in USD, other assets are listed unpriced instead of guessed | ✅ |
| Cross-process session claims | Two Leeway processes sharing one ledger (stdio + HTTP) can no longer both spend the same session | ✅ |
| Token-scoped swap sessions | A swap session covers one sold token on one chain, not every swap | ✅ |
| Docs accuracy | Tool examples and policy docs match what the code returns; CI checks that site install claims match npm | ✅ |

### 0.7.2 · Security hardening of approval paths ✅ (on npm)

| Area | What | Status |
|---|---|---|
| Token allowances | A request that grants a token allowance always needs a human decision; no session or automatic rule covers it | ✅ |
| Owner-signed approvals | With an owner key, approvals are signed by the owner, so an agent running on the same machine cannot approve its own request | ✅ |
| Expiry | Approved requests expire if they are not used in time | ✅ |
| Parallel spends | Every allowed spend is re-checked and reserved under the ledger lock right before signing | ✅ |

### 0.7.3 · Robinhood stocks, one-click installs ✅ released in 0.7.4 (on npm)

| Area | What | Status |
|---|---|---|
| Robinhood stock tokens | TSLA, AAPL, NVDA, MSFT and SPY on Robinhood Chain in the equity tools: Chainlink feeds read on chain, adjusted by `uiMultiplier()`, Parity Guard, failing closed on a stale feed or a paused token. Execution stays opt-in per chain | ✅ in `main` |
| One-click installs | "Add to Cursor", VS Code / Insiders links, `claude mcp add`, all read-only by default (`LEEWAY_EXECUTION=off`) | ✅ in `main` |
| Claude Desktop bundle | `.mcpb` manifest, build script with install test (`npm run build:mcpb`), attached to the GitHub Release by `release.yml` on every `v*` tag from 1.1.0; no release has the bundle attached yet | 🔨 built and install-tested locally |
| Robinhood Chain read support | Balances, gas, `scan_token`, `swap_quote`, `simulate_tx` on chain ID 4663; known gaps written in the changelog | ✅ (0.7.2) |

### 0.7.4 · Security release ✅ (on npm)

Upgrade recommended for everyone; details in the security advisory. Thanks to @anakintrading94 and the internal red team.

| Area | What | Status |
|---|---|---|
| Security | Further hardening of approval paths and contract calls; details in the advisory | ✅ |
| Strict contract calls | Calldata to a contract that is not on `LEEWAY_CONTRACT_ALLOWLIST` needs a human by default, whatever its USD value | ✅ |
| Carries 0.7.3 | Robinhood stock tokens under Parity Guard and one-click installs, published together with the security fixes | ✅ |
| npm publish | `leeway-mcp@0.7.4` published on npm | ✅ |

### 0.7.5 · Security release, budget sessions, tool profiles, setup wizard ✅ (on npm)

Faster to set up, cheaper to run for small payments, and harder to misuse. Security release: upgrade recommended for everyone, especially if you allowlist a Safe or smart account; details in the security advisory. Thanks to our internal red team and a hands-on review of the release candidate.

| Area | What | Status |
|---|---|---|
| Security hardening | Further hardening of contract calls through allowlisted Safes and smart accounts, approvals and settings; details in the advisory. Reports go through [SECURITY.md](../SECURITY.md), never public issues | ✅ |
| Budget sessions for x402 | The owner sets a total budget, a cap per payment, which merchant hosts it covers, when it ends and optionally a maximum number of payments; covered `x402_pay` calls pass without a prompt, anything outside it still asks. CLI `leeway-mcp session start`, built-in templates, an "Approve + start a session" button in Telegram, and the read-only `list_sessions` tool (26 tools) | ✅ |
| Tool profiles | `LEEWAY_PROFILE=readonly` (17 tools, nothing can sign), `payments` (22) or `full` (26, the default); a hidden tool is never registered | ✅ |
| `leeway-mcp init` wizard | A terminal wizard that writes the client config and your limits, testnet first, instead of hand-written env vars | ✅ |
| Config file, tighten-only | `~/.leeway-mcp/config.env` is treated as untrusted: it can lower limits and turn protections on, never loosen them | ✅ |
| npm publish | `leeway-mcp@0.7.5` published on npm | ✅ |

### Leeway Guard 0.3.2 ✅ (in the stores as part of 0.4.2)

Look-alike check on Permit / Permit2 spenders and typed-data recipients; EIP-5792 `wallet_sendCalls` batches decoded, simulated and judged call by call; NFT `setApprovalForAll` verdicts with the collection name. Offline unit tests run in CI.

### Leeway Guard 0.4.0 ✅ (in the stores as part of 0.4.2)

| Area | What | Status |
|---|---|---|
| Sanctions screening | Recipients, spenders, operators, batch calldata, typed-data fields and message text screened against the OFAC SDN list bundled from the server (`sync-core.mjs`, drift-checked); a hit is Do not sign even without a simulation; the popup shows the list's age and a stale list warns | ✅ |
| Guarded by Leeway badge | A page linking `leeway.icu/agent/<slug>` gets the profile document (`/agent/<slug>.json`, docs/specs/agent-profile-v1.md) and its signed statement verified offline with the server's verifier, the owner key pinned to the reviewed one: VALID / EXPIRED / INVALID. Profiles are published by Crew Pass (M5) | ✅ extension · 🧭 site route |
| Permissions | One new host permission (`leeway.icu`, the statement file only); justification written for the reviewers ([distribution/GUARD-STORES.md](distribution/GUARD-STORES.md)) | ✅ |
| Stores | 0.4.0 itself was never uploaded: 0.4.2, which carries it, is in the Chrome Web Store and Firefox Add-ons (checked 2026-12-19) | ✅ 0.4.2 |

### Trust and security baseline ✅

| Area | What | Status |
|---|---|---|
| Reporting | [SECURITY.md](../SECURITY.md): private reporting through GitHub or email, response targets, scope, safe harbour | ✅ |
| Threat model | [docs/THREAT_MODEL.md](THREAT_MODEL.md): assets, trust boundaries, threats mapped to code, and the known limitations | ✅ |
| OWASP MCP Top 10 | [docs/security/OWASP-MCP.md](security/OWASP-MCP.md): each risk in the OWASP MCP Top 10 (beta) mapped to what Leeway does today, the gaps, and what is planned | ✅ first mapping |
| Supply chain | Actions pinned by commit SHA, least-privilege workflow permissions, OpenSSF Scorecard, npm publishing by the owner (2FA) with an SBOM on each GitHub Release, OIDC tokens only in listed release jobs, Dependabot for npm and Actions | ✅ |

### Community · $LEEWAY ✅

$LEEWAY is live on Pons (Robinhood Chain, chain ID 4663, contract `0x5be29ba60b02e87e50c50b7a75b28cba204ab986`). It is a community token, separate from the developer product: Leeway MCP and Guard do not need it. There are no holder rewards, no staking and nothing "hold-to-earn": holding pays nothing out. The only thing holding does is unlock [Leeway Crew Pass](#leeway-token-track) (live, in beta). Every prize payout is computed from public data by open-source code, so anyone can re-run it and get the same numbers.

| Area | What | Status |
|---|---|---|
| Payout runner | For contest, season and bounty prizes (never holder rewards). Owner-run, dry run by default, manifest and treasury checks, resume journal so a crash never pays anyone twice | ✅ |
| Provably fair contest | Entry list committed before the draw, winners derived from a future block hash, reproducible with one command | ✅ code |
| Live burn ledger | Every $LEEWAY transfer to `0x…dEaD`, read from the chain, with the total and a link to each transaction at [leeway.icu/#burns](https://leeway.icu/#burns) | ✅ live |
| Leeway Crew Pass | Hold $LEEWAY to unlock Wallet Watch, agent alerts and "Guarded by Leeway" agent profiles, through @LeewayProBot. No staking, no lockups. Details in the [token track](#leeway-token-track) | ✅ live (beta) |

## Now 🔨

### 0.9 · Leeway Firewall: guard the wallet you already have ✅ (on npm; 0.9.1 was the last 0.9 release)

Leeway used to guard only the spends of its own agent wallet. 0.9 puts the same checks in front of the wallet you already use, so you do not have to move funds to get limits, approvals and a ledger. 0.9.1 fixes every known issue listed in 0.9.0, plus hardening from further red-team and hands-on review rounds: upgrade recommended for everyone on 0.9.0. Release notes: [v0.9.0](releases/v0.9.0.md) · [v0.9.1](releases/v0.9.1.md).

| Area | What | Status |
|---|---|---|
| Leeway Firewall | `leeway-mcp proxy`: a local JSON-RPC proxy in front of any wallet; transactions and signature requests pass simulation, policy, approval and the ledger before they reach the signer. The proxy holds no key ([FIREWALL.md](FIREWALL.md)) | ✅ |
| Intent mandates | The agent proposes one scoped intent with `propose_intent`; the owner approves it once; anything outside it needs a human ([INTENTS.md](INTENTS.md)) | ✅ |
| Policy as code with replay | A reviewable `leeway.policy.json` that can only restrict, with `policy check`, `policy test` and `policy replay` against the real ledger; example policies ship in the package ([POLICY.md](POLICY.md)) | ✅ |
| Multi-agent budgets | Several agents, each with its own token, tools and budget inside one shared budget, each tagged in the ledger ([MULTI_AGENT.md](MULTI_AGENT.md)) | ✅ |
| Spend radar | Deterministic alerts when spending looks unusual, a daily digest, an optional tighten-only pause. Computed locally, no telemetry ([RADAR.md](RADAR.md)) | ✅ |
| Slack, Discord, email | Approval requests with the same content as the Telegram card and single-use decision links; with an owner key, approving still needs the owner's passphrase ([APPROVAL_CHANNELS.md](APPROVAL_CHANNELS.md)) | ✅ |
| x402 v2 | The `upto` scheme, always charged at its maximum, and Circle USDC on more networks | ✅ |
| Process isolation | Docker and systemd setups that run the server as a separate user (threat model L2). The image workflow (`.github/workflows/docker-image.yml`, GHCR on a `v*` tag) is in place. The maintainers have not verified an image's attestation: before you run an image from GHCR, verify it yourself (`gh attestation verify oci://ghcr.io/leeway-mcp/leeway-mcp:<version> --owner Leeway-mcp`), or build it from the repository ([ISOLATION.md](ISOLATION.md)) | ✅ setups · 🟡 image: attestation not checked by the maintainers |
| Pluggable signers | Privy, Turnkey, Safe AllowanceModule and Safe proposals behind Leeway's gate; a Coinbase Developer Platform Server Wallet signer (`cdp`) in 1.1.0 (on npm in 1.4.0). Off by default, not yet live-tested against the providers ([SIGNERS.md](SIGNERS.md)) | 🔨 preview |
| Team approvals | M of N approvers with signed votes, recorded in the ledger: the first piece of the 1.0 team version ([TEAM_APPROVALS.md](TEAM_APPROVALS.md)) | ✅ preview in 0.9 · out of preview in 1.0.0 ([TEAM.md](TEAM.md)) |
| Leeway Verified | An owner-signed statement of the agent's spending policy and per-payment attestations of which policy guarded a payment, under an open spec (v1, with test vectors) with a free verifier anyone can run; issuer key rotation and revocation through a published key document. Not a certification ([VERIFIED.md](VERIFIED.md)) | ✅ preview in 0.9 · 1.0 shipped in 1.0.0 |
| npm publish | `leeway-mcp@0.9.0`, then `leeway-mcp@0.9.1` | ✅ |

### 1.14.0 · Trading bots: limits, a sidecar for the key, attack demos ✅ (on npm)

Published on npm as `leeway-mcp@1.14.0` on 2027-01-01. Release notes: [v1.14.0](releases/v1.14.0.md). It carries the work built as 1.10.0, 1.11.0, 1.12.0 and 1.13.0, none of which was published on npm separately. Still 36 tools with every preview off; no new dependency. Same threat model as 1.9.x ([AGENT_PROOF.md](AGENT_PROOF.md)).

| Area | What | Status |
|---|---|---|
| Trading limits | `LEEWAY_TRADE_ROUTERS`, `LEEWAY_TRADE_TOKEN_CAPS`, `LEEWAY_TRADE_MAX_LOSS_PCT` and `LEEWAY_TRADE_DAILY_LOSS_USD`, enforced outside the bot and anchored in the owner state; `template apply trading` sets all four ([TRADING_LIMITS.md](TRADING_LIMITS.md)) | ✅ 1.14.0 |
| Sidecar | `leeway-mcp signer-rpc` holds the key behind the Firewall, the `deploy/sidecar` recipe, `doctor --sidecar`. Tested offline; a preview until its Docker path has run live ([SIDECAR.md](SIDECAR.md)) | ✅ 1.14.0 (preview) |
| Attack demos | `try --scenario` with `injection`, `drain`, `approve` and `lookalike-swap`, offline, through the real Firewall ([TRY_SCENARIOS.md](TRY_SCENARIOS.md)) | ✅ 1.14.0 |
| AgentKit and viem/ethers bots | Leeway Firewall in front of them: a guide and an offline example ([GUARD_COINBASE_AGENTKIT.md](GUARD_COINBASE_AGENTKIT.md)) | ✅ 1.14.0 |
| Break Leeway Round 1 | The remaining fixes; each has a GitHub security advisory, published after the release with the hunters' credits | ✅ 1.14.0 |
| CLI | Every command rejects an unknown option with exit 2 ([EXIT_CODES.md](EXIT_CODES.md)) | ✅ 1.14.0 |
| Previews | The Owner Console, paid POST requests, pay from code, the Agent Passport and the other previews built as 1.10.0 to 1.13.0 stay off by default | ✅ 1.14.0 (preview) |
| Leeway Guard | 0.4.6, with the fixes Guard shares with the server, through the Chrome Web Store and Firefox Add-ons after this release | 🔨 next Guard build |

### 1.9.1 · The remaining Round 1 fixes, clearer exit codes, command help ✅ (on npm)

Published on npm as `leeway-mcp@1.9.1` on 2026-12-25. Release notes: [v1.9.1](releases/v1.9.1.md). Still 36 tools; no new dependency and no new ledger entry kind. Same threat model as 1.9.0 ([AGENT_PROOF.md](AGENT_PROOF.md)).

| Area | What | Status |
|---|---|---|
| Break Leeway Round 1 | The low-rated reports still open after 1.9.0; each has a GitHub security advisory, published after the release with the hunters' credits | ✅ 1.9.1 |
| Team approvals (preview) | `LEEWAY_TEAM_HOST`; version 1 approver signatures deprecated (refused from 1.14.0); the approver CLI sends version 2 only | ✅ 1.9.1 |
| CLI | Exit code 2 for usage errors, `<command> --help`, `setup` exits 1 when not done, `doctor` rejects unknown options ([EXIT_CODES.md](EXIT_CODES.md)) | ✅ 1.9.1 |
| Every command rejects an unknown option | Some commands still ignore one | 🧭 1.10 |
| Leeway Guard | The badge fix for pages that link more than one agent profile, in the next Guard build | 🔨 next Guard build |

### 1.9.0 · The owner is a person; the stop switch and new guards ✅ (on npm)

Published on npm as `leeway-mcp@1.9.0` on 2026-12-24. Release notes: [v1.9.0](releases/v1.9.0.md). Besides the owner-first setup (`leeway-mcp setup`, an owner key that appears later is on probation), 1.9.0 brings:

| Area | What | Status |
|---|---|---|
| Stop switch | `leeway-mcp stop` or `/stop` in the Telegram owner chat refuses every spend in every Leeway process on the ledger at once (agent wallet, x402, MPP, Firewall, MCP gateway); only the owner resumes it, with the owner key or the Telegram owner chat; revokes still pass ([STOP.md](STOP.md)) | ✅ 1.9.0 |
| Watch | `leeway-mcp watch`: a live, read-only terminal view of every decision (paid, parked, denied, stopped) with the amount, merchant, what covered it, today's remaining budget and the stop state; `--json` for scripts; never writes or takes the ledger lock ([WATCH.md](WATCH.md)) | ✅ 1.9.0 |
| Allowance watchdog | `leeway-mcp allowances [--chain] [--address] [--json]`: open ERC-20 and Permit2 allowances read from the chain (the wallet's Approval events plus the spenders Leeway knows), each rated (denylisted or listed spender critical; unlimited to a wallet or an unknown spender high; stale, long Permit2 expiry low) with the exact revoke through the normal gate; read-only, exit 3 on REVOKE ([ALLOWANCES.md](ALLOWANCES.md)) | ✅ 1.9.0 |
| Agent key in the OS keystore | `LEEWAY_AGENT_KEY_STORE=os` keeps the agent key in Windows DPAPI, the macOS Keychain or the Linux Secret Service instead of a plain file, through each OS's own tool (no new package); `leeway-mcp key import / status / export / remove`, `init-wallet` straight into the keystore, no plain-file fallback; doctor and scan (LW406) recommend it. Hygiene, not a boundary: an agent running as the same OS user can still ask the keystore ([KEYSTORE.md](KEYSTORE.md)) | ✅ 1.9.0, opt-in (`LEEWAY_AGENT_KEY_STORE=os`) |
| Circuit breaker | With `LEEWAY_BREAKER=on`, Leeway pulls the stop switch by itself and tells the owner when money leaves too fast (more than half the daily limit in 15 minutes), paid requests keep failing after the authorization was sent, the agent pays several first-time payees on its own, or it is refused again and again; thresholds are settings, only the owner resumes ([BREAKER.md](BREAKER.md)) | ✅ 1.9.0, off by default |
| Allowance alerts | `LEEWAY_ALLOWANCE_ALERTS=on` (off by default): the server reads the agent wallet's allowances every 15 minutes (and after a ledger entry that may have granted one) and sends a Telegram card when a new risky one appears (unlimited, unknown or wallet spender, denylisted or listed spender), with a Revoke button that runs `revoke_allowance` through the normal gate; dedup and rate limit shared across processes, Permit2 revokes stay owner-approval ([ALLOWANCES.md](ALLOWANCES.md#alerts-leeway_allowance_alertson)) | ✅ 1.9.0, off by default |
| Agent self-stop | The MCP tool `stop_spending`, only with `LEEWAY_AGENT_SELF_STOP=1`: an agent that suspects a prompt injection freezes its own spending (the same stop as `leeway-mcp stop`); the agent has no way to lift it, only the owner resumes ([AGENT_SELF_STOP.md](AGENT_SELF_STOP.md)). Without the flag the tool list is unchanged (36 tools); with it, 37 | ✅ 1.9.0, off by default |
| One-command isolation | `leeway-mcp isolate`: runs the Leeway server in a hardened Docker container or as its own OS user, in HTTP mode with a generated agent token, and points the MCP client at it; prints the plan and asks first, `--dry-run`, `--undo` ([ISOLATE.md](ISOLATE.md)) | ✅ 1.9.0, opt-in (doctor suggests it) |
| `try --gateway` | An offline demo: an agent splits sends across two wallet MCP servers, the gateway counts one budget across both, one `leeway-mcp stop` freezes both ([TRY.md](TRY.md#one-budget-across-two-wallets-try---gateway)) | ✅ 1.9.0 |
| Robinhood and Oak presets for the spend firewall | Two prototype presets: `robinhood-trading-mcp` (every order waits for the owner; unnamed tools refused) and `oak-agent-kit-mcp` (swaps decided against the limits, `oak_execute` signs only an action whose prepare the gateway decided, while the owner's brakes and the stop switch allow it); `"unmapped": "deny"`, `hold_if_present`, `unread_ok`, and every field of a spend tool read or vouched for ([WALLET_PRESETS.md](WALLET_PRESETS.md)). Seven red-team rounds, offline; none tried against the live servers | ✅ 1.9.0, preview (gateway) |
| On-chain receipts page | Real x402 payments an agent made through Leeway on Base and Robinhood Chain mainnet, each receipt read from a public RPC and checked in the browser (site `receipts.html`) | ✅ site, with 1.9.0 |

### 1.8.0 · Wallet presets for the MCP spend firewall; the 1.6.0 and 1.7.0 previews ✅ (in 1.9.0, never published separately)

Never published on npm separately: 1.8.0 ships inside 1.9.0. Release notes: [v1.8.0](releases/v1.8.0.md), with [v1.7.0](releases/v1.7.0.md) and [v1.6.0](releases/v1.6.0.md): 1.6.0, 1.7.0 and 1.8.0 were never published separately, and 1.9.0 is the first npm release with their work. Still 36 tools; no new dependency. The new parts are previews, off by default, not yet through a dedicated red-team pass, and the gateway has not been run with a real MCP host and upstream platform. Same threat model as 1.5.x: defense in depth against an agent running as the server's OS user, not a boundary ([AGENT_PROOF.md](AGENT_PROOF.md)).

| Area | What | Status |
|---|---|---|
| MCP spend firewall | `leeway-mcp gateway`: Leeway in front of other MCP servers (wallet, trading, payment platforms). Each upstream tool is mapped read, spend or deny in an owner-signed `upstreams.json`; spend calls go through the limits, policy file, approvals and ledger; unmapped tools wait for the owner; approvals bound to the exact arguments; idempotency keys; pinned input schemas; per-agent access; upstream changes recorded in the ledger ([SPEND_FIREWALL.md](SPEND_FIREWALL.md)) | ✅ 1.9.0 (built as 1.6.0), preview; a run against a real upstream platform pending |
| Wallet presets for the spend firewall | A `hold` class (named by the owner, every call waits for the owner, recorded at $0 once approved); four product presets (a self-custody wallet, a community package around the Circle CLI, a commerce server, a payments server) with sources, check dates and `live_tested: false`, applied with `leeway-mcp upstream presets apply`; a payee that is a name rather than an address waits for the owner on every upstream; `leeway-mcp upstream report` (one daily summary across every wallet); `scan --suggest` reports a direct entry next to the gateway as a bypass risk ([WALLET_PRESETS.md](WALLET_PRESETS.md)) | ✅ 1.9.0 (built as 1.8.0), preview; no preset tried against its live server yet |
| Circle Gateway nanopayments | With `LEEWAY_CIRCLE=preview`: Circle Gateway batched x402 payments on Arc and the other Gateway chains, under the same limits, approvals and ledger holds; the `circle` signer for developer-controlled wallets ([integrations/CIRCLE.md](integrations/CIRCLE.md)) | ✅ 1.9.0 (built as 1.7.0), preview; Gateway nanopayments ran live on Arc testnet on 2026-12-20 ([E2E-CIRCLE.md](E2E-CIRCLE.md)), the `circle` signer and Circle's hosted facilitator not yet |
| Portable mandates and ledger head anchors | Owner-signed spending mandates (`leeway.mandate` v1: budget per period, named payees, rails, chains, expiry; Ed25519 over RFC 8785 JSON) that cover a payment only when it fits exactly, checkable by anyone offline; the ledger head published in a transaction (`leeway-mcp ledger anchor`) ([spec](specs/leeway-mandate-v1.md)) | ✅ 1.9.0 (built as 1.6.0), preview (`LEEWAY_MANDATES=preview`) |
| Reservations for authorized maximums | x402 `upto` payments and MPP charges hold their authorized maximum in the ledger until they settle, across processes and restarts; `upto` settles at the actual amount only with an on-chain proof; spend radar rule `reserved_at_risk` ([design](design/authorized-max-budget.md)) | ✅ 1.9.0 (built as 1.6.0), no flag |
| Merchant statements | Sellers sign their pay-to addresses and maximum prices per endpoint (`/.well-known/leeway-merchant.json`); the x402 index (method 2.2.0) and policy files compare live 402 answers with them. Facts, not ratings, not a certification ([guide](MERCHANT_STATEMENTS.md), [spec](specs/merchant-statement-v1.md)) | ✅ 1.9.0 (built as 1.6.0), preview; not yet tried with a real merchant |
| MCP Apps card set | A read-only budget card next to `my_budget` and `list_sessions`, a session offer on pending x402 approvals, approval status states (`LEEWAY_MCP_APPS=preview`) ([design](design/mcp-apps-cards.md)) | ✅ 1.9.0 (built as 1.6.0), preview; tested in a simulated host, not yet in Claude or ChatGPT |

### 1.5.4 · Security patch: the fixes from Break Leeway Round 1 ✅ (on npm)

Published on npm as `leeway-mcp@1.5.4` on 2026-12-23. Release notes: [v1.5.4](releases/v1.5.4.md). Still 36 tools; no new dependency. Same threat model as 1.5.3: defense in depth against an agent running as the server's OS user, not a boundary ([AGENT_PROOF.md](AGENT_PROOF.md)).

| Area | What | Status |
|---|---|---|
| Break Leeway Round 1 | 41 issues fixed (38 in the product, 3 on the site; 57 reports counting duplicates); each has a GitHub security advisory, published after the release with the hunters' credits | ✅ 1.5.4 |
| Spend recording | x402 and MPP payments marked as sent before they leave the process and recorded whatever the merchant answers; the reservations file written in one step and never read as empty; the `execute_swap` route checked again | ✅ 1.5.4 |
| Policy, Firewall, owner state | Approvals bound to what the owner was shown, grants follow today's caps, priced mandate pins, party budgets, subdomain denylist, Firewall read list and EIP-3009 window cap, held "known address" additions | ✅ 1.5.4 |
| Leeway Guard 0.4.3 | The Guard fixes of Round 1 (channel, card, request snapshot, typed data, batches, routers, permissions, sign-in messages) | 🔨 built, store review |
| Still open | Nine low-rated reports (09, 10, 11, 45, 58, 59, 61, 64, 69) | 🧭 still open |

### 1.5.3 · Session recap in approval requests; a malicious-address list; a micro daily cap ✅ (on npm)

Published on npm as `leeway-mcp@1.5.3` on 2026-12-21. Release notes: [v1.5.3](releases/v1.5.3.md). Still 36 tools; no new dependency. Same threat model as 1.5.2: defense in depth against an agent running as the server's OS user, not a boundary ([AGENT_PROOF.md](AGENT_PROOF.md)).

| Area | What | Status |
|---|---|---|
| Approvals | An approval request after a budget session shows what that session already bought (count, total, the last items) on every channel, the decision page, the MCP Apps card and the CLI; the agent gets the same facts as data | ✅ 1.5.3 |
| Screening | A bundled malicious-address list (FBI IC3 PSA I-022625-PSA and the MyEtherWallet darklist), pinned like the OFAC list, a deny on every screening layer; `LEEWAY_MALICIOUS_LIST=off` | ✅ 1.5.3 |
| Policy | `LEEWAY_MICRO_DAILY_USD`: a daily cap on what the policy lets through without a human, $5 by default without an owner key, anchored with the owner state | ✅ 1.5.3 |
| Owner state | No Telegram Confirm for a removed owner key, one owner alert per identical held change a day, start warnings for an unpinned custom ledger path and for rewind protection off, the key file watch compares content, older records inherit fields they lack | ✅ 1.5.3 |

### 1.5.2 · Owner settings anchored; loosening held until the owner confirms ✅ (on npm)

Published on npm as `leeway-mcp@1.5.2` on 2026-12-16. Release notes: [v1.5.2](releases/v1.5.2.md). Still 36 tools; no new dependency. Defense in depth against an agent running as the server's OS user: it makes the same-user attacks loud, and only isolation bounds total spend ([AGENT_PROOF.md](AGENT_PROOF.md), threat model S54 to S58).

| Area | What | Status |
|---|---|---|
| Owner state | The owner key (or its absence), the Telegram owner chat, the limits, the lists, `LEEWAY_NEW_RECIPIENT`, execution and its chains anchored at the first start, with copies outside the state folder; tighter settings apply at once, looser ones are held until the anchored owner key or Telegram owner chat confirms them; putting a setting back withdraws its held change | ✅ 1.5.2 |
| Ledger checks | The owner state checked against the ledger (default ledger path), the ledger head kept outside the state folder and pinned in the Telegram owner chat, pending-journal id markers, `LEDGER WENT BACKWARDS` at every start after a rewind | ✅ 1.5.2 |
| Owner commands | `owner-state reset` (loud until `owner-state accept-reset`), `owner-key init --rotate` (held until the old key confirms), `owner-key changes`, `owner-key confirm` | ✅ 1.5.2 |
| Firewall | Follows the anchored owner state and runs with the stricter of it and its own settings; the same owner key and Telegram bot as `leeway.env`; Telegram polling backs off on a `409` | ✅ 1.5.2 |

### 1.5.1 · Ledger export v2 with a signed manifest, pinned screening lists, x402 Trust Index (preview) ✅ (on npm)

Published on npm as `leeway-mcp@1.5.1` on 2026-12-15. It carries everything prepared for 1.5.0 (the rows marked "1.5.0 · on npm in 1.5.1" below), which was not published on npm separately, and four follow-up fixes from the hands-on review of 1.5.0. Release notes: [v1.5.1](releases/v1.5.1.md). Still 36 tools by default (37 with `LEEWAY_PAID_MCP=preview`); previews stay off by default. Upgrade every Leeway process that shares a ledger together.

| Area | What | Status |
|---|---|---|
| Ledger export | NDJSON, `--from` / `--to`, decision, approval method, screening and chain status columns, plain-decimal USD values with exact totals, `--allow-broken` (a marked forensic copy of a broken ledger, CLI only), and a signed export manifest checked by `leeway-mcp ledger verify-export` ([LEDGER_EXPORT.md](LEDGER_EXPORT.md)), on top of the 1.0.0 export | ✅ 1.5.0 · on npm in 1.5.1 |
| Recipient screening | The extra list pinned by SHA-256 (`LEEWAY_SANCTIONS_FILE_SHA256`), `LEEWAY_SANCTIONS_ON_ERROR=closed\|open` for that list (closed by default; the bundled list always fails closed), and the lists each spend was screened against written into its ledger entry ([SCREENING.md](SCREENING.md)). Not a policy-file condition yet | ✅ 1.5.0 · on npm in 1.5.1 |
| Approvals store | `approvals.json` written atomically under a cross-process lock with a heartbeat, completed from the ledger after a failed write, refused rather than overwritten when damaged; `used` shown for a used approval | ✅ 1.5.0 · on npm in 1.5.1 |
| Ledger cache | Chain hashes and offsets instead of parsed entries: 103 MB to 21 MB retained at 60k forged lines; no format change | ✅ 1.5.0 · on npm in 1.5.1 |
| Merchant guard follow-ups | NAT64 merchants judged by their IPv4 address, `outbound_refused` ledger entries for refused merchant targets, one answer for names that do not resolve to a public address (threat model S49) | ✅ 1.5.0 · on npm in 1.5.1 |
| 1.5.1 follow-up fixes | A journalled spend keeps its owner approval (read from the ledger's `approval_used` entry); a used approval reads `used`, never `expired`; `ledger verify` and `verify_ledger` report a head marker that lags; `/attest` answers only its own loopback `Host` and no `Origin` | ✅ 1.5.1 |
| Approval cards in Claude and ChatGPT | The decision page from the card (`LEEWAY_MCP_APPS=preview`): the button is not a tool, and only the owner passphrase on the owner's own page approves. Tested against the SDK, not yet in Claude or ChatGPT | 🟡 preview · a run in a real client pending |
| x402 Trust Index | Observed price ranges, every pay-to seen and when it changed, TLS facts (index method 2.1.0), and four policy facts (`pay_to_seen_for_endpoint`, `pay_to_seen_for_host`, `price_over_max_pct`, `pay_to_changed_days`), off by default, fail closed, an older index served again is refused ([docs](X402_TRUST_INDEX.md)) | 🟡 preview · the published index is still method 2.0.0 |
| Passkey approvals | Owner-signed revocations (`--unsigned` for an emergency, `--resign` later) and stored-proof checks at use | 🟡 preview · a test with real authenticators pending |

### 1.4.0 · Starter projects, approve once with budget sessions, scan for repositories and CI ✅ (on npm)

Published on npm as `leeway-mcp@1.4.0` on 2026-12-12, the first npm release after 1.0.4: it carries everything prepared for 1.1.0, 1.2.0 and 1.3.0 (below), which were not published on npm separately. Release notes: [v1.4.0](releases/v1.4.0.md). 36 tools by default (37 with `LEEWAY_PAID_MCP=preview`); previews stay off by default.

| Area | What | Status |
|---|---|---|
| Starter projects | `leeway-mcp new` with four testnet templates: `x402-agent` (TypeScript, Vercel AI SDK), `pydantic-ai` (Python), `cloudflare-agent` (Cloudflare Agents, preview: paid MCP tools) and `mcp-budget` (Claude Code, Cursor and VS Code configs); a nightly run of every template from the packed package | ✅ 1.4.0 · `cloudflare-agent`: 🟡 preview |
| Approve once | Budget sessions offered by `init`, `session suggest` from approvals whose owner proof verifies, what a session has left shown everywhere; `try` shows ten payments for one decision ([APPROVAL_PATTERN.md](APPROVAL_PATTERN.md)) | ✅ 1.4.0 |
| `scan` for repositories and CI | `scan --repo` with SARIF output and the "Leeway scan" GitHub Action; `scan --suggest` prints the config change that puts Leeway in front, as diffs, never writing a file | ✅ 1.4.0 |
| Distribution as code | MCP Registry publish from the release workflow over GitHub OIDC, one-place listing copy, a listings and assets report after a release | ✅ in the repository · listed in the registry since 1.4.0 (2026-12-13) |

### 1.3.0 · `leeway-mcp scan`, incident replay, new-recipient guards, the policy check action; passkey, chat-client and paid MCP previews ✅ (on npm in 1.4.0)

Not published on npm separately; in 1.4.0, on npm since 2026-12-12. Release notes: [v1.3.0](releases/v1.3.0.md). 36 tools by default (37 with `LEEWAY_PAID_MCP=preview`); previews stay off by default.

| Area | What | Status |
|---|---|---|
| Scan | `leeway-mcp scan`: which AI tools on this machine can spend money (MCP configs and skills of Claude, Cursor, VS Code, Copilot, Windsurf, Cline, Zed, Codex), offline and read-only, secrets masked ([SCAN.md](SCAN.md)) | ✅ 1.3.0 · on npm in 1.4.0 |
| Incident replay | `leeway-mcp replay <incident>`: three public agent losses (Freysa, AIXBT, Grok/Bankr) re-run offline through the real simulation and policy path, under stated configurations; what the policy decides, never what would have been saved ([REPLAY.md](REPLAY.md)) | ✅ 1.3.0 · on npm in 1.4.0 |
| New-recipient guards | `LEEWAY_NEW_RECIPIENT=approve\|deny` (first payments to counterparties the owner never dealt with; a preview, limits in SCREENING.md) and the policy file's `recipient` condition; `LEEWAY_APPROVE_ALLOW` allowance pins; `LEEWAY_UNATTENDED=deny`; `LEEWAY_RPC_<CHAIN>` overrides; Gnosis, Celo and Mode ([SCREENING.md](SCREENING.md#new-recipients-first-payments)). Red team AL fixed | 🟡 new recipients: preview · the rest opt-in · 1.3.0, on npm in 1.4.0 |
| Policy check action | GitHub Action `actions/policy-check`: on a policy pull request, whether the change loosens spending, a replay of both versions, one comment, a label gate | 🔨 1.3.0 · on npm in 1.4.0 · usable from the v1.4.0 tag |
| Previews | Passkey approvals (`LEEWAY_PASSKEY`, red team AH), approvals opened from the chat client (`LEEWAY_ELICIT`, red team AI), paid MCP tools (`LEEWAY_PAID_MCP`, `x402_mcp_pay`, red team AJ), ElizaOS adapter | 🟡 preview · off by default |
| Outside the package | "Sign or Don't?" quiz on leeway.icu (Leeway Guard's own decoder); OnchainBench wallet adapter (`integrations/onchainbench`, scripted local run only, not re-run after the last new-recipient change) | 🔨 site deploy pending · adapter proposal: owner step |

### 1.2.0 · Policy playground, `leeway-mcp try`, OpenTelemetry export, Pydantic AI and CrewAI ✅ (on npm in 1.4.0)

Not published on npm separately; in 1.4.0, on npm since 2026-12-12; the playground and try pages are part of the 1.2.0 site. Release notes: [v1.2.0](releases/v1.2.0.md). 36 tools, unchanged; previews stay off by default.

| Area | What | Status |
|---|---|---|
| Policy playground | `site/playground.html`: edit a version 2 policy file, load a template, test a payment and see the decision, reasons and budget left in the browser, from the server's own engine file (`policy-core.js`, synced and checked in CI); a share link in the URL fragment. Models the policy file layer only (no environment limits, ledger, approvals or simulation) | ✅ 1.2.0 · on npm in 1.4.0 |
| Try in 60 seconds | `leeway-mcp try`: a scripted agent against the real MCP server and policy engine, offline, on a throwaway ledger in the temp folder: micro-payments, an approval you answer in the terminal, a denylisted merchant, a prompt injection, `verify_ledger` ([TRY.md](TRY.md)); `site/try.html` replays a recorded run in the browser | ✅ 1.2.0 · on npm in 1.4.0 |
| OpenTelemetry export | Opt-in (`LEEWAY_OTEL_ENDPOINT`, environment only): each tool call's decision as an OTLP/HTTP JSON span in the owner's own collector, joined to the agent's trace through `params._meta`, plus a few counters; whitelisted, scrubbed attributes (counterparties and amounts included, never keys, URL paths and queries or memo text unless asked); bounded queue, timeout, no retries, counters in `doctor`. No default endpoint, no Leeway collector, no new dependency ([OTEL.md](OTEL.md)) | ✅ 1.2.0 · on npm in 1.4.0 |
| Python `leeway-guard` 0.2.0 | Pydantic AI (deferred tool calls) and CrewAI (a structured pending result, no fake interrupt) bindings; a PyPI workflow with Trusted Publishing and the owner's approval ([PYPI.md](PYPI.md)) | 🟡 preview · PyPI publish pending |

### 1.1.0 · Policy file version 2, look-alike recipients, templates, Mastra and ADK adapters, Guard 0.4.2 ✅ (on npm in 1.4.0)

Not published on npm separately; in 1.4.0, on npm since 2026-12-12. Release notes: [v1.1.0](releases/v1.1.0.md). 36 tools, unchanged; previews stay off by default.

| Area | What | Status |
|---|---|---|
| Policy file version 2 | `in` / `not_in` allow-lists on every list condition, `merchant`, `agent`, `hours` and `tz`, weekly and monthly budgets per counterparty or agent ([POLICY.md](POLICY.md#versions)); version 1 files unchanged | ✅ 1.1.0 · on npm in 1.4.0 |
| Look-alike recipients | A new address with the same first and last hex characters as one the owner approved, configured or paid on two different UTC days is held for the owner on every spend path and in the Firewall; nothing covers it ([SCREENING.md](SCREENING.md)) | ✅ 1.1.0 · on npm in 1.4.0 |
| Policy templates | Ten starting-point policies with their test cases, `policy templates` and `policy init --template` | ✅ 1.1.0 · on npm in 1.4.0 |
| Ledger lock | Owner pid and heartbeat; never broken while its owner is alive | ✅ 1.1.0 · on npm in 1.4.0 |
| Framework adapters | Mastra and Google ADK for TypeScript; scoped tool call keys in every adapter ([ADAPTERS.md](ADAPTERS.md)) | ✅ 1.1.0 · on npm in 1.4.0 |
| Incremental ledger and benchmarks | A decision no longer re-reads the ledger; `npm run bench` and a quick check in `npm test` ([BENCHMARKS.md](BENCHMARKS.md)) | ✅ 1.1.0 · on npm in 1.4.0 |
| Partial batches | A sequential batch whose earlier steps were sent and a later one refused is recorded and reported as `partial` | ✅ 1.1.0 · on npm in 1.4.0 |
| Previews | Distributed-team grants gain notices and receipts; the `cdp` signer (CDP Server Wallet v2), mock-tested only | 🔨 preview · 1.1.0 |
| Leeway Guard 0.4.2 | Universal Router step by step, Permit2 in plain words, the EIP-7702 checks | ✅ live in Chrome and Firefox |
| Python `leeway-guard` 0.1.0 | The guard for Python agents over MCP (OpenAI Agents SDK, LangChain), in the repository | 🟡 preview · PyPI publish pending |
| Claude Code plugin 1.1.0 | `explain-refusal`, `policy-from-goal`, `/leeway-ledger`, `/leeway-guard-check`, a warn-only hook | 🔨 in the repository · marketplace update after the npm publish |

### 1.0.4 · Allowlist and limit fixes ✅ (on npm)

Published on npm as `leeway-mcp@1.0.4` on 2026-12-11. Release notes: [v1.0.4](releases/v1.0.4.md). Fixes only, no new features; 36 tools, unchanged.

| Area | What | Status |
|---|---|---|
| Allowlist | With a micro-allowance of 0 the allowlist applies to every amount; a $0 or unpriced transfer is never a micro-payment (global and per-agent allowlists) | ✅ 1.0.4 |
| Limits | Decisions, reservations and ledger entries use unrounded USD values; spend entries record the raw token amount | ✅ 1.0.4 |

### 1.0.3 · Payment scheme, EIP-7702 and Robinhood Chain fixes ✅ (on npm)

Published on npm as `leeway-mcp@1.0.3` on 2026-12-08. Release notes: [v1.0.3](releases/v1.0.3.md). Fixes only, no new features; 36 tools, unchanged.

| Area | What | Status |
|---|---|---|
| x402 schemes | Every scheme but `exact` and `upto` refused by name before signing and recorded in the ledger; `exact` with several payees (`extra.splits`), `upto` through EIP-3009 and payment flows other than `authorization` refused | ✅ 1.0.3 |
| EIP-7702 / EIP-5792 | The Firewall forwards `wallet_sendCalls` with `atomicRequired: true` and refuses delegation signatures with the delegate named; the AgentKit adapter refuses `signAuthorization` ([FIREWALL.md](FIREWALL.md)) | ✅ 1.0.3 |
| Framework adapters | A tool call id reused with other arguments is refused instead of answered from another call's record | ✅ 1.0.3 |
| Robinhood Chain simulation | Reads only the stock tokens a transaction can touch, in requests of at most 20 calls, so the public RPC does not answer 429; registry unchanged (5 tokens) | ✅ 1.0.3 |
| Leeway Guard | EIP-7702 delegations and ERC-7715 permission requests held for a verdict, in the repository; ships with the next store build (version unchanged) | 🔨 in code · next store build |

### 1.0.2 · Team grants (preview), Guard 0.4.1 ✅ (on npm)

Released as `leeway-mcp@1.0.2` (`latest`). Release notes: [v1.0.2](releases/v1.0.2.md). Previews stay off by default; 36 tools, unchanged.

| Area | What | Status |
|---|---|---|
| Distributed-team grants | Grants and budget sessions voted on from each approver's machine with the team-approvals vote format, created when the ledger's quorum is met; any one approver revokes alone, confirmed by a receipt signed with the server's team key; behind `LEEWAY_TEAM_GRANTS=preview` on the team server ([TEAM.md section 7](TEAM.md#7-grants-and-sessions-for-a-distributed-team-preview-off-by-default), [design note](design/team-grants.md)) | 🟡 preview · not tested with a live team |
| `/team` signatures v2 | Method, path, host, body hash, one-time nonce and time signed; version 1 still accepted on the team approval routes | ✅ 1.0.2 |
| Hex input bounds | Linear hex checks and a 1 MiB calldata cap: megabytes of hex get a validation error, not a stack overflow | ✅ 1.0.2 |
| Leeway Guard 0.4.1 | Inner calls of Multicall3 and Safe transactions checked one by one; revoke rows only when the simulation confirms them; "no profile found" on the badge | 🔨 built · store upload pending |

### 1.0.1 · Idempotency, Guard 0.4, Zodiac Roles (preview) ✅ (on npm)

Released as `leeway-mcp@1.0.1` (`latest`). Release notes: [v1.0.1](releases/v1.0.1.md). Previews stay off by default.

| Area | What | Status |
|---|---|---|
| Idempotency keys | `send_transaction`, `execute_swap`, `x402_pay` and `revoke_allowance` take an optional `idempotency_key`; the Firewall's sends take `X-Leeway-Idempotency-Key`. The same key with the same arguments returns the recorded outcome (the hash, the failure, the parked call with the same approval id) instead of running again, also after a restart ([ADAPTERS.md](ADAPTERS.md#idempotency-keys-leeway-side), [FIREWALL.md](FIREWALL.md#idempotency-keys)) | ✅ 1.0.1 |
| Adapters ask again | Every signing call from `leeway-mcp/adapters` carries a key derived from the tool call id; after an "outcome unknown" the same tool call asks Leeway again under that key; `fileStore` keeps the guard's memory across restarts | ✅ 1.0.1 |
| Python examples | OpenAI Agents SDK and LangChain over MCP, no adapter package ([examples/adapters/python](../examples/adapters/python/README.md)); keys need leeway-mcp 1.0.1 or later | ✅ 1.0.1 |
| Zodiac Roles signer | `LEEWAY_SIGNER=safe-roles`: a Safe spends through one role on a Zodiac Roles modifier, behind the same gate ([SIGNERS.md](SIGNERS.md)) | 🟡 preview · mocked modifier only |
| Docker image | The smoke test that stopped the 1.0.0 image is fixed; the tag workflow (or a manual run) is set up to push the image with its attestation. The owner has not run `gh attestation verify` on one yet: verify an image yourself before you run it ([ISOLATION.md](ISOLATION.md)) | 🟡 fixed · attestation not checked by the maintainers |
| Leeway Guard 0.4.0 | Screening with the server's code and the "Guarded by Leeway" badge check (see the Guard 0.4.0 section above) | 🔨 built · store upload pending |
| Break Leeway Round 1 | Ranked-contest rules and tooling ([BREAK_LEEWAY.md](BREAK_LEEWAY.md)); the round opens on the owner's call | 🧭 not open yet |

### 1.0.0 · Works everywhere, provable, for teams ✅ (on npm)

Released as `leeway-mcp@1.0.0`. Release notes: [v1.0.0](releases/v1.0.0.md). Previews stay off by default.

| Area | What | Status |
|---|---|---|
| Approval cards in MCP Apps | With `LEEWAY_MCP_APPS=on` (off by default) Claude, ChatGPT, VS Code and other MCP Apps hosts render a read-only card next to a parked request. The card cannot approve: no tool decides, approving stays with the owner (Telegram, the decision links, the CLI). Tested against the MCP SDK only, not yet run in a real client ([design/mcp-apps-approval-cards.md](design/mcp-apps-approval-cards.md)) | ✅ 1.0.0 (preview) |
| x402 Endpoint Facts | An open dataset of facts about public x402 endpoints (`community/x402-index/`, published on the site); with `LEEWAY_X402_INDEX` set (off by default) `x402_quote`, `x402_pay`, `policy_explain` and the approval request show the facts, and policy files can test them (`x402_index` condition) | ✅ 1.0.0 (MVP) |
| Ledger export | `leeway-mcp ledger export` (CSV, JSON, PDF) and `ledger verify` from a verified hash chain only, plus the read-only tool `ledger_export` in every profile ([LEDGER_EXPORT.md](LEDGER_EXPORT.md)) | ✅ 1.0.0 |
| Recipient screening | A counterparty or recipient on the OFAC SDN list is a hard deny on every path (the agent wallet, every signer, the Firewall), with the bundled list pinned by source, date and hash; on by default, `LEEWAY_SANCTIONS=off` turns it off ([SCREENING.md](SCREENING.md)) | ✅ 1.0.0 |
| Parity Guard demo | `examples/demos/parity-guard/`: offline on recorded fixtures, run by `npm test` ([demos/PARITY_GUARD.md](demos/PARITY_GUARD.md)) | ✅ 1.0.0 |
| Docker image | `.github/workflows/docker-image.yml` is in place; the 1.0.0 image was not published (the workflow's smoke test failed; see the 1.0.1 row). Building it yourself always works: `docker build -t leeway-mcp server/` | 🟡 workflow in 1.0.0 · 1.0.0 image not published |
| Claude Code plugin | [`claude-plugin/`](../claude-plugin/README.md): the MCP server read-only plus the "check before you pay", `/leeway-status` and `/leeway-policy` skills, from our own marketplace | ✅ 1.0.0 |
| Framework adapters | `leeway-mcp/adapters`: Vercel AI SDK, OpenAI Agents SDK, LangChain.js and Coinbase AgentKit run every spend through Leeway, a parked spend becomes the framework's own approval flow, and the Firewall answers carry `x-leeway-firewall` ([ADAPTERS.md](ADAPTERS.md)) | ✅ 1.0.0 |
| Team version | Out of preview: the roster anchored in the ledger and changed only by the team's quorum, votes signed on each approver's machine through the `/team` API, `team log verify` offline ([TEAM.md](TEAM.md)) | ✅ 1.0.0 |
| Leeway Verified 1.0 | Out of preview: per-payment attestations (`verified_attest`), issuer keys with rotation and revocation, the v1 spec with test vectors and the free verifier ([VERIFIED.md](VERIFIED.md)) | ✅ 1.0.0 |
| MPP preview | `LEEWAY_MPP=preview` (off by default): MPP `charge` challenges paid through the same gate as x402 ([MPP.md](MPP.md), [E2E-MPP.md](E2E-MPP.md)) | ✅ 1.0.0 (preview) · e2e against a local reference server: done · live run: owner step |

### 0.8 · On-chain limits via Coinbase Spend Permissions: opt-in, e2e on fork done, live testnet run pending 🔨

By default the server enforces its limits on itself ([threat model](THREAT_MODEL.md), limitation L1). 0.8 moves the most important limit, "at most X per period", onto the chain, so it holds even if the server or the agent key is compromised. The code shipped inside 0.9.0, behind `LEEWAY_ONCHAIN_LIMITS` and off by default; it is not called released on its own until the live testnet run below is done ([ONCHAIN_LIMITS.md](ONCHAIN_LIMITS.md)).

| Area | What | Status |
|---|---|---|
| Spend Permissions | Built on Coinbase Spend Permissions (`SpendPermissionManager`), an audited contract deployed on Base and Base Sepolia. Leeway does not write its own session-key module | ✅ in the package, opt-in |
| Owner signs once | The owner's wallet signs one readable EIP-712 permission: token, allowance, period, start, end. The agent key is only the spender | ✅ in the package, opt-in |
| Enforced by the contract | The contract refuses anything above the allowance in a period, outside the time window, or after the owner revokes. All off-chain policy keeps running on top | ✅ in the package, opt-in |
| Safe rollout | Behind a flag, off by default. With the flag on and no valid permission, spends are refused, never routed around it | ✅ |
| End-to-end test | From the owner's signature to a refused over-limit spend, a new period and a revoke ([E2E-ONCHAIN.md](E2E-ONCHAIN.md)). On a local fork of Base Sepolia against the deployed SpendPermissionManager code (`npm run test:onchain-e2e`): every step passed on 2026-12-06. On Base Sepolia itself, with faucet funds and a public bundler ([E2E-0.8.md](E2E-0.8.md)): the owner's step | ✅ e2e on fork: done · 🧭 live testnet run: owner step |

### Distribution: be where agents and developers already look 🔨

Most people find MCP servers through a registry, a directory or a one-click button, not through a repository. This moved up from "after 0.8": the official MCP Registry and Glama list Leeway; the curated lists do not yet.

| Area | What | Status |
|---|---|---|
| npm release | 1.5.2 is on npm (needed before any registry listing: the registry checks the npm package) | ✅ |
| Official MCP Registry | `server/server.json` is published as `io.github.Leeway-mcp/leeway-mcp` under a clear title, so Leeway is not confused with unrelated servers that use the same word. Other directories and clients read from this registry. Owner steps: [docs/REGISTRY.md](REGISTRY.md) | ✅ listed since 1.4.0 · 1.5.2 latest (2026-12-16) |
| Directories | Glama lists Leeway ([glama.ai/mcp/servers/Leeway-mcp/Leeway-mcp](https://glama.ai/mcp/servers/Leeway-mcp/Leeway-mcp)) and the README carries its badge, the backlink awesome-mcp-servers asks for. Still to do: PulseMCP (paused, reads the registry), mcp.so, Smithery (curated directory only, no submissions), and a pull request to awesome-mcp-servers. Paste-ready entries and owner steps: [docs/distribution/](distribution/README.md) | ✅ Glama · 🔨 the others: entries ready |
| Claude plugin | A Claude Code plugin ([`claude-plugin/`](../claude-plugin/README.md)) that runs the MCP server read-only with a short "check before you pay" skill, plus `/leeway-status` and `/leeway-policy`, installed from our own GitHub marketplace. Anthropic's directory does not generally accept crypto software, so it is not submitted there ([design notes](design/claude-plugin.md)) | ✅ 1.0.0 |
| Guard in stores | Guard 0.4.2 is in the Chrome Web Store and Firefox Add-ons (checked 2026-12-19) | ✅ 0.4.2 |

### Approval cards where users already are 🔨

The owner should approve from the app they already have open, with the same simulation summary everywhere, and through no channel the agent can reach.

| Area | What | Status |
|---|---|---|
| Telegram | Approval card with simulation summary and buttons | ✅ |
| Slack, Discord, email | Same content as the Telegram card, plus one-time signed decision links; with an owner key, approving still needs the owner's passphrase | ✅ (0.9) |
| Passkey approvals | Approve from a decision link with a passkey on the device you hold (Face ID, Touch ID, Windows Hello, a security key, or a phone via QR): the passkey signs a challenge bound to the exact request, phishing-resistant, verified again when the approval is used. Owner's own server as the relying party, no relay. Internal red team AH done and fixed; needs a re-check, a real-device test and an owner-signed revocation anchor before leaving preview ([design](design/passkey-approvals.md)) | 🟡 preview · 1.3.0 (on npm in 1.4.0, `LEEWAY_PASSKEY=preview`) · red team AH fixed |
| Process isolation | Docker and systemd setups that run the server as a separate user, so a coding agent with a shell cannot touch its files (threat model L2) | ✅ setups (0.9) · 🟡 image: smoke test fixed in 1.0.1, attestation not checked by the maintainers |
| Approve from the chat client | `LEEWAY_ELICIT=preview` (stdio, off by default): a parked spend asks the MCP client, through MCP URL-mode elicitation, to open the owner's own decision page; approving there needs the owner passphrase, and the client's "accept" approves nothing. Clients that declare URL mode today: Claude Code 2.1.287+, VS Code 1.107+ ([design](design/elicitation-approvals.md)) | 🟡 preview · 1.3.0 (on npm in 1.4.0) · red team AI fixed |

### Measurement 🔨

| Area | What | Status |
|---|---|---|
| Public weekly metrics | [leeway.icu/metrics.html](https://leeway.icu/metrics.html), fed by [`community/metrics/`](../community/metrics/README.md): GitHub stars, forks, open issues and pull requests, contributors and commits; npm versions and weekly downloads; Guard users where the stores show them; burns and holders. Each value carries its source link and fetch time; a value we cannot read is shown as not available, never estimated. A scheduled job refreshes it every Monday. Directory listings and site visitors are not tracked yet | ✅ page and weekly job (first snapshot 2026-12-04) |
| Site analytics | Private, privacy-first analytics from the web server's own logs: IPs shortened before writing, 30-day retention, no cookies, no tracking scripts | 🔨 |

The server itself sends no telemetry, and that stays the default. Any opt-in usage signal would be discussed in public first. The OpenTelemetry export (1.2.0, opt-in, [OTEL.md](OTEL.md)) is not one: it sends decisions only to a collector the owner runs and names in the server's environment, never to us.

### Community and site 🔨

| Area | What | Status |
|---|---|---|
| Activity seasons | Seasons with a public leaderboard. Points come only from things anyone can verify. Dates, point values and prizes are announced before a season opens | 🔨 |
| Community survey | A short survey that feeds what we build next | 🔨 |

Token work (burns, Break Leeway, the treasury, Crew Pass) has its own section: [$LEEWAY token track](#leeway-token-track).

### In development 🔨

Being built on their own branches. Not shipped and not on npm; each one ships only after tests, a hands-on review and, where it touches money, a red-team pass. The items that were listed here last (the stop switch, watch, the allowance watchdog and alerts, the agent key in the OS keystore, the circuit breaker) are in 1.9.0, above. Nothing else is listed right now.

## Next 🧭

### 1.0 follow-ups · signers out of preview, distributed-team grants 🧭

| Area | What | Status |
|---|---|---|
| Adapters | Leeway's checks inside the frameworks agents are built with: Vercel AI SDK, OpenAI Agents SDK, LangChain, Coinbase AgentKit (`leeway-mcp/adapters`, [ADAPTERS.md](ADAPTERS.md)); Mastra (a parked spend as a Mastra tool suspension) and Google ADK for TypeScript (as an ADK tool confirmation), tested against `@mastra/core` 1.87.0 and `@google/adk` 2.5.0 with scripted models | ✅ 1.0.0 · Mastra, ADK: ✅ 1.1.0 · on npm in 1.4.0 |
| ElizaOS adapter | `leeway-mcp/adapters/eliza`: an ElizaOS plugin whose actions replace plugin-evm / plugin-wallet signing with calls to the Leeway MCP server (the key stays in Leeway; the plugin refuses a character that holds a wallet key), a parked spend as ElizaOS's own confirmation (`requireConfirmation`) that only lets the plugin look again in Leeway; tested against `@elizaos/core` 2.0.5 with a scripted planner ([ADAPTERS.md](ADAPTERS.md#elizaos-preview)) | 🟡 preview · 1.3.0 (on npm in 1.4.0) |
| Python adapters | `leeway-guard` (Python): the guard over MCP with the OpenAI Agents SDK and LangChain mapped to their own interrupts, Pydantic AI to its deferred tool calls (1.2.0), and CrewAI, which has no tool-call interrupt, to a structured `pending_owner_approval` result and a re-run once the owner approved (1.2.0); idempotency keys equal to the JS adapters' ([python/leeway-guard](../python/leeway-guard/README.md)) | 🟡 preview · in the repo (0.2.0), PyPI publish pending |
| Leeway Verified | Out of preview in 1.0: per-payment attestations of which policy guarded a payment, under an open spec (v1, with test vectors) with a free verifier anyone can run. Not a certification | ✅ 1.0.0 |
| Team version | Out of preview in 1.0.0: one policy for several agents and several owners, self-hosted first (multi-agent budgets shipped in 0.9; team approvals were a preview in 0.9): the roster anchored in the ledger and changed only by the team's quorum, votes signed on each owner's machine, `team log` with offline signature checks, [TEAM.md](TEAM.md). Still a preview: grants and sessions for a distributed team, in 1.0.2 behind `LEEWAY_TEAM_GRANTS=preview` (off by default): proposals voted on from each approver's machine with the team-approvals vote format, revocation by any one approver, everything in the ledger ([TEAM.md section 7](TEAM.md#7-grants-and-sessions-for-a-distributed-team-preview-off-by-default), [design note](design/team-grants.md)) | ✅ 1.0.0 · 🔨 distributed-team grants: preview in 1.0.2 |
| Pluggable signers | Out of preview once tested live against Privy, Turnkey and Safe (and CDP for the `cdp` signer, in 1.1.0). Provider APIs re-checked on 2026-12-06, a record/replay E2E harness runs offline in `npm test`, and `doctor` checks a signer's provider-side setup without signing; the live testnet run is the owner's step ([E2E-SIGNERS.md](E2E-SIGNERS.md)) | 🔨 harness ready · live run pending |

### More payment protocols 🧭

Budget sessions shipped for x402 in 0.7.5. Next on the payments side:

| Area | What | Status |
|---|---|---|
| Docs in market language | A side-by-side of how budget sessions relate to sessions and mandates in other payment protocols: [MARKET.md](MARKET.md) (plain-English mapping, honest gaps, site follow-up proposal) | 🔨 drafted, pending review |
| More protocols | MPP (Machine Payments Protocol) `charge` payments under the same policy as x402, as a preview behind `LEEWAY_MPP=preview` ([MPP.md](MPP.md)); Tempo and Stripe methods stay refused until reviewed ([E2E-MPP.md](E2E-MPP.md)) | 🟡 1.0.0 (preview) · e2e against a local reference server: done · live run: owner step |
| Paid MCP tools | Leeway as the payer for x402-priced MCP tool calls (`@x402/mcp` hook, `leeway-mcp/adapters/x402-mcp`; any MCP SDK client): Leeway checks the price with the server itself, pays through the `x402_pay` gate, parks a pay-to switch or a raised price, one payment per call by idempotency key; preview behind `LEEWAY_PAID_MCP=preview` ([design](design/paid-mcp-tools.md), [example](../examples/paid-mcp/)). Needs a hands-on red team before any release | 🟡 preview · 1.3.0 (on npm in 1.4.0) · red team AJ fixed |

### Robinhood stocks as a niche demo 🧭

The stock-token support was built in 0.7.3 and is on npm since 0.7.4. We present it as protection against overpaying (Parity Guard), not as "an agent that trades stocks": stock tokens are not available to US residents, and their legal status varies by country.

| Area | What | Status |
|---|---|---|
| Demo | A short, reproducible demo of Parity Guard refusing a tokenized-stock buy above the band and failing closed on a stale feed: [demos/PARITY_GUARD.md](demos/PARITY_GUARD.md), offline on recorded fixtures, run by `npm test` | ✅ |
| Registry upkeep | `npm run robinhood-stocks` keeps the token list checked against the issuer's on-chain factory. Last run 2026-12-05: the five registry entries verify; 27 more eligible tokens were proposed and await a human review before any is added | ✅ |

## After 🧭

### External audit, right after 0.8 🔨

| Area | What |
|---|---|
| Status | 🔨 scope package drafted ([docs/audit/](audit/SCOPE.md): scope, invariants, request-for-quote text), firm not chosen |
| Scope | The policy engine, the execution gate, the approval paths (all channels and the owner key) and the 0.8 on-chain integration. So far reviewed internally, including by the project's own red-team agent runs; not by an external auditor (threat model L13) |
| Output | The report published in the repository; findings and fixes listed in the changelog |
| Bug bounty | Break Leeway, paid in $LEEWAY, is next on the [token track](#leeway-token-track); rules and scope are on [leeway.icu/break-leeway.html](https://leeway.icu/break-leeway.html), amounts are announced at launch. Until then, rewards stay discretionary as described in [SECURITY.md](../SECURITY.md) |

### Pluggable signers 🧭

Leeway decides and records; the wallet you already trust signs. Policy, simulation, approvals and the ledger stay the same whichever signer is used.

| Signer | Plan |
|---|---|
| Coinbase Spend Permissions | 0.8, in the package since 0.9.0 as an opt-in; e2e on a fork done, live testnet run pending (above) |
| Any wallet, through Leeway Firewall | ✅ shipped in 0.9 (above) |
| Safe | Preview in 0.9: the AllowanceModule (`safe-allowance`) and proposals the owners sign (`safe-propose`). Preview in 1.0.1, tested against a mocked modifier only: a Zodiac Roles modifier (`safe-roles`): the agent key is a member of one role the owners scoped, Leeway calls `execTransactionWithRole` behind the same gate, fails closed on any role, wiring or permission mismatch, and records the role in the ledger ([design/signers-zodiac.md](design/signers-zodiac.md)); live run pending ([E2E-SIGNERS.md](E2E-SIGNERS.md)). Next: a write path to the Safe Queue Service once Safe announces a sunset for the Transaction Service endpoints |
| Privy, Turnkey | Preview in 0.9: their server wallets as signers, with Leeway's checks running before the signing request and the signed transaction checked before broadcast. E2E harness and live-run checklist ready ([design/signers-e2e.md](design/signers-e2e.md), [E2E-SIGNERS.md](E2E-SIGNERS.md)) |
| Coinbase Developer Platform Server Wallet | Preview, in 1.1.0 (on npm in 1.4.0), off by default: `LEEWAY_SIGNER=cdp`, a CDP v2 EVM account signs (or signs and sends) behind the same gate; Leeway's idempotency key maps to CDP's `X-Idempotency-Key`; `doctor` reports the CDP policies. Tested against a mock CDP API built from the docs (synthetic cassettes); live run pending ([E2E-SIGNERS.md](E2E-SIGNERS.md#2b-coinbase-developer-platform-base-sepolia)) |

### Later ideas 🧭

| Area | What |
|---|---|
| Try in 60 seconds | Local demo: ✅ in 1.2.0 (on npm in 1.4.0). `leeway-mcp try` runs a scripted agent against the real policy engine and tools, offline, on a throwaway ledger: micro-payments, an approval you answer in the terminal, a denylisted merchant, a prompt injection, `verify_ledger` ([TRY.md](TRY.md)). Still later: a remote testnet-only sandbox (tool profiles and the `init` wizard shipped in 0.7.5). Real money stays local-first |
| Recipient pinning on chain | On-chain recipient limits once an audited router is deployed |

## $LEEWAY token track

$LEEWAY is the community token of Leeway (Robinhood Chain, chain ID 4663, contract `0x5be29ba60b02e87e50c50b7a75b28cba204ab986`). Leeway MCP and Leeway Guard stay free, open source (MIT) and never require it. The token is used where anyone can check it on chain: paying for work, and paying for hosted services by burning it. Anything we sell for $LEEWAY is burned: sent to `0x…dEaD` and shown on the burn ledger. Nothing is sold for it yet; the first planned case is the Radar alerts bot below.

Status keys for this section: ✅ live · ⏭ next (being prepared, opens first) · 🔜 coming soon (no date) · 🧭 planned

| Item | What | Status |
|---|---|---|
| Launch on Pons | $LEEWAY live on Pons, the launchpad on Robinhood Chain (December 2026); pool LEEWAY/WETH on Pons V3 | ✅ live |
| Live burn ledger | Every transfer to `0x…dEaD`, the total and each transaction, read from the chain at [leeway.icu/#burns](https://leeway.icu/#burns) | ✅ live |
| "What $LEEWAY does and doesn't" page | One plain page: what the token is used for, what it is not used for, and how to check each claim on chain, at [leeway.icu/token.html](https://leeway.icu/token.html) | ✅ live |
| Break Leeway | A bug bounty paid in $LEEWAY for proven ways around Leeway's limits and approvals. The page with rules and scope is up at [leeway.icu/break-leeway.html](https://leeway.icu/break-leeway.html) and private reporting through [SECURITY.md](../SECURITY.md) is open; reward amounts are announced at launch | ⏭ next |
| Break Leeway Round 1 | A one-time ranked contest against the 1.0.x package, Leeway Firewall and Leeway Guard (Crew Pass once it ships): hunters earn points for verified findings reported privately during a fixed window (Critical 100, High 40, Medium 15, Low 5, +20% for a PoC with a fix), a public leaderboard shows redacted standings, and the top 3 by points receive $LEEWAY prizes from the owner. The program, every scoreboard update and the top-3 payout file are signed with the pinned owner key and verifiable by anyone (`community/bounty/`). Rules: [BREAK_LEEWAY.md](BREAK_LEEWAY.md); design: [design/break-leeway-round.md](design/break-leeway-round.md). Prizes are decided (1st 1,750,000 · 2nd 1,050,000 · 3rd 700,000 $LEEWAY, paid by the owner after the round) and the dates are not; the site shows dates and amounts only from the owner-signed program (CI) | ⏭ next |
| Treasury run through Leeway | The community treasury spends through Leeway itself: limits in code, human approvals, and a public ledger anyone can verify. [leeway.icu/treasury.html](https://leeway.icu/treasury.html) shows "setup in progress" until the treasury address is published ([docs/TREASURY.md](TREASURY.md)) | ⏭ next |
| Radar alerts bot | A hosted bot that sends Spend radar alerts, priced in $LEEWAY; prices not set yet. Every payment is burned. The code stays MIT, so anyone can run their own. Code and tests are in `community/radar-bot` ([docs/RADAR_BOT.md](RADAR_BOT.md)); prices are not set, so it takes no payment yet, and USDC payment is planned | ⏭ next |
| Leeway Crew Pass | Hold $LEEWAY to unlock Wallet Watch (Telegram alerts for risky activity on your wallets), agent alerts and "Guarded by Leeway" agent profiles, through @LeewayProBot. No staking, no lockups: tokens stay in the holder's wallet and one free message signature proves it is theirs. Access only, nothing is paid out. Leeway MCP and Guard stay free for everyone. Live in beta since 2026-12-11 ([leeway.icu/crew.html](https://leeway.icu/crew.html), [design](design/crew-pass.md)) | ✅ live (beta) |
| Tracker listings | CoinGecko and CoinMarketCap listing applications | 🧭 planned |
| Deeper liquidity | More DEX pools and aggregators | 🧭 planned |
| First Break Leeway payout, public treasury ledger | The goal for this phase: a first bounty paid from the Break Leeway pool, and the treasury ledger published and verifiable on [leeway.icu/treasury.html](https://leeway.icu/treasury.html) | ⏭ next |

Nothing in this section is a promise of returns or of a price. Not financial advice.

## Not doing

- Holder rewards: no payouts for holding, no epochs, nothing "hold-to-earn".
- Revenue share, or buybacks of the token from revenue.
- No holder rewards of any kind: no staking, no yield, no payouts and no points for holding $LEEWAY (dropped by the owner on 2026-12-09; `leeway.icu/rewards.html` is a noindex notice).
- Requiring the token for Leeway MCP or Leeway Guard.
- A launchpad.

## Principles

1. Limits live in code, never in the prompt.
2. Every signing path goes through one gate: simulate, policy, approval, sign, record.
3. Local first: Guard never sends what the user does to a server; the ledger stays on the owner's machine.
4. Every release ships with tests that run offline, plus live checks that skip cleanly when the network is flaky.
