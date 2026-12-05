# Leeway + Coinbase AgentKit (adapter)

AgentKit actions sign with the wallet provider directly and have no approval step. Here the AgentKit wallet sends through the **Leeway Firewall**: every transaction an action sends is simulated, checked against the owner's policy, parked for the owner or refused, and recorded in Leeway's ledger.

```js
import { AgentKit, ViemWalletProvider, walletActionProvider } from '@coinbase/agentkit';
import { createWalletClient } from 'viem';
import { firewallTransport } from 'leeway-mcp/adapters/firewall';
import { guardWalletProvider, leewayAgentKitActions } from 'leeway-mcp/adapters/agentkit';

const walletClient = createWalletClient({ account, chain: baseSepolia, transport: firewallTransport({ url: process.env.LEEWAY_FIREWALL_URL }) }); // no default URL
const walletProvider = guardWalletProvider(new ViemWalletProvider(walletClient)); // refuses off-RPC signatures
const agentKit = await AgentKit.from({ walletProvider, actionProviders: [walletActionProvider()] });
const actions = leewayAgentKitActions(agentKit.getActions()); // firewall answers as pending_owner_approval / refused_by_leeway
```

- `firewallTransport()` keeps the signed bytes of a parked raw transaction. AgentKit re-signs a retried send (new fees); after the owner approves, the retry sends exactly the bytes the owner approved.
- `guardWalletProvider()` refuses `signMessage`, `signTypedData` and `sign`: a local key signs them without any RPC call, so the firewall would never see them (an x402 or Permit signature is a spend).
- Give `actions` to your agent framework; the other examples show the approval side.

## Run it

```bash
(cd ../../../server && npm install)   # the adapters come from this repository's server/
npm install
npm run agent                         # no keys: AgentKit's native_transfer, refused and then parked
npm run agent -- --wait               # then approve it as the owner from another terminal (the command is printed)
```

Expected:

```
native_transfer 1 ETH (above the hard cap):                   { "status": "refused_by_leeway", "reason": "DO_NOT_SIGN: policy denied: exceeds hard cap of $50", ... }
native_transfer 0.002 ETH (above the per-transaction limit):  { "status": "pending_owner_approval", "approval_id": "…", ... }
walletProvider.signTypedData (never reaches an RPC):          Leeway Firewall: refused (signTypedData signs locally without any RPC call, …)
```

The demo wallet is a JSON-RPC account (`0x…dEaD` on Base Sepolia): the node behind the firewall would hold its key, and here nobody does, so nothing can be signed. With `--wait`, after the owner approves, Leeway lets the transfer through and the public RPC answers "unknown account" (viem then retries as `wallet_sendTransaction`, which the firewall never passes through). With your own testnet key, use `privateKeyToAccount(...)`: the transaction is signed locally and sent as `eth_sendRawTransaction`, which the firewall decodes and checks the same way.

Read-only by default: the server runs with `LEEWAY_EXECUTION=off` and all state is in a temp folder. `telemetry.mjs` answers AgentKit 0.10.4's analytics requests locally (`AGENTKIT_TELEMETRY=on` sends them). Pinned: `@coinbase/agentkit` 0.10.4, `viem` 2.38.3, `zod` 3.25.76. Needs network access.

Known limits: AgentKit reads (balances, receipts, gas estimates) go to the chain's public RPC or `RPC_URL`, not the firewall. Wallet providers that sign and send through a hosted API (CDP server wallets) never use an RPC URL, so the firewall cannot guard them. An agent that holds its own key can always send somewhere else: isolate it, or keep the key behind the firewall ([docs/FIREWALL.md](../../../docs/FIREWALL.md)). See [docs/ADAPTERS.md](../../../docs/ADAPTERS.md).
