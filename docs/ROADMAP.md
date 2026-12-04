# Leeway engineering roadmap

Leeway has two products on one engine: **Leeway MCP** (a policy-guarded wallet for AI agents) and **Leeway Guard** (a browser extension that shows what a transaction or signature really does). The direction stays the same in every release: the agent gets more autonomy only when the owner gets more control and better proof.

Status keys: ✅ shipped · 🔨 in progress · 🧭 planned

Last updated 2026-12-04. This page gives order, not dates: "Now" is being built, "Next" follows it, "After 0.8" comes after that. Nothing below has a promised ship date.

## Where we are

| Area | State |
|---|---|
| Leeway MCP | 0.7.2 security release live on npm (`npx -y leeway-mcp`); 0.7.3 (Robinhood stock tokens under Parity Guard, one-click installs) is in `main` and goes to npm next |
| Leeway Guard | 0.3 in the code; the store update is pending |
| Robinhood Chain | Read support in the server, merged to `main` |
| Trust baseline | Private vulnerability reporting, a public threat model, OpenSSF Scorecard, provenance publishing, Dependabot |
| $LEEWAY community tools | Holder rewards engine and page, hardened payout runner, provably fair contest draw |

## Shipped ✅

### 0.6 · Control & Proof ✅

| Area | What | Status |
|---|---|---|
| Policy v2 | Velocity limits (`LEEWAY_MAX_TX_PER_HOUR`, `LEEWAY_MAX_MICRO_PER_HOUR`); per-counterparty daily budgets (`LEEWAY_COUNTERPARTY_LIMITS`) | ✅ |
| Proof ledger | Append-only JSONL, SHA-256 hash chain, 30-day history, `verify_ledger`, cross-process lock | ✅ |
| Allowance hygiene | `list_allowances` (REVOKE / REVIEW / OK), `revoke_allowance` through the normal execution gate | ✅ |
| Guard 0.2 | Address-poisoning detector (look-alike recipients), local recipient memory | ✅ |

### 0.7 · Delegation ✅

Goal: fewer taps for the owner without giving up control. Live on npm as `leeway-mcp` 0.7.0: `npx -y leeway-mcp`.

| Area | What | Status |
|---|---|---|
| Spend grants | Time-boxed, scoped grants: the owner approves once "up to $X to counterparty Y for N hours"; matching spends pass without a new prompt, everything else still asks. Grants never override a deny, never cover tokenized-stock buys, are revocable and recorded in the ledger | ✅ |
| Approval UX | The Telegram approval message carries the simulation summary (what leaves, what arrives, risk) and offers Approve once / Approve + $X grant (x402: start a budget session) / Deny | ✅ |
| Ledger performance | Evaluation keeps an in-memory index and reads only what was appended since the last call | ✅ |
| Owner console | `leeway-mcp doctor` (config, RPC, approval channel, ledger integrity) and a read-only local dashboard on the HTTP transport, protected by the owner token | ✅ |

### 0.7.1 · Fixes ✅ in the repository

| Area | What | Status |
|---|---|---|
| x402 v2 | `x402_quote` reads v2 payment requirements from the `PAYMENT-REQUIRED` header and shares one parser with `x402_pay`; only USDC on Base / Base Sepolia is priced in USD, other assets are listed unpriced instead of guessed | ✅ |
| Cross-process grant claims | Two Leeway processes sharing one ledger (stdio + HTTP) can no longer both spend the same grant | ✅ |
| Token-scoped swap grants | A swap grant covers one sold token on one chain, not every swap | ✅ |
| Docs accuracy | Tool examples and policy docs match what the code returns | ✅ |

Published to npm in 0.7.2 (CI checks that site install claims match npm).

### Leeway Guard 0.3 ✅ in code · store update pending

Look-alike check on Permit / Permit2 spenders and typed-data recipients; EIP-5792 `wallet_sendCalls` batches decoded, simulated and judged call by call; NFT `setApprovalForAll` verdicts with the collection name. Offline unit tests run in CI.

### Robinhood Chain read support ✅ merged to `main`

Chain `robinhood` (chain ID 4663): balances, gas, `scan_token`, `swap_quote` (KyberSwap) and `simulate_tx` against the public RPC. Execution stays off unless the owner opts in with `LEEWAY_EXECUTION_CHAINS=robinhood`, like every mainnet. Known gaps are written in the changelog: no DefiLlama prices for the chain, and no GoPlus approval index, so `list_allowances` reads only the pairs passed. Tokens without third-party security data get a limited on-chain scan that is labelled as such and never scores.

### Trust and security baseline ✅

| Area | What | Status |
|---|---|---|
| Reporting | [SECURITY.md](../SECURITY.md): private reporting through GitHub or email, response targets, scope, safe harbour | ✅ |
| Threat model | [docs/THREAT_MODEL.md](THREAT_MODEL.md): assets, trust boundaries, threats mapped to code, and the known limitations | ✅ |
| Supply chain | Actions pinned by commit SHA, least-privilege workflow permissions, OpenSSF Scorecard workflow, npm publishing from a GitHub Release with provenance and an SBOM, Dependabot for npm and Actions | ✅ |
| Dependencies | No known vulnerable dependencies in the lockfiles | ✅ |

### Community · $LEEWAY ✅

$LEEWAY is live on Pons (Robinhood Chain, chain ID 4663, contract `0x5be29ba60b02e87e50c50b7a75b28cba204ab986`). The same principle as the product applies: every distribution is computed from public chain data by open-source code, so anyone can re-run it and get the same numbers.

