# Google ADK (TypeScript): guard your agent in 5 minutes

**Goal:** run an agent built with Google's Agent Development Kit for TypeScript whose spends go through Leeway. An over-limit spend is refused, and a spend Leeway parks for the owner becomes an ADK **tool confirmation** (an `adk_request_confirmation` function call). Confirming it in the app never approves the spend: only the owner's approval in Leeway does.

Uses `leeway-mcp/adapters/adk` (new in 1.1.0) and the runnable example in [`examples/adapters/adk/`](../../examples/adapters/adk/). Reference: [ADAPTERS.md, Google ADK (TypeScript)](../ADAPTERS.md#google-adk-typescript).

## Prerequisites

- Node.js 22, git. No API key (a scripted model asks for the spends; set `GEMINI_API_KEY` to use Gemini).
- Testnet only: the demo spends from `0x…dEaD` on Base Sepolia, a wallet that holds test ETH and whose key nobody has, with Leeway running read-only (`LEEWAY_EXECUTION=off`). Nothing can move. Network access for the Base Sepolia RPC and the USD valuation Leeway does before every spend.
- Windows PowerShell: write `npm.cmd` instead of `npm` if PowerShell blocks `npm.ps1`.

## Steps

**1. Get the example.**

```bash
git clone https://github.com/Leeway-mcp/Leeway-mcp.git
cd Leeway-mcp/server && npm ci
cd ../examples/adapters/adk && npm ci
```

The example depends on this repository's `server/` (`"leeway-mcp": "file:../../../server"`) and pins `@google/adk` 2.5.0, the version the adapter is tested with (tool confirmation is marked experimental in ADK TypeScript). In your own app: `npm install leeway-mcp @google/adk`.

**2. See Leeway decide, before any framework.** `leeway-demo.mjs` starts Leeway (the MCP server and the [Leeway Firewall](firewall.md) in front of Base Sepolia, state in a temp folder, $0.50 per transaction, $50 hard cap) and a guard with one action, `wallet_send`. Save this next to it as `check-leeway.mjs` and run `node check-leeway.mjs`:

```js tutorial-run file=check-leeway.mjs with=examples/adapters/adk/leeway-demo.mjs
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
0.002 ETH: parked (approval 6F3FF92D600D0FB6): above per-transaction limit of $0.5
```

**3. Run the agent.** The scripted model (an ADK `BaseLlm`) asks for the same two spends through an ADK `LlmAgent` and `InMemoryRunner`:

```bash
npm run agent
```

```text tutorial-expect id=example-adk
tool result (call-1):
{
  "status": "refused_by_leeway",
  "tool": "wallet_send",
  "reason": "DO_NOT_SIGN: policy denied: exceeds hard cap of $50",
  "note": "Leeway refused this action. Nothing was signed or sent. Do not retry it with other parameters to get around the policy."
}

ADK tool confirmation for wallet_send:
  Leeway parked wallet_send for the owner's approval (approval 6F3FF92D600D0FB6): above per-transaction limit of $0.5. The owner approves in Leeway (Telegram, decision link or `npx leeway-mcp approve 6F3FF92D600D0FB6`). Approving here does not approve the spend: it lets the agent retry once the owner has approved.

(The app confirms now, without the owner: Leeway still holds the spend. Rerun with --wait to approve it as the owner:
  node leeway-demo.mjs approve "…" 6F3FF92D600D0FB6)

tool result (call-2):
{
  "status": "pending_owner_approval",
  "tool": "wallet_send",
  "approval_id": "6F3FF92D600D0FB6",
  "reason": "above per-transaction limit of $0.5",
  "expires_at": "…",
  "note": "Leeway parked this action for the wallet owner. Nothing was signed or sent. Only the owner can approve it (Telegram, a decision link, or the Leeway CLI); you cannot. Do not retry it with other parameters to get around the limit."
}

model: (scripted model) Done: see the tool results above.
```

The app answered the confirmation with `confirmed: true`, ADK ran the original call again, and the tool reports `pending_owner_approval`: the adapter asked Leeway, and the owner has not approved.

**4. The code that does it** (from `agent.mjs`): the guard's tools become ADK `FunctionTool`s; a parked spend calls `toolContext.requestConfirmation()` with Leeway's reason and approval id, and `leewayConfirmations` finds those requests in the runner's events.

```js
import * as adk from '@google/adk';
import { leewayAdkTools, leewayConfirmations, confirmationMessage } from 'leeway-mcp/adapters/adk';

const agent = new adk.LlmAgent({ name: 'leeway_payer', model, instruction: SYSTEM, tools: await leewayAdkTools(demo.guard, { adk }) });
const runner = new adk.InMemoryRunner({ agent, appName: 'leeway-demo' });
const session = await runner.sessionService.createSession({ appName: 'leeway-demo', userId: 'demo' });
const asks = [];
for await (const e of runner.runAsync({ userId: 'demo', sessionId: session.id, newMessage: { role: 'user', parts: [{ text: TASK }] } })) {
  asks.push(...leewayConfirmations(demo.guard, e));   // { approvalId, reason, prompt, requestId }
}
// the app answers with a FunctionResponse named adk_request_confirmation: "look again", never "approved"
const answer = { role: 'user', parts: asks.flatMap((c) => confirmationMessage(c, true).parts) };
for await (const e of runner.runAsync({ userId: 'demo', sessionId: session.id, newMessage: answer })) { /* the tool's result */ }
```

**5. Approve as the owner.** Run the agent so it waits, and approve from a second terminal with the command it prints (Leeway's own `approve`, against the demo's state folder):

```bash
npm run agent -- --wait
# terminal 2, in the same folder:
node leeway-demo.mjs approve "<state folder>" <approval_id>
```

Terminal 1:

```text tutorial-expect id=example-adk-wait
Waiting for the owner. In another terminal, in this folder:
  node leeway-demo.mjs approve "…" CD80D9485605D3CA
Leeway says approval CD80D9485605D3CA is approved.
tool result (call-2):
{
  "status": "failed",
  "tool": "wallet_send",
  "reason": "the upstream node refused it after Leeway let it through: unknown account",
```

Terminal 2:

```text tutorial-expect id=example-adk-wait
CD80D9485605D3CA approved: Firewall: native transfer → 0x1111111111111111111111111111111111111111 from 0x000000000000000000000000000000000000dEaD on base-sepolia, sends $… (use by … UTC)
```

Once the owner approved, the app confirmed: ADK ran the original call again, the adapter sent the same call with its approval id, and Leeway let it through. The node refused it because nobody holds the demo wallet's key. The re-run call keeps the key of the original call (its invocation and function call id), so the same call asked again gets Leeway's recorded outcome instead of a second spend.

## What just happened

Every spend went to Leeway (simulated, checked against the limits, recorded) before anything could be signed. The refusal came back as a tool result; the parked spend became an ADK tool confirmation, and confirming it only made the tool look again. The spend went out only after the owner's approval in Leeway, once, with the exact parameters that were approved.

ADK's own `requireConfirmation` flag is not used: Leeway, not the tool definition, decides which calls need the owner. `confirmed: false` drops the call; the request stays open in Leeway until it expires.

## Next

- Call keys across invocations, A2A (`allowRemoteToolConfirmation`), `MCPToolset` without the adapter and the other known limits: [ADAPTERS.md, Google ADK (TypeScript)](../ADAPTERS.md#google-adk-typescript).
- Telegram approvals and an owner key: [README, Setup wizard](../../README.md#setup-wizard).
- Named rules on top of the limits: [start from a policy template](policy-v2-templates.md).
- All tutorials: [index](README.md).
