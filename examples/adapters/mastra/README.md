# Leeway + Mastra (adapter)

Spends go through Leeway, and a spend Leeway parks for the owner becomes a Mastra **tool suspension**: the tool calls `suspend()` with Leeway's approval id and reason, and `generate()` returns `finishReason: 'suspended'` (with `stream()`, a `tool-call-suspended` chunk). Resuming with `{ approved: true }` never approves the spend: Mastra runs the tool again under the same tool call id, and the guard sends the same call with its approval id only when the **owner** approved it in Leeway (Telegram, a decision link or the CLI). Until then the tool suspends again (`still_pending: true`). `{ approved: false }` drops the call.

```js
import * as mastraTools from '@mastra/core/tools';
import { leewayMastraTools, leewaySuspension } from 'leeway-mcp/adapters/mastra';

const agent = new Agent({ id: 'payer', name, instructions, model, tools: await leewayMastraTools(guard, { tools: mastraTools }) });
// register it on a Mastra instance with storage: suspension uses snapshots
let out = await agent.generate(task);
if (out.finishReason === 'suspended') {
  console.log(leewaySuspension(guard, out).prompt);   // Leeway's reason and approval id
  out = await agent.resumeGenerate({ approved: true }, { runId: out.runId, toolCallId: out.suspendPayload.toolCallId });
}
```

The guard (`leeway-demo.mjs`) connects to Leeway and adds `wallet_send`, a spend from the demo wallet through the Leeway Firewall:

```js
const guard = createLeewayGuard({ client: await connectLeeway(), actions: { wallet_send: firewallSend({ from }) } });
```

## Run it

```bash
(cd ../../../server && npm install)   # the adapters come from this repository's server/
npm ci
npm run agent                         # no keys: the refused spend and the parked spend
npm run agent -- --wait               # then approve it as the owner from another terminal (the command is printed)
OPENAI_API_KEY=sk-... npm run agent   # a real model (Mastra's model router: openai/gpt-4.1-mini, or OPENAI_MODEL)
```

Expected (no key, the scripted model):

```
tool result (call-1):   { "status": "refused_by_leeway", "reason": "DO_NOT_SIGN: policy denied: exceeds hard cap of $50", ... }
Mastra suspension for wallet_send:
  Leeway parked wallet_send for the owner's approval (approval …): above per-transaction limit of $0.5. …
Mastra suspension for wallet_send (still waiting for the owner): …
```

With `--wait`, after you approve as the owner, the resumed tool sends the approved spend; the public RPC holds no key for the demo wallet, so the node refuses it (`"status": "failed"`, "the upstream node refused it after Leeway let it through"): nothing can move.

Read-only by default: the server runs with `LEEWAY_EXECUTION=off`, all state is in a temp folder, and the demo wallet (`0x…dEaD` on Base Sepolia) has no key anywhere. Limits: `LEEWAY_PER_TX_LIMIT_USD` (0.5), `LEEWAY_HARD_CAP_USD` (50), `LEEWAY_DAILY_LIMIT_USD` (50). Needs network access (Base Sepolia RPC, price feeds).

Pinned: `@mastra/core` 1.87.0. Mastra's own MCP client (`@mastra/mcp`) can also load Leeway's tools with no adapter; it has no mapping from Leeway's parked answer to a suspension, so this example uses the adapter. See [docs/ADAPTERS.md](../../../docs/ADAPTERS.md).
