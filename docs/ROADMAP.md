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

## 0.8 · On-chain enforcement 🧭

| Area | What |
|---|---|
| Session keys | ERC-4337 smart account with on-chain scoped session keys (spend caps, allowed targets, expiry), so limits hold even if the server is compromised |
| Paymaster policy | Sponsored gas only for allowlisted targets |
| Multi-chain execution | Mainnet chains opt-in per chain with separate limits |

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
