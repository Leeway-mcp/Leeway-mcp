# x402 agent with Leeway (Vercel AI SDK, Base Sepolia testnet)

An agent on the Vercel AI SDK that pays for data over x402, with Leeway deciding every payment before anything is signed. Created by `npx leeway-mcp new x402-agent`. Full walk-through: [docs/tutorials/x402-agent.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/x402-agent.md).

```bash
npm install
npm start            # live Base Sepolia reads; payments go to a local stub
npm run offline      # the same with no network at all
npm test             # the offline run plus its checks
npm run typecheck
```

Needs Node.js 22.18 or later (it runs the `.ts` files directly). No API key: a scripted model asks for the purchases. With `OPENAI_API_KEY` set (and `npm i @ai-sdk/openai@4.0.130`), your model runs instead.

## What it does

1. The owner (you) starts one **budget session** with Leeway's CLI: up to $0.50 in total, at most $0.10 per payment, 5 payments, 1 hour, for the local merchant only.
2. The agent buys a forecast ($0.02), tides ($0.03) and air quality ($0.05). The session covers them: no prompt.
3. It asks for a premium report ($0.40). That is above the session's per-payment cap, so Leeway **parks** it. The AI SDK shows it as a tool approval request; approving there does not approve the spend.
4. You approve it as the owner in the terminal (`leeway-mcp approve <id>`, asked by the demo, or `npm run owner -- approve <id> --state <folder>` from another terminal). The agent's retry goes through.
5. You check the session and run `leeway-mcp ledger verify` on the hash-chained ledger.

## Files

| File | What it is |
|---|---|
| `agent.ts` | the agent: `leewayAiTools` from `leeway-mcp/adapters/vercel-ai`, the scripted model, the owner's steps |
| `leeway.ts` | starts Leeway for this project: the testnet check, the Leeway processes' environment, the state folder, the owner's CLI |
| `settings.ts` | `CHAIN` (default `base-sepolia`) and `ALLOW_MAINNET` (default `false`) |
| `leeway.config.env` | the limits, in the format `leeway-mcp init` writes: $5 a day, $1 per payment, $2 hard cap, $0.01 without approval |
| `merchant.ts` | the local x402 merchant stub: 127.0.0.1 only, Base Sepolia USDC terms, settles nothing |
| `owner.ts` | the owner's commands against a run's state folder |
| `offline.mjs` | `--offline`: answers the Base Sepolia USDC reads and the reputation lookup locally, refuses everything else |
| `test/run.ts` | `npm test` |

## Safety rules of this project

- **Testnet only.** Leeway may sign on `CHAIN` only. A chain that is not a testnet is refused before anything starts unless `ALLOW_MAINNET` in `settings.ts` is `true`. No environment variable, config file or tool call can change either: the Leeway processes get only the settings `leeway.ts` builds (every `LEEWAY_*` variable of your shell is dropped for them), `leeway.config.env` can only tighten limits, and the agent's tools are `x402_pay`, `my_budget` and `list_sessions`.
- **A throwaway wallet.** Each run makes a new key with `leeway-mcp init-wallet` in a new temp folder (the state folder: ledger, approvals, session, key file). It holds nothing, it is never printed and it never enters the agent's process. Your own `~/.leeway-mcp` is never read or written. The state folder stays after the run (the demo prints its path) so you can look at the ledger: delete it when you are done. On Windows the key file's mode 600 is not enforced; the folder has your temp folder's permissions (by default your user only). `LEEWAY_DEMO_STATE=<folder>` picks the state folder: a new or empty one, or one an earlier run made; your home folder and `~/.leeway-mcp` are refused.
- **Its own Leeway, always.** The agent talks to the Leeway server this project starts, over stdio. `LEEWAY_MCP_URL` and `LEEWAY_HTTP_TOKEN` in your shell (another Leeway server) are ignored.
- **The stub settles nothing.** It answers only on 127.0.0.1, only to its own host and port, and checks the signed terms without sending them anywhere.
- **No owner key on a testnet.** There the demo's Leeway (the server and the owner's CLI) runs with `LEEWAY_UNKEYED_OWNER=agent-can-approve`, Leeway's explicit opt-out from the owner-key rule: the owner's steps need no passphrase, and Leeway warns at start and on each one. With it, an agent with a shell could approve too, so a mainnet `CHAIN` never gets it: it needs `OWNER_PUBKEY` in `settings.ts` (`npx leeway-mcp owner-key init`), or nothing starts. See "Before mainnet" in the tutorial.
