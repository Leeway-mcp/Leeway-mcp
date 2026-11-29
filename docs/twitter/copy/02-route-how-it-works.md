# Post 02 · The route: how Leeway works (video `creatives/route/leeway-route-16x9.mp4`, 22 s)

Pillar: product education. Goal: after the intro (post 01), show what the system actually does, step by step.
Style: nautical chart (Voyage section of the landing), different from the 3D intro.
Statics for replies: `creatives/route/poster-captain.jpg`, `creatives/route/poster-capabilities.jpg`.

## Main post (short, ≤280)
```
What happens when your AI agent wants to spend money?

With Leeway, one request passes five checkpoints:

01 The agent asks
02 Simulated on live chain
03 Checked against your limits
04 You approve in Telegram
05 Signed and recorded

Then it sails.
```

## Reply 1 (links here)
```
21 MCP tools for Claude, Cursor and any agent: swaps, x402 payments, tokenized stocks, smart accounts, 7 chains.

The model never sees a private key.

Open source: github.com/Leeway-mcp/Leeway-mcp
```

## Long version (Premium)
```
What happens when your AI agent wants to spend money?

With Leeway, every request sails the same route:

01 · The agent asks
A typed MCP tool call. Bad arguments are rejected before anything runs.

02 · Simulate
The exact transaction is dry-run on live chain state: assets in and out, approvals, reverts, token risk. Drainers die here.

03 · Policy
Per-transaction limit, daily budget, allowlists. In code, not in a prompt, so no model can talk its way past them.

04 · Ask the captain
Over your line? It waits for you in Telegram. Approve or Deny, bound to the exact parameters, single use, 15 minutes.

05 · Sign and record
Only now the wallet signs, an EOA or an ERC-4337 smart account, and the spend lands in the ledger.

21 MCP tools. Swaps, x402 payments, tokenized stocks, 7 chains. Open source.

Give your agents leeway, not a private key.
```

## Thread version
1. (video)
```
What happens when your AI agent wants to spend money?

One request. Five checkpoints. Then it sails. 🧵
```
2.
```
01 · The agent asks

A typed MCP tool call from Claude, Cursor or any agent: execute_swap, send_transaction, x402_pay.

Bad arguments are rejected before anything runs.
```
3.
```
02 · Simulate

The exact transaction is dry-run on live chain state.
What leaves, what arrives, which approvals, does it revert, how risky is the token.

Drainer patterns get blocked right here.
```
4.
```
03 · Policy

Per-tx limit. Daily budget. Allowlists. Denylists.

Your rules live in code. A prompt injection can't negotiate with an if-statement.
```
5. (poster-captain.jpg)
```
04 · Ask the captain

Anything over your line is parked and sent to you in Telegram.

Approve or Deny. Bound to the exact parameters, single use, expires in 15 minutes.
```
6.
```
05 · Sign and record

Only now does the wallet sign: a plain EOA or an ERC-4337 smart account with atomic batches.

Every spend lands in the ledger. The key never leaves your server.
```
7. (poster-capabilities.jpg)
```
21 MCP tools. Swaps, x402 payments, tokenized stocks, smart accounts, 7 chains.

Open source, MIT.

Give your agents leeway, not a private key.
github.com/Leeway-mcp/Leeway-mcp
```

## Claim → source
| Claim | Source |
|---|---|
| 5 steps, typed call, bad args rejected | README "How it works" 1-5 |
| eth_simulateV1, assets, approvals, reverts | README step 2, server/src/onchain.js |
| per-tx, daily, allowlist, denylist | README step 3, server/src/policy.js |
| Telegram, hash-bound, 15 min, single use | README step 4, server/src/approvals.js |
| EOA or ERC-4337, atomic, ledger | README step 5, server/src/wallet.js |
| 21 tools, 7 chains, x402, tokenized stocks | README tools and chains |
| Values in the video ($100 / $500 / $150) | Example values, labelled in the video |