| Area | What | Status |
|---|---|---|
| Holder rewards engine | `community/rewards`: time-weighted average balance per epoch from public `Transfer` logs, published exclusions, per-wallet cap, exact rounding, hash-chained epoch manifests | ✅ |
| Independent re-implementation | A second, independent implementation of the rewards math: zero differences on chain data | ✅ |
| Rewards page | `leeway.icu/rewards.html`: how rewards work, eligibility checker by address, past epochs with manifest hashes | ✅ |
| Payout runner | Owner-run, dry run by default, manifest and treasury checks, resume journal so a crash never pays anyone twice; hardened after review | ✅ |
| Provably fair contest | Entry list committed before the draw, winners derived from a future Robinhood Chain block hash, reproducible with one command | ✅ code |
| Site honesty | Placeholder content removed, simulations labelled, install claims checked against npm in CI | ✅ |

Reward pool, epoch length and contest parameters are owner decisions, announced before anything goes live.

## Now 🔨

### 0.7.2 · Security hardening of approval paths ✅ (on npm)

| Area | What | Status |
|---|---|---|
| Token allowances | A request that grants a token allowance always needs a human decision; no grant or automatic rule covers it | ✅ |
| Owner-signed approvals | With an owner key, approvals are signed by the owner, so an agent running on the same machine cannot approve its own request (full isolation: Docker / separate OS user, in review) | ✅ |
| Expiry | Approved requests expire if they are not used in time | ✅ |

Reports about approval paths go through [SECURITY.md](../SECURITY.md), never public issues.

### 0.8 · On-chain enforcement 🔨 (local integration branch `next/0.8`, unreleased)

Today the server enforces its limits on itself ([threat model](THREAT_MODEL.md), limitation L1). 0.8 moves the most important limit, "at most X per period", onto the chain. Design: [design/0.8-onchain-limits.md](design/0.8-onchain-limits.md). Guide: [ONCHAIN_LIMITS.md](ONCHAIN_LIMITS.md). Integrated on top of the 0.7.5 candidate: funded spends pass the same policy gate (strict contract calls, authority checks, approvals, ledger). Waiting for the owner's Base Sepolia end-to-end run ([E2E-0.8.md](E2E-0.8.md)).

| Area | What | Status |
|---|---|---|
| Spend permissions | The owner's funds stay in the owner's Coinbase Smart Wallet / Base Account; the agent is only the spender of a Coinbase SpendPermission: min(daily limit, hard cap) USDC per day, 7-day term, enforced on chain even if the server is compromised. Covered spends pull and pay in one atomic batch; the rest goes to owner approval | ✅ built behind `LEEWAY_ONCHAIN_LIMITS=spend-permissions`, unreleased · next: end to end with a real passkey wallet on Base Sepolia |
| Owner signing page | Static `leeway.icu/permit.html`: shows the permission, signs it with the owner's wallet (EIP-6963 or Base Account SDK), revoke mode | ✅ built, browser-tested with a stub wallet |
| Status and reconciliation | On-chain allowance, remaining, reset, expiry, renewal reminder and ledger match in doctor, dashboard, Telegram and an MCP tool | ✅ built |
| Recipient on chain | Coinbase SpendRouter pins the recipient in the permission | ⏳ waits for SpendRouter to be deployed |
| More tokens and wallets | ETH and other tokens (allowance in token units), EOA owners (one setup transaction) | planned |
| Paymaster policy | Sponsored gas only for `spend` and allowlisted targets | planned |
| Multi-chain execution | Mainnet chains opt-in per chain with separate limits | planned |

### Community and site 🔨

| Area | What | Status |
|---|---|---|
| Activity seasons | Seasons with a public leaderboard. Points come only from things anyone can verify (holding over time, public GitHub contributions, channel membership, the survey). Dates, point values and prizes are announced before a season opens | 🔨 |
| Community survey | A short survey that feeds what we build after 0.8 | 🔨 |
| Token burns | $LEEWAY sent to `0x…dEaD` in on-chain transfers; the current total, share of supply and every transfer are on the live ledger at [leeway.icu/#burns](https://leeway.icu/#burns), read from Robinhood Chain (snapshot: `site/token/burns.json`). More burns are planned | 🔨 |
| Site analytics | Private, privacy-first analytics from the web server's own logs: IPs shortened before writing, 30-day retention, no cookies, no tracking scripts | 🔨 |

## Next 🧭


### Tokenized Robinhood stocks 🧭

Research is done ([docs/research/robinhood-chain-equities.md](research/robinhood-chain-equities.md)). The equities tools gain Robinhood stock tokens on Robinhood Chain:

| Area | What |
|---|---|
| Registry | Entries generated from the issuer's on-chain factory, starting with TSLA, AAPL, NVDA, SPY and MSFT; no address enters without an on-chain read |
| Prices | Chainlink reference feeds read on chain, adjusted by each token's `uiMultiplier()` for splits and dividends |
| Parity Guard | The existing guardrails (market hours, Parity Guard, position caps) extended to these tokens, failing closed on a stale feed or a paused token |
| Execution | Stays opt-in per chain, as on every mainnet |

## After 0.8 🧭

| Area | What |
|---|---|
| One-click installs | Install links for Cursor and VS Code, a Claude Desktop bundle |
| Listings | Official MCP Registry and Smithery |
| External audit | First external security audit of the policy engine, execution gate and Guard (so far reviewed internally and by independent agents, threat model L13) |
| Approval webhook templates | Ready-made email, Slack and Discord templates on top of the existing HMAC-signed approval webhooks |

## Principles

1. Limits live in code, never in the prompt.
2. Every signing path goes through one gate: simulate, policy, approval, sign, record.
3. Local first: Guard never sends what the user does to a server; the ledger stays on the owner's machine.
4. Every release ships with tests that run offline, plus live checks that skip cleanly when the network is flaky.
