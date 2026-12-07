# Coinbase AgentKit: guard your agent in 5 minutes

**Goal:** give an AgentKit agent a wallet whose every transaction goes through the Leeway Firewall: an over-limit transfer is refused, one above the per-transaction limit is parked for the owner, and signatures the firewall could never see are refused outright.

AgentKit's actions sign through the wallet provider and have no approval step of their own. `leeway-mcp/adapters/agentkit` puts the wallet behind the firewall and turns the firewall's answers into results the model can read. Runnable example: [`examples/adapters/agentkit/`](../../examples/adapters/agentkit/). Reference: [ADAPTERS.md, Coinbase AgentKit](../ADAPTERS.md#coinbase-agentkit).

## Prerequisites

- Node.js 22, git. No API key and no CDP key: the example calls AgentKit's own `native_transfer` action directly.
- Testnet only: the wallet is a JSON-RPC account for `0x…dEaD` on Base Sepolia, which holds test ETH and whose key nobody has, with Leeway running read-only (`LEEWAY_EXECUTION=off`). Nothing can move. Network access for the Base Sepolia RPC and the USD valuation Leeway does before every spend.
- Windows PowerShell: write `npm.cmd` instead of `npm` if PowerShell blocks `npm.ps1`.

## Steps

**1. Get the example.**

```bash
git clone https://github.com/Leeway-mcp/Leeway-mcp.git
cd Leeway-mcp/server && npm ci
cd ../examples/adapters/agentkit && npm ci
```

The example depends on this repository's `server/` (`"leeway-mcp": "file:../../../server"`). In your own app: `npm install leeway-mcp @coinbase/agentkit viem`.

**2. See Leeway decide, before AgentKit.** `leeway-demo.mjs` starts Leeway (the MCP server and the [Leeway Firewall](firewall.md) in front of Base Sepolia, state in a temp folder, $0.50 per transaction, $50 hard cap) and a guard with one action, `wallet_send`, from the same wallet. Save this next to it as `check-leeway.mjs` and run `node check-leeway.mjs`:

```js tutorial-run file=check-leeway.mjs with=examples/adapters/agentkit/leeway-demo.mjs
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

**3. Run AgentKit through the firewall.** The example calls `native_transfer` for 1 ETH and 0.002 ETH, then tries `signTypedData`:

```bash
npm run agent
```

```text tutorial-expect id=example-agentkit
native_transfer 1 ETH (above the hard cap):
{
  "status": "refused_by_leeway",
  "tool": "WalletActionProvider_native_transfer",
  "reason": "DO_NOT_SIGN: policy denied: exceeds hard cap of $50",
  "note": "Leeway refused this action. Nothing was signed or sent. Do not retry it with other parameters to get around the policy."
}

native_transfer 0.002 ETH (above the per-transaction limit):
{
  "status": "pending_owner_approval",
  "tool": "WalletActionProvider_native_transfer",
  "approval_id": "205189082CDC0004",
  "reason": "above per-transaction limit of $0.5",
  "note": "Leeway parked this action for the wallet owner. Nothing was signed or sent. Only the owner can approve it (Telegram, a decision link, or the Leeway CLI); you cannot. Do not retry it with other parameters to get around the limit."
}

walletProvider.signTypedData (never reaches an RPC):
Leeway Firewall: refused (signTypedData signs locally without any RPC call, so Leeway cannot check it; this wallet only sends transactions through the firewall)

Rerun with --wait to approve it as the owner:
  node leeway-demo.mjs approve "…" 205189082CDC0004
```

**4. The code that does it** (from `agent.mjs`): the wallet client's transport is the firewall, the wallet provider refuses local-only signatures, and the actions' results are read for firewall answers.

```js
import { AgentKit, ViemWalletProvider, walletActionProvider } from '@coinbase/agentkit';
import { createWalletClient } from 'viem';
import { baseSepolia } from 'viem/chains';
import { firewallTransport } from 'leeway-mcp/adapters/firewall';
import { guardWalletProvider, leewayAgentKitActions } from 'leeway-mcp/adapters/agentkit';

const walletClient = createWalletClient({ account: { address: DEMO_FROM, type: 'json-rpc' }, chain: baseSepolia, transport: firewallTransport({ url: demo.firewall.url }) });
const walletProvider = guardWalletProvider(new ViemWalletProvider(walletClient));
const agentKit = await AgentKit.from({ walletProvider, actionProviders: [walletActionProvider()] });
const actions = leewayAgentKitActions(agentKit.getActions()); // give these to your framework as usual
```

With your own testnet key, use `privateKeyToAccount(...)` as the account: the transaction is signed locally and sent as `eth_sendRawTransaction`, which the firewall decodes and checks the same way.

**5. Approve as the owner.** Run it so it waits, and approve from a second terminal with the command it prints:

```bash
npm run agent -- --wait
# terminal 2, in the same folder:
node leeway-demo.mjs approve "<state folder>" <approval_id>
```

Terminal 1:

```text tutorial-expect id=example-agentkit-wait
Waiting for the owner. In another terminal, in this folder:
  node leeway-demo.mjs approve "…" 205189082CDC0004
Leeway says approval 205189082CDC0004 is approved.
native_transfer 0.002 ETH again, after the owner's decision:
```

Terminal 2:

```text tutorial-expect id=example-agentkit-wait
205189082CDC0004 approved: Firewall: native transfer → 0x1111111111111111111111111111111111111111 from 0x000000000000000000000000000000000000dEaD on base-sepolia, sends $… (use by … UTC)
```

Once the owner approved, the same transfer (matched on its exact `from`, `to`, `value` and `data`) went through the firewall; the node refuses it because nobody holds the demo wallet's key.

## What just happened

AgentKit kept its own actions and wallet provider; only the transport changed. Every transaction was simulated on Base Sepolia, checked against the limits and refused, parked or forwarded by the firewall, and the model saw Leeway's answer instead of a raw RPC error. `signTypedData` was refused because a local account signs it without any RPC call, so the firewall could never check it (an x402 or Permit signature is a spend).

## Next

- Known limits: AgentKit reads go to the chain's public RPC, and hosted-API wallets (CDP server wallets) never use an RPC URL, so the firewall cannot guard them: [ADAPTERS.md](../ADAPTERS.md#coinbase-agentkit).
- AgentKit has no approval flow of its own: use the adapter of your agent framework for the human side ([Vercel AI SDK](vercel-ai.md), [LangChain.js](langchain-js.md)).
- What the firewall does with each request, and its threat model: [Leeway Firewall in 5 minutes](firewall.md), [FIREWALL.md](../FIREWALL.md).
- All tutorials: [index](README.md).
