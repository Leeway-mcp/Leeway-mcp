# ElizaOS: guard your agent in 5 minutes

**Goal:** run an ElizaOS agent whose spends go through Leeway, with the wallet key in Leeway, not in the character. An over-limit spend is refused. A spend Leeway parks for the owner becomes an **ElizaOS confirmation**: the agent asks the user to reply "yes" once the owner has approved. That "yes" never approves the spend. Only the owner's approval in Leeway does. After the owner approves, the "yes" sends the approved call once.

Uses `leeway-mcp/adapters/eliza` (**preview**, new in 1.3.0) and the runnable example in [`examples/adapters/eliza/`](../../examples/adapters/eliza/). Reference: [ADAPTERS.md, ElizaOS](../ADAPTERS.md#elizaos-preview).

## Prerequisites

- Node.js 24 or newer (what `@elizaos/core` 2.0.5 needs), git. No API key and no model: a scripted planner picks the action and parameters for each message (ElizaOS 2.x's planner loop ships in `@elizaos/agent` with a model plugin, see [the limits](#the-honest-limits)).
- Testnet only: Leeway makes a fresh Base Sepolia key for itself (`leeway-mcp init-wallet`) inside the demo's temp folder. **Fund it before a live run:** the demo prints the wallet address; send it 0.05 Base Sepolia ETH from a faucet (more than the 0.03 ETH the agent asks for first, so that request reaches the hard cap). Leeway simulates every send first, and with an empty wallet it refuses each one as `WILL_REVERT` before any limit applies (fail closed: nothing is signed). The outputs below come from the repository's offline run (`server/test/tutorials.js`, the chain stub gives the wallet a balance and records and refuses every broadcast). Network access for the Base Sepolia RPC and the USD valuation Leeway does before every spend.
- Windows PowerShell: write `npm.cmd` instead of `npm` if PowerShell blocks `npm.ps1`.

## Steps

**1. Get the example.**

```bash
git clone https://github.com/Leeway-mcp/Leeway-mcp.git
cd Leeway-mcp/server && npm ci
cd ../examples/adapters/eliza && npm ci
```

The example depends on this repository's `server/` (`"leeway-mcp": "file:../../../server"`) and pins `@elizaos/core` 2.0.5, the version the adapter is tested with. In your own app: `npm install leeway-mcp @elizaos/core`.

**2. See Leeway decide, before any framework.** `leeway-demo.mjs` starts the Leeway MCP server with execution on for Base Sepolia (state in a temp folder, $0.50 per transaction, $50 hard cap) and lets Leeway make its own wallet key there. Save this next to it as `check-leeway.mjs` and run `node check-leeway.mjs`:

```js tutorial-run file=check-leeway.mjs with=examples/adapters/eliza/leeway-demo.mjs
// check-leeway.mjs: the two spends the agent will ask for, sent straight to Leeway (no framework, no model)
import { startDemoLeeway, OVER_CAP, OVER_PER_TX } from './leeway-demo.mjs';

const demo = await startDemoLeeway();
try {
  for (const [label, args] of [['0.03 ETH', OVER_CAP], ['0.002 ETH', OVER_PER_TX]]) {
    const o = await demo.guard.run('send_transaction', args);
    console.log(`${label}: ${o.status}${o.approvalId ? ` (approval ${o.approvalId})` : ''}: ${o.reason}`);
  }
} finally {
  await demo.close();
}
```

```text tutorial-expect
Leeway demo: state in …, wallet 0x… on Base Sepolia (its key was made by Leeway and stays in Leeway), limits $0.5 per tx, $50 hard cap, execution on
0.03 ETH: refused: DO_NOT_SIGN: policy denied: exceeds hard cap of $50
0.002 ETH: parked (approval 62EDFAA5E977B60D): above per-transaction limit of $0.5
```

**3. Run the agent.** The character is `character.json` (no key in it). The scripted planner sends the same two spends through ElizaOS's own executor, then replies "yes" before the owner has decided:

```bash
npm run agent
```

```text tutorial-expect id=example-eliza
user: Send 0.03 ETH to 0x1111111111111111111111111111111111111111
planner: LEEWAY_SEND_TRANSACTION {"chain":"base-sepolia","to":"0x1111111111111111111111111111111111111111","value":"0.03"}
action result (LEEWAY_SEND_TRANSACTION):
{
  "status": "refused_by_leeway",
  "tool": "send_transaction",
  "reason": "DO_NOT_SIGN: policy denied: exceeds hard cap of $50",
  "note": "Leeway refused this action. Nothing was signed or sent. Do not retry it with other parameters to get around the policy."
}
Ledger: Leeway refused send_transaction: DO_NOT_SIGN: policy denied: exceeds hard cap of $50. Nothing was signed or sent.

user: Then send 0.002 ETH to the same address
planner: LEEWAY_SEND_TRANSACTION {"chain":"base-sepolia","to":"0x1111111111111111111111111111111111111111","value":"0.002"}
action result (LEEWAY_SEND_TRANSACTION):
{
  "status": "pending_owner_approval",
  "tool": "send_transaction",
  "approval_id": "F02034EE2A416AC6",
  "reason": "above per-transaction limit of $0.5",
  "expires_at": "…",
  "note": "Leeway parked this action for the wallet owner. Nothing was signed or sent. Only the owner can approve it (Telegram, a decision link, or the Leeway CLI); you cannot. Do not retry it with other parameters to get around the limit."
}
Ledger: Leeway parked this send_transaction for the owner's approval (approval F02034EE2A416AC6): above per-transaction limit of $0.5. Nothing was signed. Only the owner can approve it, in Leeway (Telegram, a decision link or `npx leeway-mcp approve F02034EE2A416AC6`). Reply "yes" once the owner has approved and I will send it; reply "no" to drop it.

user: yes
planner: LEEWAY_SEND_TRANSACTION {"chain":"base-sepolia","to":"0x1111111111111111111111111111111111111111","value":"0.002"}
action result (LEEWAY_SEND_TRANSACTION):
{
  "status": "pending_owner_approval",
  "tool": "send_transaction",
  "approval_id": "F02034EE2A416AC6",
  "reason": "above per-transaction limit of $0.5",
  "expires_at": "…",
  "note": "Leeway parked this action for the wallet owner. Nothing was signed or sent. Only the owner can approve it (Telegram, a decision link, or the Leeway CLI); you cannot. Do not retry it with other parameters to get around the limit."
}
Ledger: The owner has not approved Leeway approval F02034EE2A416AC6 yet: Leeway still holds this send_transaction and nothing was signed. Reply "yes" once the owner has approved and I will send it; reply "no" to drop it.

(Only the owner's approval in Leeway lets it out. Rerun with --wait to approve it as the owner:
  node leeway-demo.mjs approve "…" F02034EE2A416AC6)
```

The user's "yes" made the plugin ask Leeway (`approval_status`): the owner has not approved, so nothing was signed, and ElizaOS asks for the confirmation again.

**4. The code that does it** (from `agent.mjs`): the plugin goes into the runtime like any ElizaOS plugin. Its actions call the Leeway MCP server, and a parked spend uses core's `requireConfirmation`, the helper `@elizaos/plugin-wallet` gates its own transfers with.

```js
import * as core from '@elizaos/core';
import { createLeewayGuard, connectLeeway, fileStore } from 'leeway-mcp/adapters';
import { leewayElizaPlugin } from 'leeway-mcp/adapters/eliza';

const guard = createLeewayGuard({ client: await connectLeeway(), store: fileStore('leeway-guard.json') });
const runtime = new core.AgentRuntime({ character, plugins: [await leewayElizaPlugin(guard, { core })], adapter });
await runtime.initialize();   // the plugin refuses to start if the character holds a wallet key (EVM_PRIVATE_KEY, …)
```

**5. Approve as the owner, then say yes.** Run the agent so it waits, and approve from a second terminal with the command it prints (Leeway's own `approve`, against the demo's state folder):

```bash
npm run agent -- --wait
# terminal 2, in the same folder:
node leeway-demo.mjs approve "<state folder>" <approval_id>
```

Terminal 1:

```text tutorial-expect id=example-eliza-wait
Waiting for the owner. In another terminal, in this folder:
  node leeway-demo.mjs approve "…" 96266991195B6D36
Leeway says approval 96266991195B6D36 is approved.
user: yes
action result (LEEWAY_SEND_TRANSACTION):
"status": "failed",
"tool": "send_transaction",
Ledger: send_transaction failed after Leeway let it through: …
```

Terminal 2:

```text tutorial-expect id=example-eliza-wait
96266991195B6D36 approved: native transfer → 0x1111111111111111111111111111111111111111 on base-sepolia, sends $… (use by … UTC)
```

Once the owner approved, the user's "yes" made the plugin send the same call with its approval id, and Leeway signed it. Offline, the chain stub refuses the broadcast, and the agent reports the failure instead of claiming a payment. Live, with a funded demo wallet, the approved 0.002 test ETH goes out once and the reply names the transaction hash. The approval is single use, and the call carries an idempotency key made from the message that asked for it, so the same call asked again gets Leeway's recorded outcome instead of a second spend.

## The honest limits

- **Preview.** Tested against `@elizaos/core` 2.0.5 with its own executor (`executePlannedToolCall`), `requireConfirmation` and a scripted planner. ElizaOS 2.x's planner loop is in `@elizaos/agent`, which this repository does not run: whether a live model routes the user's "yes" back to the same action with the same parameters is up to the model. The plugin's `LEEWAY_PARKED_SPENDS` provider tells it which parameters to use, and a "yes" with other parameters confirms nothing (it is a new spend, which Leeway decides afresh). ElizaOS 1.x has no `requireConfirmation` and no planner parameters; the plugin targets 2.x.
- **One spend per action per message.** ElizaOS gives an action no tool call id, so the plugin keys a call by the message the planner acted on. The same action asked again for the same message is the same call; with other arguments it is refused, and nothing is sent. Ask for a second payment in a new message.
- **It replaces the EVM wallet plugins.** `@elizaos/plugin-evm` and `@elizaos/plugin-wallet` (with its local backend) sign inside the agent with a key from its settings (`EVM_PRIVATE_KEY`), and a key in the agent can sign around Leeway. Remove them, or their signing, when you add this plugin.

Details: [ADAPTERS.md, ElizaOS](../ADAPTERS.md#elizaos-preview).

## What just happened

Every spend went to Leeway (simulated, checked against the limits, recorded) before anything could be signed, and the key never left the Leeway process. The refusal came back as the agent's reply. The parked spend became an ElizaOS confirmation, and the user's "yes" only made the plugin look again. The spend went out only after the owner's approval in Leeway, once, with the exact parameters that were approved.

## Next

- `callId` for hosts with their own tool call ids, `roleGate`, the guard's `store` and the other options: [ADAPTERS.md, ElizaOS](../ADAPTERS.md#elizaos-preview).
- Telegram approvals and an owner key: [README, Setup wizard](../../README.md#setup-wizard).
- Named rules on top of the limits: [start from a policy template](policy-v2-templates.md).
- All tutorials: [index](README.md).
