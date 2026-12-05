# Leeway + OpenAI Agents SDK for JS (adapter)

Spends go through Leeway, and a spend Leeway parks for the owner becomes an Agents SDK **interruption** (`result.interruptions`). `state.approve(item)` never approves the spend: the tool asks Leeway again, and sends the same call with its approval id only when the **owner** approved it in Leeway (Telegram, a decision link or the CLI). Otherwise the model is told it is still waiting. `state.reject(item)` drops the call.

```js
import * as agents from '@openai/agents';
import { leewayAgentTools, leewayInterruption } from 'leeway-mcp/adapters/openai-agents';

const agent = new agents.Agent({ name, instructions, tools: await leewayAgentTools(guard, { agents }) });
let result = await agents.run(agent, input);
for (const item of result.interruptions) {
  console.log(leewayInterruption(guard, item).prompt);  // Leeway's reason and approval id
  result.state.approve(item);                            // look again: only the owner's approval lets it out
}
result = await agents.run(agent, result.state);
```

The guard (`leeway-demo.mjs`) connects to Leeway and adds `wallet_send`, a spend from the demo wallet through the Leeway Firewall:

```js
const guard = createLeewayGuard({ client: await connectLeeway(), actions: { wallet_send: firewallSend({ from }) } });
```

## Run it

```bash
(cd ../../../server && npm install)   # the adapters come from this repository's server/
npm install
npm run agent                         # no keys: the refused spend and the parked spend
npm run agent -- --wait               # then approve it as the owner from another terminal (the command is printed)
OPENAI_API_KEY=sk-... npm run agent   # a real model
```

Expected (no key, the scripted model):

```
tool result (call-1):   { "status": "refused_by_leeway", "reason": "DO_NOT_SIGN: policy denied: exceeds hard cap of $50", ... }
Agents SDK interruption for wallet_send:
  Leeway parked wallet_send for the owner's approval (approval …): above per-transaction limit of $0.5. …
tool result (call-2):   { "status": "pending_owner_approval", "approval_id": "…", ... }
```

Read-only by default: the server runs with `LEEWAY_EXECUTION=off`, all state is in a temp folder, and the demo wallet (`0x…dEaD` on Base Sepolia) has no key anywhere. Limits: `LEEWAY_PER_TX_LIMIT_USD` (0.5), `LEEWAY_HARD_CAP_USD` (50), `LEEWAY_DAILY_LIMIT_USD` (50). Needs network access (Base Sepolia RPC, price feeds).

Pinned: `@openai/agents` 0.23.1. Without a key, tracing export is turned off. The SDK's local MCP servers (`MCPServerStdio`) have no approval hook, so this example uses the adapter's function tools; the plain MCP setup is in [integrations/openai-agents-js](../../../integrations/openai-agents-js/). See [docs/ADAPTERS.md](../../../docs/ADAPTERS.md).
