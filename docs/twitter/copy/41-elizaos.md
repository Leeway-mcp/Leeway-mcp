# 41 · ElizaOS plugin (preview): post after release

**Post after release:** only after the leeway-mcp version that ships `leeway-mcp/adapters/eliza` (planned 1.3.0) is on npm **and** the ElizaOS tutorial is on `main` (the links point to `main`; before the merge they are 404). Owner's call, like every release post.
Creative: none. X: text only.
Counts: X weighting, every URL counted as 23. Telegram: a plain message (under the 1,024 caption limit too).
Handle: `@elizaOS`. Checked 2026-12-08: a June 2025 report (Bitrue, "ElizaOZ's Official X Account and Founder Suspended") names @elizaOS as the project's official handle; later reports say X restored it at the end of 2025. x.com itself could not be opened from here (HTTP 402), and the elizaOS README and docs link no X account. **Open x.com/elizaOS before posting** and check it is the active official account; if not, drop the tag. In Telegram the handle is written as text (no tag).
Not claimed: that the plugin was tested with a live model or the `@elizaos/agent` planner loop (a scripted planner drives core's executor), ElizaOS 1.x support, mainnet use or real funds (Base Sepolia, a fresh key holding nothing), that ElizaOS endorses or lists it, audits. No "independent". It is a preview.

## X · short (no Premium) · 279 / 280
```
Leeway for ElizaOS (preview). @elizaOS

A plugin in place of plugin-evm's transfer and swap: the wallet key stays in Leeway, never in the character.

Over the limit: refused. Parked: an ElizaOS confirmation. A "yes" never approves it; only the owner can.

https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/elizaos.md
```

## Telegram · 945 characters
```
Leeway for ElizaOS (preview)

A plugin that puts Leeway in front of an ElizaOS agent's wallet:

• Use its actions instead of the transfer and swap actions of plugin-evm / plugin-wallet. Every spend is a call to the Leeway MCP server: limits in code, the owner's approval above them, a hash-chained ledger.
• The wallet key stays in Leeway. The plugin refuses to start if the character holds one (EVM_PRIVATE_KEY and the like).
• A spend Leeway parks becomes ElizaOS's own confirmation. The user's "yes" only makes the agent check again; the spend goes out once, after the owner approves it in Leeway.
• Every spend carries an idempotency key: a retry after a timeout gets Leeway's recorded result, not a second payment.

Tested against ElizaOS core 2.0.5 with a scripted planner (no model, testnet). Preview: a live model's planner loop is not covered yet.

5-minute tutorial: github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/elizaos.md
```

## Claims → source
| Claim | Source (branch `feat/adapter-eliza`) |
|---|---|
| A plugin used in place of plugin-evm's transfer and swap (and plugin-wallet's); every spend is a call to the Leeway MCP server | server/src/adapters/eliza.js (actions LEEWAY_SEND_TRANSACTION, LEEWAY_EXECUTE_SWAP, LEEWAY_X402_PAY, LEEWAY_POLICY_CHECK; similes TRANSFER, EVM_TRANSFER_TOKENS, SWAP, …); docs/ADAPTERS.md "ElizaOS (preview)", What it replaces |
| The wallet key stays in Leeway, never in the character; the plugin refuses to start if the character holds one | eliza.js `leewayElizaPlugin` init, `ELIZA_KEY_SETTINGS`; test/adapters-eliza.js (init refusal; real Leeway with a key it made, key not found on the agent side); test/adapters-frameworks.js (real @elizaos/core 2.0.5: character, settings, tools, providers, composed state, callbacks, results, cache, env) |
| Over the limit: refused | test/adapters-eliza.js and test/adapters-frameworks.js (hard cap); docs/tutorials/elizaos.md step 3 |
| Parked: an ElizaOS confirmation; a "yes" never approves it, only the owner can; sent once after the owner approves | eliza.js (core `requireConfirmation`, then the guard's approval_status check); test/adapters-eliza.js and test/adapters-frameworks.js ("yes" too early → nothing sent; owner approves → sent once; owner denies → refused); tutorial step 5 |
| Every spend carries an idempotency key; a retry after a timeout gets Leeway's recorded result | eliza.js `elizaCallKey` + server/src/adapters/index.js `idempotencyKeyFor`; tests "a spend that timed out" / "outcome unknown, asked again" (same key, one spend) |
| Tested against @elizaos/core 2.0.5 with a scripted planner; live planner loop not covered | test/adapters-frameworks.js header and ElizaOS sections; docs/ADAPTERS.md Known limits; CHANGELOG Unreleased (1.3.0) Known limits |
