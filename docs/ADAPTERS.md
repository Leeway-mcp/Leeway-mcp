# Framework adapters

_New in the next release (unreleased). Design notes and sources: [design/adapters.md](design/adapters.md)._

Leeway's checks inside the frameworks agents are built with: the Vercel AI SDK, the OpenAI Agents SDK (JS), LangChain.js and Coinbase AgentKit. There are two ways in, and you can use both:

1. **MCP (no adapter).** Every one of these frameworks has an MCP client, so it can use Leeway's MCP server as it is: the agent gets Leeway's tools, and every spend goes through Leeway's policy, simulation, approvals and ledger. Runnable examples: [`integrations/`](../integrations/).
2. **The adapters** (`leeway-mcp/adapters/*`, shipped inside the `leeway-mcp` package). They add two things MCP alone does not give:
   - **Leeway's "parked for the owner" becomes the framework's own approval flow** (an AI SDK tool approval request, an Agents SDK interruption, a LangChain human-in-the-loop interrupt), so your app's approval UI shows it, and the run resumes when the owner has decided.
   - **A wallet you already have sends through Leeway.** `firewallSend()` and `firewallTransport()` route an agent's own wallet (a viem account, a node or wallet backend that holds the key, AgentKit's `ViemWalletProvider`) through the [Leeway Firewall](FIREWALL.md).

Runnable examples, with no keys and nothing that can sign: [`examples/adapters/`](../examples/adapters/).

## What the adapters never do

- **They only route.** Every decision (policy, simulation, approval, the ledger) is made by the Leeway server or the Leeway Firewall. An adapter sends the call there and reads the answer.
- **A framework's approval never approves a spend.** When the app approves an interruption (or a framework approves automatically, `alwaysApprove`, an AI SDK `'approved'` status), the adapter asks Leeway again. It sends the same call with its approval id only when Leeway says the **owner** approved it (`approval_status`, read-only). Otherwise the model is told the spend is still waiting. Approvals stay bound to the exact parameters and single use, in Leeway. Rejecting in the app drops the call; the parked request expires in Leeway.
- **Fail closed.** If Leeway or the firewall cannot be reached, does not answer in time, or answers something the adapter cannot read, the outcome is `refused` and nothing was sent. An unreadable approval status is never an approval.
- **One tool call never runs twice.** The adapter remembers each call by the framework's tool call id. The approval hook and the tool share the result, and a call that ran is never sent again under the same id.
- **No framework is a dependency.** `leeway-mcp` does not depend on any framework library. You pass your framework's module in (`{ ai }`, `{ agents }`, `{ tools }`), or the adapter imports it from your app.

## The core: a guard

```js
import { connectLeeway, createLeewayGuard } from 'leeway-mcp/adapters';
import { firewallSend } from 'leeway-mcp/adapters/firewall';

const leeway = await connectLeeway();              // stdio: this package's own server; or { url, token } for `leeway-mcp http`
const guard = createLeewayGuard({
  client: leeway,
  actions: { wallet_send: firewallSend({ account }) },   // optional: your own wallet, through the firewall
});
```

`connectLeeway()` passes only `LEEWAY_*` variables to the server it starts (never an LLM key). Each call ends as one of four outcomes:

| Outcome | Meaning | What the model sees |
|---|---|---|
| `done` | Leeway ran it (a read, or a spend the policy allowed) | the tool's result |
| `parked` | parked for the owner (`approval_id`); nothing was signed | `{"status": "pending_owner_approval", "approval_id": …, "note": "only the owner can approve…"}` |
| `refused` | refused by Leeway, or Leeway unreachable (fail closed) | `{"status": "refused_by_leeway", "reason": …}` |
| `failed` | let through, then failed (the node refused it, a payment failed) | `{"status": "failed", "reason": …}` |

`guard.run(name, args, { key })` routes one call; `guard.status(id)` and `guard.waitForApproval(id)` read the owner's decision; `waitForOwnerMs` makes a resumed call wait for the owner before it reports "still waiting". A new call identical to a parked one waits on that same approval instead of asking the owner again.

## Vercel AI SDK

```js
import * as ai from 'ai';
import { leewayAiTools } from 'leeway-mcp/adapters/vercel-ai';

const { tools, toolApproval } = await leewayAiTools(guard, { ai });
const result = await ai.generateText({ model, tools, toolApproval, prompt });
// a parked spend: result.content has a 'tool-approval-request' (reason: Leeway's reason and approval id)
```

- **Guarded:** every Leeway tool and guard action; spends through the firewall action.
- **Approval mapping:** `toolApproval` (generic function) sends a signing call to Leeway: parked, it returns `{ type: 'user-approval', reason }`; allowed or refused, `undefined` and the tool returns that outcome without a second call. Chain your own rules with `(o) => leeway(o) ?? mine(o)`.
- **Known limits:** after the app answers a request, the AI SDK runs the tool once; if the owner has not approved yet, the model gets "still waiting", and the request is closed. The model (or your app) calls again later: an identical call picks up the same Leeway approval. The AI SDK puts the results of tools it ran after an approval response in `result.initialResponseMessages`: keep them in the history. Tested with `ai` 7.1.1.

## OpenAI Agents SDK (JS)

```js
import * as agents from '@openai/agents';
import { leewayAgentTools, leewayInterruption } from 'leeway-mcp/adapters/openai-agents';

const agent = new agents.Agent({ name, instructions, tools: await leewayAgentTools(guard, { agents }) });
let result = await agents.run(agent, input);
for (const item of result.interruptions) {
  console.log(leewayInterruption(guard, item));   // { approvalId, reason, prompt }
  result.state.approve(item);                     // "look again": only the owner's approval lets it out
}
result = await agents.run(agent, result.state);
```

