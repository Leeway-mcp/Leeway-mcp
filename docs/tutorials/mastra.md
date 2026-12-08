# Mastra: guard your agent in 5 minutes

**Goal:** run a Mastra agent whose spends go through Leeway. An over-limit spend is refused, and a spend Leeway parks for the owner becomes a Mastra **tool suspension** (`finishReason: 'suspended'`). Resuming the run never approves the spend: only the owner's approval in Leeway does. After the owner approves, the resumed tool sends the approved call once.

Uses `leeway-mcp/adapters/mastra` (new in 1.1.0) and the runnable example in [`examples/adapters/mastra/`](../../examples/adapters/mastra/). Reference: [ADAPTERS.md, Mastra](../ADAPTERS.md#mastra).

## Prerequisites

- Node.js 22.13 or newer (what `@mastra/core` 1.87.0 needs), git. No API key (a scripted model asks for the spends; set `OPENAI_API_KEY` to use a real model through Mastra's model router).
- Testnet only: the demo spends from `0x…dEaD` on Base Sepolia, a wallet that holds test ETH and whose key nobody has, with Leeway running read-only (`LEEWAY_EXECUTION=off`). Nothing can move. Network access for the Base Sepolia RPC and the USD valuation Leeway does before every spend.
- Windows PowerShell: write `npm.cmd` instead of `npm` if PowerShell blocks `npm.ps1`.

## Steps

**1. Get the example.**

```bash
git clone https://github.com/Leeway-mcp/Leeway-mcp.git
cd Leeway-mcp/server && npm ci
cd ../examples/adapters/mastra && npm ci
```

The example depends on this repository's `server/` (`"leeway-mcp": "file:../../../server"`) and pins `@mastra/core` 1.87.0, the version the adapter is tested with. In your own app: `npm install leeway-mcp @mastra/core zod`.

**2. See Leeway decide, before any framework.** `leeway-demo.mjs` starts Leeway (the MCP server and the [Leeway Firewall](firewall.md) in front of Base Sepolia, state in a temp folder, $0.50 per transaction, $50 hard cap) and a guard with one action, `wallet_send`. Save this next to it as `check-leeway.mjs` and run `node check-leeway.mjs`:

```js tutorial-run file=check-leeway.mjs with=examples/adapters/mastra/leeway-demo.mjs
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
0.002 ETH: parked (approval 62EDFAA5E977B60D): above per-transaction limit of $0.5
```

**3. Run the agent.** The scripted model asks for the same two spends through a Mastra agent:

```bash
npm run agent
```

```text tutorial-expect id=example-mastra
tool result (call-1):
{
  "status": "refused_by_leeway",
  "tool": "wallet_send",
  "reason": "DO_NOT_SIGN: policy denied: exceeds hard cap of $50",
  "note": "Leeway refused this action. Nothing was signed or sent. Do not retry it with other parameters to get around the policy."
}

Mastra suspension for wallet_send:
  Leeway parked wallet_send for the owner's approval (approval 62EDFAA5E977B60D): above per-transaction limit of $0.5. The owner approves in Leeway (Telegram, decision link or `npx leeway-mcp approve 62EDFAA5E977B60D`). Approving here does not approve the spend: it lets the agent retry once the owner has approved.

(The app resumes now, without the owner: Leeway still holds the spend. Rerun with --wait to approve it as the owner:
  node leeway-demo.mjs approve "…" 62EDFAA5E977B60D)

Mastra suspension for wallet_send (still waiting for the owner):
  Leeway parked wallet_send for the owner's approval (approval 62EDFAA5E977B60D): above per-transaction limit of $0.5. The owner approves in Leeway (Telegram, decision link or `npx leeway-mcp approve 62EDFAA5E977B60D`). Approving here does not approve the spend: it lets the agent retry once the owner has approved.

Still suspended: the owner has not approved. The run stays suspended until the app resumes or declines it ({ approved: false }).
```

The app resumed the run with `{ approved: true }`, and the tool suspended again with the same approval id (`still_pending: true`): Mastra ran the tool again, the adapter asked Leeway, and the owner has not approved.

**4. The code that does it** (from `agent.mjs`): the guard's tools become Mastra tools, and a parked spend calls Mastra's `suspend()` with Leeway's approval id and reason. Suspension uses Mastra snapshots, so the Mastra instance needs storage.

```js
import * as mastraTools from '@mastra/core/tools';
import { Mastra } from '@mastra/core';
import { Agent } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { leewayMastraTools, leewaySuspension } from 'leeway-mcp/adapters/mastra';

const tools = await leewayMastraTools(demo.guard, { tools: mastraTools });
const mastra = new Mastra({ agents: { payer: new Agent({ id: 'payer', name: 'Leeway-guarded payer', instructions: SYSTEM, model, tools }) }, storage: new InMemoryStore() });
const agent = mastra.getAgent('payer');
let out = await agent.generate(TASK, { maxSteps: 6 });
if (out.finishReason === 'suspended') {
  console.log(leewaySuspension(demo.guard, out).prompt);   // Leeway's reason and approval id
  out = await agent.resumeGenerate({ approved: true }, { runId: out.runId, toolCallId: out.suspendPayload.toolCallId });
}
```

**5. Approve as the owner, then resume.** Run the agent so it waits, and approve from a second terminal with the command it prints (Leeway's own `approve`, against the demo's state folder):

```bash
npm run agent -- --wait
# terminal 2, in the same folder:
node leeway-demo.mjs approve "<state folder>" <approval_id>
```

Terminal 1:

```text tutorial-expect id=example-mastra-wait
Waiting for the owner. In another terminal, in this folder:
  node leeway-demo.mjs approve "…" EFD37FC3646124CA
Leeway says approval EFD37FC3646124CA is approved.
tool result (call-2):
{
  "status": "failed",
  "tool": "wallet_send",
  "reason": "the upstream node refused it after Leeway let it through: unknown account",
```

Terminal 2:

```text tutorial-expect id=example-mastra-wait
EFD37FC3646124CA approved: Firewall: native transfer → 0x1111111111111111111111111111111111111111 from 0x000000000000000000000000000000000000dEaD on base-sepolia, sends $… (use by … UTC)
```

Once the owner approved, the app resumed the run: Mastra ran the tool again under the same run id and tool call id, the adapter sent the same call with its approval id, and Leeway let it through. The node refused it because nobody holds the demo wallet's key. The approval is single use and the call carries an idempotency key made from Mastra's run id and tool call id, so the same tool call asked again gets Leeway's recorded outcome instead of a second spend.

## The honest limit: workflow steps

The agent tool call above has an identity Leeway can key on (the run id and the tool call id). A Leeway tool used as a **workflow step** (`createStep(tool)`) does not: Mastra 1.87.0 passes a tool only the run id and the workflow id, with no step id, attempt or iteration. So the adapter mints a key per step execution and carries it in the suspend payload, and `run.resume({ step, resumeData: { approved: true } })` continues that same call. But **a step that Mastra executes again without resume data** (a run restarted or recovered after the process stopped before the step's result was saved) is a new call under a new key, and **can pay again**, within Leeway's limits like any other call. When that matters, pay from an agent tool call, or keep paying steps behind a check of your own. Details: [ADAPTERS.md, Mastra, known limits](../ADAPTERS.md#mastra).

## What just happened

Every spend went to Leeway (simulated, checked against the limits, recorded) before anything could be signed. The refusal came back as a tool result; the parked spend became a Mastra tool suspension, and resuming it only made the tool look again. The spend went out only after the owner's approval in Leeway, once, with the exact parameters that were approved.

## Next

- `stream()` and `tool-call-suspended` chunks, `{ approved: false }`, `autoResumeSuspendedTools`, the guard's `store` and the other known limits: [ADAPTERS.md, Mastra](../ADAPTERS.md#mastra).
- Telegram approvals and an owner key: [README, Setup wizard](../../README.md#setup-wizard).
- Named rules on top of the limits: [start from a policy template](policy-v2-templates.md).
- All tutorials: [index](README.md).
