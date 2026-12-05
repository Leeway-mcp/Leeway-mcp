# Leeway + Vercel AI SDK

Give an [AI SDK](https://ai-sdk.dev) agent Leeway's tools through the AI SDK MCP client (`createMCPClient` from `@ai-sdk/mcp`). The agent checks every spend with `policy_check`, `simulate_tx` and `x402_quote` before it acts, and it cannot approve anything itself.

| File | What it does |
|---|---|
| `list-tools.mjs` | Starts `npx -y leeway-mcp@latest` read-only and lists its tools. No LLM key needed. |
| `agent.mjs` | `generateText` agent with the guard instructions. Without `OPENAI_API_KEY` it calls the guard tools directly, so you can see them work. |
| `leeway.mjs` | Connection (stdio or Streamable HTTP), the read-only tool filter and the guard instructions. |

Pinned versions: `ai` 7.1.0, `@ai-sdk/mcp` 2.0.110, `@ai-sdk/openai` 4.0.129, `zod` 4.6.7, `leeway-mcp` 0.7.5. Node 22 or newer (the AI SDK 7 requirement).

## Run it

```bash
npm install
npm run list-tools                 # 26 tools, 22 handed to the model (signing tools hidden)
npm run agent                      # no key: runs policy_check directly
npm run agent -- --simulate        # also dry-runs a Base Sepolia transfer (needs network)
OPENAI_API_KEY=sk-... npm run agent -- "Can I pay $5 to api.example.com for a dataset?"
```

The core of it:

```js
import { createMCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';

const client = await createMCPClient({
  transport: new StdioMCPTransport({
    command: 'npx',
    args: ['-y', 'leeway-mcp@latest'],
    env: { LEEWAY_EXECUTION: 'off' },
  }),
});
const tools = await client.tools(); // pass to generateText / streamText, then client.close()
```

**Remote server (Streamable HTTP).** Run Leeway somewhere else and connect over HTTP instead of spawning it:

```bash
# on the Leeway host (agent token 16+ chars; use a different owner token for LEEWAY_ADMIN_TOKEN)
LEEWAY_HTTP_TOKEN=<agent token> npx -y leeway-mcp@latest http --port 3333
# in this folder
LEEWAY_MCP_URL=http://127.0.0.1:3333/mcp LEEWAY_HTTP_TOKEN=<agent token> npm run list-tools
```

`leeway.mjs` then uses `transport: { type: 'http', url, headers: { Authorization: 'Bearer …' } }`.

## Environment

| Variable | Default here | Meaning |
|---|---|---|
| `LEEWAY_EXECUTION` | `off` | `on` lets the server sign (Base Sepolia only unless `LEEWAY_EXECUTION_CHAINS` says otherwise) and hands the signing tools to the model |
| `LEEWAY_*` | server defaults | Every other `LEEWAY_*` variable (limits, Telegram, allowlists) is passed to the spawned server. See the [configuration table](../../README.md#security-model) |
| `LEEWAY_MCP_URL` / `LEEWAY_HTTP_TOKEN` | (empty) | Use a running Leeway over Streamable HTTP instead of spawning one |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | (empty) / `gpt-4.1-mini` | Only for the LLM agent. Never passed to the Leeway process |

## How approvals work

The agent cannot approve itself, and neither can this app.

1. A signing tool (`send_transaction`, `execute_swap`, `x402_pay`, `revoke_allowance`) always runs simulate, then policy, inside the server, whatever the model did before.
2. When the policy says `needs_approval`, Leeway parks the action and returns `status: "pending_approval"` with an `approval_id`. The owner gets a Telegram message (`LEEWAY_TELEGRAM_BOT_TOKEN` + `LEEWAY_TELEGRAM_CHAT_ID`) with the simulation summary and *Approve once*, *Approve + 1h grant* or *Deny*. Without Telegram the owner runs `npx leeway-mcp@latest approve <id>` on the Leeway machine.
3. The approval is bound to a hash of the exact parameters, works once and expires after 15 minutes. The agent polls `approval_status` and then repeats the same call with `approval_id`.
4. No MCP tool approves or creates grants. `approval_status`, `list_approvals` and `list_grants` are read-only.

## Safety notes

- **Read-only by default.** The server starts with `LEEWAY_EXECUTION=off`, and the four signing tools are not given to the model unless you turn execution on.
- **The prompt rules are advice; the server is the guard.** The model is told to call `policy_check` / `simulate_tx` / `x402_quote` first, but limits, simulation and approvals are enforced in Leeway's code, not in the prompt. A model that skips the checks still hits them.
- **Keys stay out of the model.** The agent wallet key lives in the Leeway process (`~/.leeway-mcp/agent-key.json`). This example passes only `LEEWAY_*` variables to it, never the LLM key.
- **Same OS user is not isolation.** If the agent can run shell commands as the user that runs Leeway, it can read Leeway's files. Set an owner key (`npx leeway-mcp@latest owner-key init`) and, for real funds, run Leeway as a separate user or container in HTTP mode, so the app holds only the agent token. See the [threat model](../../docs/THREAT_MODEL.md).
- **Testnet first.** Signing is limited to Base Sepolia until the owner opts a mainnet in. Use no real keys or funds while you try this.
