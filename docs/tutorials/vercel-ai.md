# Vercel AI SDK: guard your agent in 5 minutes

**Goal:** run an AI SDK agent whose spends go through Leeway. An over-limit spend is refused, and a spend Leeway parks for the owner shows up as the AI SDK's own **tool approval request**. Approving it in the app never approves the spend: only the owner's approval in Leeway does.

Uses `leeway-mcp/adapters/vercel-ai` and the runnable example in [`examples/adapters/vercel-ai/`](../../examples/adapters/vercel-ai/). Reference: [ADAPTERS.md, Vercel AI SDK](../ADAPTERS.md#vercel-ai-sdk).

## Prerequisites

- Node.js 22, git. No API key (a scripted model asks for the spends; set `OPENAI_API_KEY` to use a real model).
- Testnet only: the demo spends from `0x…dEaD` on Base Sepolia, a wallet that holds test ETH and whose key nobody has, with Leeway running read-only (`LEEWAY_EXECUTION=off`). Nothing can move. Network access for the Base Sepolia RPC and the USD valuation Leeway does before every spend.
- Windows PowerShell: write `npm.cmd` instead of `npm` if PowerShell blocks `npm.ps1`.

## Steps

**1. Get the example.**

```bash
git clone https://github.com/Leeway-mcp/Leeway-mcp.git
cd Leeway-mcp/server && npm ci
cd ../examples/adapters/vercel-ai && npm ci
```

The example depends on this repository's `server/` (`"leeway-mcp": "file:../../../server"`). In your own app: `npm install leeway-mcp ai`.

**2. See Leeway decide, before any framework.** `leeway-demo.mjs` starts Leeway (the MCP server and the [Leeway Firewall](firewall.md) in front of Base Sepolia, state in a temp folder, $0.50 per transaction, $50 hard cap) and a guard with one action, `wallet_send`. Save this next to it as `check-leeway.mjs` and run `node check-leeway.mjs`:

```js tutorial-run file=check-leeway.mjs with=examples/adapters/vercel-ai/leeway-demo.mjs
// check-leeway.mjs: the two spends the agent will ask for, sent straight to Leeway (no framework, no model)
import { startDemoLeeway, OVER_CAP, OVER_PER_TX } from './leeway-demo.mjs';

const demo = await startDemoLeeway();
try {
  for (const [label, args] of [['1 ETH', OVER_CAP], ['0.002 ETH', OVER_PER_TX]]) {
    const o = await demo.guard.run('wallet_send', args);
    console.log(`${label}: ${o.status}${o.approvalId ? ` (approval ${o.approvalId})` : ''}: ${o.reason}`);
  }
} finally {
  await demo.close();
}
```

```text tutorial-expect
Leeway demo: state in …, firewall http://127.0.0.1:… -> base-sepolia-rpc.publicnode.com (Base Sepolia), limits $0.5 per tx, $50 hard cap, execution off
1 ETH: refused: DO_NOT_SIGN: policy denied: exceeds hard cap of $50
0.002 ETH: parked (approval 3F2A9C41D07B6E58): above per-transaction limit of $0.5
```

**3. Run the agent.** The scripted model asks for the same two spends through the AI SDK:

```bash
npm run agent
```

```text tutorial-expect id=example-vercel-ai
tool result (wallet_send call-1):
{
  "status": "refused_by_leeway",
  "tool": "wallet_send",
  "reason": "DO_NOT_SIGN: policy denied: exceeds hard cap of $50",
  "note": "Leeway refused this action. Nothing was signed or sent. Do not retry it with other parameters to get around the policy."
}

AI SDK approval request for wallet_send:
  Leeway parked wallet_send for the owner's approval (approval B89A883E420280B9): above per-transaction limit of $0.5. The owner approves in Leeway (Telegram, decision link or `npx leeway-mcp approve B89A883E420280B9`). Approving here does not approve the spend: it lets the agent retry once the owner has approved.

(The app approves now, without the owner: Leeway still holds the spend. Rerun with --wait to approve it as the owner:
  node leeway-demo.mjs approve "…" B89A883E420280B9)

tool result (wallet_send call-2):
{
  "status": "pending_owner_approval",
  "tool": "wallet_send",
  "approval_id": "B89A883E420280B9",
  "reason": "above per-transaction limit of $0.5",
  "expires_at": "…",
  "note": "Leeway parked this action for the wallet owner. Nothing was signed or sent. Only the owner can approve it (Telegram, a decision link, or the Leeway CLI); you cannot. Do not retry it with other parameters to get around the limit."
}

model: (scripted model) Done: see the tool results above.
```

The app answered the approval request with `approved: true`, and the tool still reports `pending_owner_approval`: the adapter asked Leeway, and the owner has not approved.

**4. The code that does it** (from `agent.mjs`): the guard's tools become AI SDK tools, and `toolApproval` turns "parked by Leeway" into a tool approval request.

```js
import * as ai from 'ai';
import { leewayAiTools } from 'leeway-mcp/adapters/vercel-ai';

const { tools, toolApproval } = await leewayAiTools(demo.guard, { ai });
const result = await ai.generateText({ model, system: SYSTEM, tools, toolApproval, messages });
// result.content: { type: 'tool-approval-request', reason: 'Leeway parked wallet_send … (approval …)' }
```

**5. Approve as the owner.** Run the agent so it waits, and approve from a second terminal with the command it prints (Leeway's own `approve`, against the demo's state folder):

```bash
npm run agent -- --wait
# terminal 2, in the same folder:
node leeway-demo.mjs approve "<state folder>" <approval_id>
```

Terminal 1:

```text tutorial-expect id=example-vercel-ai-wait
Waiting for the owner. In another terminal, in this folder:
  node leeway-demo.mjs approve "…" 6CE489E173F68552
Leeway says approval 6CE489E173F68552 is approved.
tool result (wallet_send call-2):
{
  "status": "failed",
  "tool": "wallet_send",
  "reason": "the upstream node refused it after Leeway let it through: unknown account",
```

Terminal 2:

```text tutorial-expect id=example-vercel-ai-wait
6CE489E173F68552 approved: Firewall: native transfer → 0x1111111111111111111111111111111111111111 from 0x000000000000000000000000000000000000dEaD on base-sepolia, sends $… (use by … UTC)
```

Once the owner approved, the adapter sent the same call with its approval id, and Leeway let it through; the node refused it because nobody holds the demo wallet's key.

## What just happened

Every spend went to Leeway (simulated, checked against the limits, recorded) before anything could be signed. The refusal came back as a tool result the model can explain; the parked spend became an AI SDK approval request, and approving it in the app only made the tool look again. The spend went out only after the owner's approval in Leeway, once, with the exact parameters that were approved.

## Next

- Your own wallet through the firewall (`firewallSend`, `firewallTransport`), approval mapping details and known limits: [ADAPTERS.md](../ADAPTERS.md).
- Telegram approvals and an owner key: [README, Setup wizard](../../README.md#setup-wizard).
- Named rules on top of the limits: [a policy file in 5 minutes](policy-file.md).
- All tutorials: [index](README.md).
