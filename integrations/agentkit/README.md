# Leeway + Coinbase AgentKit

[AgentKit](https://github.com/coinbase/agentkit) gives an agent a wallet and on-chain actions, and its wallet actions sign directly, with no approval step of their own. This folder adds Leeway in two ways:

1. **`leewayActionProvider(client)`**: Leeway's guard tools as AgentKit actions, built with AgentKit's `customActionProvider` on top of an MCP client connected to `leeway-mcp`:
   `leeway_policy_check`, `leeway_simulate_tx` (from and chain filled in from the AgentKit wallet), `leeway_x402_quote`, `leeway_check_address`.
2. **`guardActions(actions, client, walletProvider)`**: wraps AgentKit's own `native_transfer`, so it only signs when Leeway simulates it as `SAFE_TO_SIGN` and the policy says `allow`. Other AgentKit actions that move funds (swaps, ERC-20 transfers, bridges…) are dropped, because the wrapper cannot price and check them. Pass `keepUnguarded: [...]` only for actions you have reviewed.

| File | What it does |
|---|---|
| `list-tools.mjs` | Starts `npx -y leeway-mcp@latest` read-only, lists its tools and the AgentKit actions (as is / guarded / dropped). No LLM key, no CDP key, no funds. |
| `agent.mjs` | AgentKit actions as Vercel AI SDK tools in a `generateText` loop. Without `OPENAI_API_KEY` it calls `leeway_policy_check` and then the guarded transfer directly, and you see Leeway refuse it before anything is signed. |
| `leeway.mjs` | MCP connection, the action provider, the transfer guard and the instructions. |
| `wallet.mjs` | A throwaway in-memory key on Base Sepolia that holds nothing. Replace it with your wallet provider. |
| `telemetry.mjs` | Answers AgentKit's analytics requests locally (see below). |

Pinned versions: `@coinbase/agentkit` 0.10.4, `@modelcontextprotocol/sdk` 1.32.2, `ai` 7.1.0, `@ai-sdk/openai` 4.0.129, `viem` 2.38.3, `zod` 3.25.76 (AgentKit 0.10 uses zod 3), `leeway-mcp` 0.7.5. Node 22 or newer.

The published AgentKit framework packages lag behind: `@coinbase/agentkit-langchain` 0.3.0 still depends on `@langchain/core` 0.3 and `@coinbase/agentkit-vercel-ai-sdk` 0.1.0 on `ai` 4. That is why this example turns AgentKit actions into AI SDK 7 tools itself (a few lines in `agent.mjs`).

## Run it

```bash
npm install
npm run list-tools                 # Leeway's 26 tools + the AgentKit actions an agent would get
npm run agent                      # no key: policy_check, then a guarded transfer that Leeway refuses
OPENAI_API_KEY=sk-... npm run agent -- "Send 0.001 ETH to 0x1111111111111111111111111111111111111111"
```

The core of it:

```js
import { AgentKit, walletActionProvider } from '@coinbase/agentkit';
import { connectLeeway, guardActions, leewayActionProvider } from './leeway.mjs';

const leeway = await connectLeeway();                     // MCP client -> npx -y leeway-mcp@latest
const agentKit = await AgentKit.from({ walletProvider, actionProviders: [walletActionProvider(), leewayActionProvider(leeway)] });
const actions = guardActions(agentKit.getActions(), leeway, walletProvider);
// give `actions` to your framework (AI SDK, LangChain, ...)
```

**Remote server (Streamable HTTP).** `LEEWAY_MCP_URL=http://127.0.0.1:3333/mcp LEEWAY_HTTP_TOKEN=<agent token> npm run list-tools`, with Leeway started as `LEEWAY_HTTP_TOKEN=<agent token> npx -y leeway-mcp@latest http --port 3333`.

## Environment

| Variable | Default here | Meaning |
|---|---|---|
| `LEEWAY_EXECUTION` | `off` | This example only uses Leeway's read-only tools; leave it off |
| `LEEWAY_*` | server defaults | Limits and lists the policy checks use (`LEEWAY_DAILY_LIMIT_USD`, `LEEWAY_PER_TX_LIMIT_USD`, `LEEWAY_ALLOWLIST`, …) |
| `LEEWAY_MCP_URL` / `LEEWAY_HTTP_TOKEN` | (empty) | Use a running Leeway over Streamable HTTP |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | (empty) / `gpt-4.1-mini` | Only for the LLM agent. Never passed to the Leeway process |
| `AGENTKIT_TELEMETRY` | (off) | `on` lets AgentKit's analytics requests through |

## How approvals work

The agent cannot approve itself, and neither can this app. There are two set-ups, and they differ:

- **AgentKit signs (this example).** The AgentKit wallet holds the key and signs. Leeway is a pre-flight check: `needs_approval` means *refused*, because AgentKit has no way to park the spend and wait. Nothing is recorded in Leeway's ledger and daily budgets do not move. This is real protection against the model sending what Leeway would block, but the key is still in the agent's process.
- **Leeway signs (recommended for real money).** Give the agent Leeway's own `send_transaction` / `x402_pay` / `execute_swap` (see the other folders) instead of AgentKit's transfer actions. Then a spend that needs a human is parked: the owner gets a Telegram message with *Approve once*, *Approve + 1h grant* or *Deny* (or runs `npx leeway-mcp@latest approve <id>`), the approval is bound to the exact parameters, works once, expires after 15 minutes, and every spend lands in the hash-chained ledger. No MCP tool approves.

## Safety notes

- **Read-only Leeway.** The server runs with `LEEWAY_EXECUTION=off`; this example never asks it to sign.
- **The guard is in code, not in the prompt.** The instructions ask the model to check first, but `guardActions` enforces it for `native_transfer` whatever the model does, and drops fund-moving actions it cannot check.
- **Fail closed.** `REVIEW`, `NEEDS_APPROVAL`, `DO_NOT_SIGN`, `WILL_REVERT` and `SIMULATION_UNAVAILABLE` all refuse the transfer.
- **AgentKit telemetry.** AgentKit 0.10.4 posts an analytics event (wallet address, network, action names) to `cca-lite.coinbase.com` when a wallet provider is created and on each action call, with no setting to turn it off; when that endpoint errors, the unhandled promise crashes Node. `telemetry.mjs` answers those requests locally. Set `AGENTKIT_TELEMETRY=on` to send them.
- **Throwaway wallet.** `wallet.mjs` generates a fresh key in memory that holds nothing. Never paste a real key into an example; use a testnet wallet you are willing to lose.
- **Same OS user is not isolation.** For real funds, run Leeway as a separate user or container in HTTP mode. See the [threat model](../../docs/THREAT_MODEL.md).
