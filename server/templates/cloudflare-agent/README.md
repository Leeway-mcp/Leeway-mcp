# Cloudflare Agents x402 client with Leeway (Base Sepolia testnet, preview)

Cloudflare's `withX402Client` (`agents/x402`) pays for MCP tools when its confirmation callback says yes. Here the callback is Leeway: every payment goes through Leeway's limits, approvals and ledger, and the key stays in Leeway. Created by `npx leeway-mcp new cloudflare-agent`. Walk-through: [docs/tutorials/cloudflare-agent.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/cloudflare-agent.md).

**Preview.** It uses Leeway's paid MCP tools (`LEEWAY_PAID_MCP=preview`, set in `leeway.ts`). Runs in Node.js 22.18+; the Workers runtime is not covered by this project.

```bash
npm install
npm run offline      # no network at all (what npm test runs)
npm start            # live Base Sepolia reads; payments go to the local paid server
npm test             # the bridge against a fake Leeway, then the offline demo end to end
```

## What it does

1. A local MCP server built with Cloudflare's `withX402` charges $0.01 for `get_weather` and $0.40 for `deep_report` (Base Sepolia USDC, a stub facilitator on 127.0.0.1 that settles nothing).
2. `get_weather` is inside Leeway's $0.01 micro-allowance: Leeway pays it.
3. `deep_report` is above it: Leeway parks it for the owner and nothing is signed.
4. You approve it in Leeway (`npm start -- --approve`, the prompt, or `node owner.ts approve <id> --state <folder>` from another terminal). The same call, with the same idempotency key and the approval, is paid once.
5. `leeway-mcp ledger verify` checks the hash-chained ledger.

## Files

| File | What it is |
|---|---|
| `leeway-x402.ts` | `withLeeway(client, { leeway, serverUrl, network, maxUsd })`: `withX402Client` with Leeway as the callback (MCP SDK v1 clients; v2 is refused) |
| `agent.ts` | the demo |
| `paid-server.ts` | the paid MCP server (`withX402`, `paidTool`) and its stub facilitator |
| `leeway.ts` | starts Leeway: the testnet check, the Leeway processes' environment, the state folder, the owner's CLI |
| `settings.ts` | `CHAIN` (default `base-sepolia`) and `ALLOW_MAINNET` (default `false`) |
| `leeway.config.env` | the limits: $5 a day, $1 per payment, $2 hard cap, $0.01 without approval |
| `owner.ts` | the owner's commands against a run's state folder |
| `offline.mjs` | `--offline`: answers Leeway's Base Sepolia USDC reads and reputation lookup locally, refuses everything else |

## Safety rules of this project

- **Only Leeway pays.** `withX402Client` gets a stand-in account with no key. The MCP client's `callTool` is wrapped before `withX402Client` binds it: a paid request goes out with Leeway's payment for that call, or not at all. Parked, refused, no answer, an unreadable answer or a payment for an option the server did not offer: nothing is sent.
- **Testnet only.** A chain that is not a testnet is refused before anything starts unless `ALLOW_MAINNET` in `settings.ts` is `true`. The Leeway processes get only what `leeway.ts` builds: every `LEEWAY_*` variable of your shell is dropped for them.
- **A throwaway wallet** per run, in a new state folder (`LEEWAY_DEMO_STATE` picks one; your home folder and `~/.leeway-mcp` are refused). It holds nothing and is never printed.
- **No owner key on a testnet.** There the demo's Leeway (the server and the owner's CLI) runs with `LEEWAY_UNKEYED_OWNER=agent-can-approve`, Leeway's explicit opt-out from the owner-key rule: the owner's steps need no passphrase, and Leeway warns at start and on each one. With it, an agent with a shell could approve too, so a mainnet `CHAIN` never gets it: it needs `OWNER_PUBKEY` in `settings.ts` (`npx leeway-mcp owner-key init`), or nothing starts. See "Before mainnet" in the tutorial.
