# Leeway + Vercel AI SDK (adapter)

Spends go through Leeway, and a spend Leeway parks for the owner becomes the AI SDK's own **tool approval request**. Approving in the app never approves the spend: the tool asks Leeway again, and sends the same call with its approval id only when the **owner** approved it in Leeway (Telegram, a decision link or the CLI). Otherwise the model is told it is still waiting.

```js
import * as ai from 'ai';
import { leewayAiTools } from 'leeway-mcp/adapters/vercel-ai';

const { tools, toolApproval } = await leewayAiTools(guard, { ai });
const result = await ai.generateText({ model, tools, toolApproval, messages });
// result.content: { type: 'tool-approval-request', reason: 'Leeway parked wallet_send … (approval 0244…)' }
// the app answers { type: 'tool-approval-response', approvalId, approved: true }: the tool looks again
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
OPENAI_API_KEY=sk-... npm run agent   # a real model (@ai-sdk/openai)
```

Expected (no key, the scripted model):

```
tool result (wallet_send call-1):   { "status": "refused_by_leeway", "reason": "DO_NOT_SIGN: policy denied: exceeds hard cap of $50", ... }
AI SDK approval request for wallet_send:
  Leeway parked wallet_send for the owner's approval (approval …): above per-transaction limit of $0.5. …
tool result (wallet_send call-2):   { "status": "pending_owner_approval", "approval_id": "…", ... }
```

Read-only by default: the server runs with `LEEWAY_EXECUTION=off`, all state is in a temp folder, and the demo wallet (`0x…dEaD` on Base Sepolia) has no key anywhere. Limits: `LEEWAY_PER_TX_LIMIT_USD` (0.5), `LEEWAY_HARD_CAP_USD` (50), `LEEWAY_DAILY_LIMIT_USD` (50). Needs network access (Base Sepolia RPC, price feeds).

Pinned: `ai` 7.1.1, `@ai-sdk/openai` 4.0.130. The AI SDK puts the results of tools it ran after an approval response in `result.initialResponseMessages`: keep them in the history. See [docs/ADAPTERS.md](../../../docs/ADAPTERS.md) and the other [examples](../).
