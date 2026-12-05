# Leeway + LangChain.js (adapter)

Spends go through Leeway, and a spend Leeway parks for the owner becomes a LangChain **human-in-the-loop interrupt** (`humanInTheLoopMiddleware`). Resuming with `approve` never approves the spend: the tool asks Leeway again, and sends the same call with its approval id only when the **owner** approved it in Leeway (Telegram, a decision link or the CLI). Otherwise the model is told it is still waiting. `reject` drops the call; only approve and reject are offered.

```js
import * as tools from '@langchain/core/tools';
import { createAgent, humanInTheLoopMiddleware } from 'langchain';
import { leewayLangChainTools, leewayInterruptOn } from 'leeway-mcp/adapters/langchain';

const agent = createAgent({
  model, checkpointer: new MemorySaver(), tools: await leewayLangChainTools(guard, { tools }),
  middleware: [humanInTheLoopMiddleware({ interruptOn: leewayInterruptOn(guard) })],
});
// state.__interrupt__[0].value.actionRequests[0].description: Leeway's reason and approval id
// resume: agent.invoke(new Command({ resume: { decisions: [{ type: 'approve' }] } }), config)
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
OPENAI_API_KEY=sk-... npm run agent   # a real model (@langchain/openai)
```

Expected (no key, the scripted model):

```
tool result (wallet_send call-1):   { "status": "refused_by_leeway", "reason": "DO_NOT_SIGN: policy denied: exceeds hard cap of $50", ... }
LangChain interrupt for wallet_send:
  Leeway parked wallet_send for the owner's approval (approval …): above per-transaction limit of $0.5. …
tool result (wallet_send call-2):   { "status": "pending_owner_approval", "approval_id": "…", ... }
```

Read-only by default: the server runs with `LEEWAY_EXECUTION=off`, all state is in a temp folder, and the demo wallet (`0x…dEaD` on Base Sepolia) has no key anywhere. Limits: `LEEWAY_PER_TX_LIMIT_USD` (0.5), `LEEWAY_HARD_CAP_USD` (50), `LEEWAY_DAILY_LIMIT_USD` (50). Needs network access (Base Sepolia RPC, price feeds).

Pinned: `langchain` 1.6.10, `@langchain/core` 1.5.2, `@langchain/langgraph` 1.7.7, `@langchain/openai` 1.8.6. Interrupts need a checkpointer. See [docs/ADAPTERS.md](../../../docs/ADAPTERS.md) and the other [examples](../).
