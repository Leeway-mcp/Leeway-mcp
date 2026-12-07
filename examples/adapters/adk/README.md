# Leeway + Google Agent Development Kit for TypeScript (adapter)

Spends go through Leeway, and a spend Leeway parks for the owner becomes an ADK **tool confirmation**: the tool calls `toolContext.requestConfirmation()` with Leeway's reason and approval id, and ADK emits an `adk_request_confirmation` function call. The app answers with a FunctionResponse of that name. `confirmed: true` never approves the spend: ADK runs the tool again under the same function call id, and the guard sends the same call with its approval id only when the **owner** approved it in Leeway (Telegram, a decision link or the CLI). Otherwise the model is told it is still waiting. `confirmed: false` drops the call.

```js
import * as adk from '@google/adk';
import { leewayAdkTools, leewayConfirmations, confirmationMessage } from 'leeway-mcp/adapters/adk';

const agent = new adk.LlmAgent({ name: 'payer', model, instruction, tools: await leewayAdkTools(guard, { adk }) });
for await (const event of runner.runAsync({ userId, sessionId, newMessage })) {
  for (const c of leewayConfirmations(guard, event)) {
    console.log(c.prompt);                                       // Leeway's reason and approval id
    answers.push(confirmationMessage(c, true));                  // look again: only the owner's approval lets it out
  }
}
// next turn: runner.runAsync({ userId, sessionId, newMessage: answers[0] })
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
GEMINI_API_KEY=... npm run agent      # a real model (gemini-flash-latest, or GEMINI_MODEL)
```

Expected (no key, the scripted model):

```
tool result (call-1):   { "status": "refused_by_leeway", "reason": "DO_NOT_SIGN: policy denied: exceeds hard cap of $50", ... }
ADK tool confirmation for wallet_send:
  Leeway parked wallet_send for the owner's approval (approval …): above per-transaction limit of $0.5. …
tool result (call-2):   { "status": "pending_owner_approval", "approval_id": "…", ... }
```

With `--wait`, after you approve as the owner, the re-invoked tool sends the approved spend; the public RPC holds no key for the demo wallet, so the node refuses it (`"status": "failed"`): nothing can move.

Read-only by default: the server runs with `LEEWAY_EXECUTION=off`, all state is in a temp folder, and the demo wallet (`0x…dEaD` on Base Sepolia) has no key anywhere. Limits: `LEEWAY_PER_TX_LIMIT_USD` (0.5), `LEEWAY_HARD_CAP_USD` (50), `LEEWAY_DAILY_LIMIT_USD` (50). Needs network access (Base Sepolia RPC, price feeds).

Pinned: `@google/adk` 2.5.0 (tool confirmation is marked experimental in ADK TypeScript). ADK's `MCPToolset` can also load Leeway's tools with no adapter; it has no mapping from Leeway's parked answer to a confirmation, so this example uses the adapter. ADK's `requireConfirmation` flag is not used: Leeway decides which calls need the owner. See [docs/ADAPTERS.md](../../../docs/ADAPTERS.md).
