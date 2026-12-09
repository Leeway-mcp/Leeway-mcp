# Leeway + ElizaOS (adapter, preview)

An ElizaOS agent ([`character.json`](character.json)) whose spends go through the Leeway MCP server, with the wallet key in Leeway, not in the character. The plugin's actions (`LEEWAY_SEND_TRANSACTION`, `LEEWAY_EXECUTE_SWAP`, `LEEWAY_X402_PAY`, `LEEWAY_POLICY_CHECK`) replace the signing actions of `@elizaos/plugin-evm` / `@elizaos/plugin-wallet`. A spend Leeway parks for the owner becomes an **ElizaOS confirmation** (core's `requireConfirmation`): the agent asks the user to reply "yes" once the owner has approved. The "yes" never approves the spend: the plugin asks Leeway again and sends the same call with its approval id only when the **owner** approved it in Leeway (Telegram, a decision link or the CLI). "no" drops it.

```js
import * as core from '@elizaos/core';
import { leewayElizaPlugin } from 'leeway-mcp/adapters/eliza';

const runtime = new core.AgentRuntime({ character, plugins: [await leewayElizaPlugin(guard, { core })], adapter });
await runtime.initialize();   // the plugin refuses to start if the character holds a wallet key (EVM_PRIVATE_KEY, …)
```

`leeway-demo.mjs` (this folder's own variant: MCP spend tools, no firewall) starts the Leeway MCP server with execution on for Base Sepolia, lets Leeway make its own key there (`leeway-mcp init-wallet`, in the demo's temp folder, which is the Leeway process's HOME) and builds the guard:

```js
const guard = createLeewayGuard({ client: await connectLeeway(), include: ['policy_check', 'send_transaction', 'execute_swap', 'x402_pay', 'approval_status'] });
```

## Run it

```bash
(cd ../../../server && npm install)   # the adapters come from this repository's server/
npm ci
npm run agent                         # no keys, no model: a refused spend, a parked one, and a "yes" before the owner decided
npm run agent -- --wait               # then approve it as the owner from another terminal (the command is printed), and "yes" again
```

Expected:

```
user: Send 0.03 ETH to 0x1111111111111111111111111111111111111111
Ledger: Leeway refused send_transaction: DO_NOT_SIGN: policy denied: exceeds hard cap of $50. Nothing was signed or sent.
user: Then send 0.002 ETH to the same address
Ledger: Leeway parked this send_transaction for the owner's approval (approval …): above per-transaction limit of $0.5. … Reply "yes" once the owner has approved and I will send it; reply "no" to drop it.
user: yes
Ledger: The owner has not approved Leeway approval … yet: Leeway still holds this send_transaction and nothing was signed. …
```

With `--wait`, after you approve as the owner, the user's "yes" makes the plugin send the approved call once; with a funded wallet the reply names the transaction hash.

**Fund the wallet before a live run.** The demo prints the address of the key Leeway made; send it 0.05 Base Sepolia ETH from a faucet (more than the 0.03 ETH asked for first, so that request reaches the hard cap). Leeway simulates every send first: with an empty wallet it refuses each one as `WILL_REVERT` before any limit applies (nothing is signed), so you see no refusal by the hard cap and no parked spend. The repository's tutorial test runs the example offline with its chain stub, which gives the wallet a balance and refuses every broadcast.

No model: ElizaOS 2.x's planner loop (the model that picks an action and its parameters) ships in `@elizaos/agent` with a model plugin. A script plays that part here and hands each call to ElizaOS's own executor (`executePlannedToolCall`: parameter validation, role and context gates, the handler, callbacks). `memory-adapter.mjs` is a minimal in-memory database adapter for the demo; a real agent uses a persistence plugin such as `@elizaos/plugin-sql`.

Testnet only: all state is in a temp folder (`LEEWAY_DEMO_STATE` to choose one), never `~/.leeway-mcp`, and the key Leeway makes is a fresh Base Sepolia key that holds only what you send it. Limits: `LEEWAY_PER_TX_LIMIT_USD` (0.5), `LEEWAY_HARD_CAP_USD` (50), `LEEWAY_DAILY_LIMIT_USD` (50). Needs network access (Base Sepolia RPC, price feeds) and Node 24.

Pinned: `@elizaos/core` 2.0.5. Preview: see the known limits in [docs/ADAPTERS.md](../../../docs/ADAPTERS.md#elizaos-preview) and the [tutorial](../../../docs/tutorials/elizaos.md).
