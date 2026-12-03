# Leeway engineering roadmap

Leeway has two products on one engine: **Leeway MCP** (a policy-guarded wallet for AI agents) and **Leeway Guard** (a browser extension that shows what a transaction or signature really does). The direction stays the same in every release: the agent gets more autonomy only when the owner gets more control and better proof.

Status keys: ✅ shipped · 🔨 in progress · 🧭 planned

## 0.6 · Control & Proof ✅

| Area | What | Status |
|---|---|---|
| Policy v2 | Velocity limits (`LEEWAY_MAX_TX_PER_HOUR`, `LEEWAY_MAX_MICRO_PER_HOUR`); per-counterparty daily budgets (`LEEWAY_COUNTERPARTY_LIMITS`) | ✅ |
| Proof ledger | Append-only JSONL, SHA-256 hash chain, 30-day history, `verify_ledger`, cross-process lock | ✅ |
| Allowance hygiene | `list_allowances` (REVOKE / REVIEW / OK), `revoke_allowance` through the normal execution gate | ✅ |
| Guard 0.2 | Address-poisoning detector (look-alike recipients), local recipient memory | ✅ |
| Tooling | 24 MCP tools; LF line endings for JS so checks pass on Windows | ✅ |

## 0.7 · Delegation ✅

Goal: fewer taps for the owner without giving up control.

| Area | What | Status |
|---|---|---|
| Spend grants | Time-boxed, scoped grants: the owner approves once "up to $X to counterparty Y for N hours"; matching spends pass without a new prompt, everything else still asks. Grants are revocable, stored with the ledger, visible in reports | ✅ |
| Approval UX | Telegram approval message carries the simulation summary (what leaves, what arrives, risk) and offers Approve once / Approve as a 1-hour grant / Deny | ✅ |
| Ledger performance | Daily index so evaluation does not re-read the full log | ✅ |
| Guard 0.3 | Look-alike check on Permit / Permit2 spenders, EIP-5792 `wallet_sendCalls` batches analysed call by call, NFT `setApprovalForAll` verdicts | ✅ |
| Owner console | `leeway-mcp doctor` (config, RPC, approval channel, ledger integrity) and a read-only local dashboard on the HTTP transport (limits, spend history, grants, pending approvals, ledger status), owner-token protected | ✅ |

## Community · $LEEWAY 🔨

$LEEWAY is live on Pons (Robinhood Chain, chain ID 4663, contract `0x5be29ba60b02e87e50c50b7a75b28cba204ab986`, 1,000,000,000 supply, 18 decimals). The same principle as the product applies: every distribution is computed from public chain data by open-source code, so anyone can re-run it and get the same numbers.

| Priority | Area | What | Status |
|---|---|---|---|
| P1 | Holder rewards engine | `community/rewards`: indexes `Transfer` logs from the public RPC, computes each holder's time-weighted average balance (TWAB) per epoch, so buying right before a snapshot earns almost nothing. Exclusions (Pons curve and pools, team, burn, contracts unless allowlisted), minimum balance, per-wallet cap with redistribution, exact rounding (amounts sum to the pool). Output JSON + CSV with a SHA-256 manifest, each epoch chained to the previous one | ✅ code, reviewed · waiting for pool + treasury |
| P1 | Payout runner | Owner-run, dry run by default: checks the manifest and treasury balance, sends ERC-20 transfers one by one with a resume journal, so a crash never pays anyone twice | ✅ hardened after review |
| P1 | First-tokens contest | Telegram entry bot (`/enter 0x…`, must be in @leewaymcp, one entry per account and wallet), commit of the entry list before the draw, winners picked from a future Robinhood Chain block hash: provably fair, reproducible with one command. Winners are paid by the same runner | 🔨 bot + draw built; review fixes in progress |
| P1 | Rewards page | `leeway.icu/rewards.html`: how rewards work, eligibility checker by address, past epochs with manifest hashes, contest rules, timeline and winners | ✅ live, first epoch pending |
| P1 | Independent review | A second agent re-implements the TWAB math and compares outputs; security review of the payout runner and the bot | ✅ math re-implemented: 0 diffs on chain data |

Owner decisions before going live: reward pool per epoch and the wallet it comes from, epoch length, minimum balance, per-wallet cap, contest prize and number of winners, contest dates, legal wording (no purchase necessary for the contest, restricted regions).

## 0.8 · On-chain enforcement 🔨

Design: [design/0.8-onchain-limits.md](design/0.8-onchain-limits.md). Guide: [ONCHAIN_LIMITS.md](ONCHAIN_LIMITS.md).

| Area | What | Status |
|---|---|---|
| Spend permissions | The owner's funds stay in the owner's Coinbase Smart Wallet / Base Account; the agent is only the spender of a Coinbase SpendPermission: min(daily limit, hard cap) USDC per day, 7-day term, enforced on chain even if the server is compromised. Covered spends pull and pay in one atomic batch; the rest goes to owner approval | ✅ built behind `LEEWAY_ONCHAIN_LIMITS=spend-permissions`, unreleased · next: end to end with a real passkey wallet on Base Sepolia |
| Owner signing page | Static `leeway.icu/permit.html`: shows the permission, signs it with the owner's wallet (EIP-6963 or Base Account SDK), revoke mode | ✅ built, browser-tested with a stub wallet |
| Status and reconciliation | On-chain allowance, remaining, reset, expiry, renewal reminder and ledger match in doctor, dashboard, Telegram and an MCP tool | ✅ built |
| Recipient on chain | Coinbase SpendRouter pins the recipient in the permission | ⏳ waits for SpendRouter to be deployed |
| More tokens and wallets | ETH and other tokens (allowance in token units), EOA owners (one setup transaction) | planned |
| Paymaster policy | Sponsored gas only for `spend` and allowlisted targets | planned |
| Multi-chain execution | Mainnet chains opt-in per chain with separate limits | planned |

## 0.9 · Ecosystem 🧭

| Area | What |
|---|---|
| Distribution | npm publish, official MCP registry, Smithery |
| Audit | External security audit #1 of the policy engine, execution gate and Guard |
| Integrations | Approval webhooks templates (email, Slack, Discord), x402 merchant allowlist presets |

## Principles

1. Limits live in code, never in the prompt.
2. Every signing path goes through one gate: simulate, policy, approval, sign, record.
3. Local first: Guard never sends what the user does to a server; the ledger stays on the owner's machine.
4. Every release ships with tests that run offline, plus live checks that skip cleanly when the network is flaky.
