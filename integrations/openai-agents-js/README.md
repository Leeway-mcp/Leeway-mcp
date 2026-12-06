# Leeway + OpenAI Agents SDK (JavaScript)

Attach Leeway to an [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/guides/mcp/) agent as a local MCP server (`MCPServerStdio`) or a remote one (`MCPServerStreamableHttp`). The agent checks every spend with `policy_check`, `simulate_tx` and `x402_quote` before it acts, and it cannot approve anything itself.

| File | What it does |
|---|---|
| `list-tools.mjs` | Starts `npx -y leeway-mcp@latest` read-only, lists its tools and shows what the agent receives after the tool filter. No LLM key needed. |
| `agent.mjs` | `Agent` + `run()` with the guard instructions. Without `OPENAI_API_KEY` it calls the guard tools directly through `server.callTool`. |
| `leeway.mjs` | Server construction (stdio or HTTP), the static tool filter and the guard instructions. |

Pinned versions: `@openai/agents` 0.23.1, `zod` 4.6.7, `leeway-mcp` 0.7.5. Node 22 or newer.

## Run it

```bash
npm install
npm run list-tools                 # 26 tools, 22 handed to the agent (signing tools filtered)
npm run agent                      # no key: runs policy_check directly
npm run agent -- --simulate        # also dry-runs a Base Sepolia transfer (needs network)
OPENAI_API_KEY=sk-... npm run agent -- "Can I pay $5 to api.example.com for a dataset?"
```

The core of it:

```js
import { Agent, run, MCPServerStdio, createMCPToolStaticFilter } from '@openai/agents';

const leeway = new MCPServerStdio({
  name: 'leeway',
  command: 'npx',
  args: ['-y', 'leeway-mcp@latest'],
  env: { LEEWAY_EXECUTION: 'off' },
  toolFilter: createMCPToolStaticFilter({ blocked: ['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance'] }),
  clientSessionTimeoutSeconds: 60, // the first npx run downloads the package
});
await leeway.connect();
const agent = new Agent({ name: 'Guarded agent', instructions: '…call policy_check first…', mcpServers: [leeway] });
const result = await run(agent, 'Can I pay $5 to api.example.com?');
await leeway.close();
```

`clientSessionTimeoutSeconds` matters: the SDK's default is 5 seconds, and starting a package through `npx` can take longer.

**Remote server (Streamable HTTP).**

```bash
LEEWAY_HTTP_TOKEN=<agent token> npx -y leeway-mcp@latest http --port 3333          # on the Leeway host
LEEWAY_MCP_URL=http://127.0.0.1:3333/mcp LEEWAY_HTTP_TOKEN=<agent token> npm run list-tools
```

`leeway.mjs` then builds `new MCPServerStreamableHttp({ url, requestInit: { headers: { Authorization: 'Bearer …' } } })`.

## Environment

| Variable | Default here | Meaning |
|---|---|---|
| `LEEWAY_EXECUTION` | `off` | `on` lets the server sign (Base Sepolia only unless `LEEWAY_EXECUTION_CHAINS` says otherwise) and removes the tool filter |
| `LEEWAY_*` | server defaults | Every other `LEEWAY_*` variable (limits, Telegram, allowlists) is passed to the spawned server |
| `LEEWAY_MCP_URL` / `LEEWAY_HTTP_TOKEN` | (empty) | Use a running Leeway over Streamable HTTP |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | (empty) / `gpt-4.1-mini` | Only for the LLM agent. Never passed to the Leeway process |

## How approvals work

The agent cannot approve itself, and neither can this app.

1. A signing tool (`send_transaction`, `execute_swap`, `x402_pay`, `revoke_allowance`) always runs simulate, then policy, inside the server.
2. On `needs_approval` Leeway parks the action and returns `status: "pending_approval"` with an `approval_id`. The owner gets a Telegram message (`LEEWAY_TELEGRAM_BOT_TOKEN` + `LEEWAY_TELEGRAM_CHAT_ID`) with *Approve once*, *Approve + 1h grant* or *Deny*, or runs `npx leeway-mcp@latest approve <id>` on the Leeway machine.
3. The approval is bound to a hash of the exact parameters, works once and expires after 15 minutes. The agent checks `approval_status`, then repeats the same call with `approval_id`.
4. No MCP tool approves or creates grants.

The Agents SDK has its own human-in-the-loop (tool approvals and `result.interruptions`). That asks whoever runs the app. It is a good extra step, but it is not the owner's approval: Leeway still parks the spend until the owner decides in Telegram or on the CLI.

## Safety notes

- **Read-only by default.** `LEEWAY_EXECUTION=off`, and the static tool filter keeps the signing tools away from the agent.
- **The prompt rules are advice; the server is the guard.** Limits, simulation and approvals are enforced in Leeway's code. A model that skips `policy_check` still hits them.
- **Keys stay out of the model.** The agent wallet key lives in the Leeway process. Only `LEEWAY_*` variables are passed to it, never the OpenAI key.
- **Same OS user is not isolation.** Set an owner key (`npx leeway-mcp@latest owner-key init`), and for real funds run Leeway as a separate user or container in HTTP mode. See the [threat model](../../docs/THREAT_MODEL.md).
- **Testnet first.** Signing is limited to Base Sepolia until the owner opts a mainnet in. Use no real keys or funds while you try this.