- **Guarded:** every Leeway tool and guard action, as function tools (`strict: false`, Leeway's JSON schemas without `approval_id`).
- **Approval mapping:** a signing tool's `needsApproval` sends the call to Leeway and is `true` only when Leeway parked it, and from then on for that call (the SDK evaluates it again after state restoration). `state.reject(item)` drops the call.
- **Known limits:** the Agents SDK's local MCP servers (`MCPServerStdio`, `MCPServerStreamableHttp`) have no approval hook, so path 1 cannot map approvals; use these function tools for that. Parked calls are remembered in memory: a run restored in another process asks Leeway again (a second request to the owner, never a second spend). Pass a persistent, Map-compatible `store` to `createLeewayGuard` to avoid that. Tested with `@openai/agents` 0.23.1.

## LangChain.js

```js
import * as tools from '@langchain/core/tools';
import { createAgent, humanInTheLoopMiddleware } from 'langchain';
import { leewayLangChainTools, leewayInterruptOn } from 'leeway-mcp/adapters/langchain';

const agent = createAgent({
  model, tools: await leewayLangChainTools(guard, { tools }), checkpointer,
  middleware: [humanInTheLoopMiddleware({ interruptOn: leewayInterruptOn(guard) })],
});
// a parked spend: result.__interrupt__ (description: Leeway's reason and approval id)
// resume: agent.invoke(new Command({ resume: { decisions: [{ type: 'approve' }] } }), config)
```

- **Guarded:** every Leeway tool and guard action, as structured tools.
- **Approval mapping:** `leewayInterruptOn()` gives each signing tool a `when` predicate (Leeway parked it, and the same answer when the run resumes) and a description; only `approve` and `reject` are offered (an edited call would be a new call, which Leeway decides afresh).
- **Known limits:** interrupts need a checkpointer. Same in-memory note as above. Tested with `langchain` 1.6.10, `@langchain/core` 1.5.2, `@langchain/langgraph` 1.7.7.

## Coinbase AgentKit

```js
import { AgentKit, ViemWalletProvider } from '@coinbase/agentkit';
import { createWalletClient } from 'viem';
import { firewallTransport } from 'leeway-mcp/adapters/firewall';
import { guardWalletProvider, leewayAgentKitActions } from 'leeway-mcp/adapters/agentkit';

const walletClient = createWalletClient({ account, chain: baseSepolia, transport: firewallTransport() });
const walletProvider = guardWalletProvider(new ViemWalletProvider(walletClient));
const agentKit = await AgentKit.from({ walletProvider, actionProviders });
const actions = leewayAgentKitActions(agentKit.getActions());
```

- **Guarded:** every transaction AgentKit's actions send through this wallet goes through the firewall (simulation, policy, approval, ledger). `firewallTransport` keeps the signed bytes of a parked raw transaction: AgentKit re-signs a retried send (new fees), so after the owner approves, the retry sends exactly the approved bytes.
- **Approval mapping:** AgentKit has no approval flow. `leewayAgentKitActions` turns a firewall answer in an action's result into the outcomes above, so the model sees `pending_owner_approval` with the approval id; use the adapter of your agent framework for the human side.
- **Known limits:** `guardWalletProvider` refuses `signMessage`, `signTypedData` and `sign`: a viem local account signs them without any RPC call, so the firewall never sees them (an x402 or Permit signature is a spend). Allow one only after review (`{ allow: ['signMessage'] }`). AgentKit reads (balances, receipts, gas estimates) go to the chain's public RPC or `RPC_URL`, not the firewall. Wallet providers that sign and send through a hosted API (CDP server wallets) never go through an RPC URL, so the firewall cannot guard them. Same boundary as [FIREWALL.md](FIREWALL.md): an agent that holds its own key can always send somewhere else; isolate it or keep the key behind the firewall. Tested with `@coinbase/agentkit` 0.10.4.

## The Firewall helpers (any wallet)

| Helper | What it does |
|---|---|
| `firewallSend({ account \| from, url, token })` | A guard action `{ to, value, data }`. With a viem local `account` it prepares the transaction through the firewall, signs locally and sends the raw bytes (kept for the approved retry); with `from` it sends `eth_sendTransaction` for an upstream that holds the key |
| `firewallTransport({ url, token })` | A viem transport: bearer token, no automatic retries, parked raw bytes kept for the approved retry |
| `firewallOutcome(error)` | Reads a firewall answer out of a viem, ethers or AgentKit error (`parked`, `refused`, `failed`, or null) |
| `firewallHealth(url)` | `GET /health`: throws when no Leeway Firewall answers, so an agent can refuse to start |
| `startFirewall({ upstream })` | Runs this package's `leeway-mcp proxy` as a child process (examples, tests) |

The firewall URL defaults to `LEEWAY_FIREWALL_URL`, then `http://127.0.0.1:8545`; the token to `LEEWAY_PROXY_TOKEN`.

## Tests

- `npm test` runs `test/adapters.js` offline: the outcomes, the guard, every binding against fakes of the framework interfaces, and a real Leeway MCP server plus a real firewall (chain stub, fake upstream) end to end.
- `npm run test:adapters-frameworks` runs the bindings inside the real frameworks with scripted models (no API key, no network). It needs the libraries installed in a separate folder, see the header of `test/adapters-frameworks.js`; it skips when `LEEWAY_ADAPTER_FRAMEWORKS` is not set.
