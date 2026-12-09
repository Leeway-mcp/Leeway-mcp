# Framework adapters

_New in 1.0.0; Mastra and Google ADK (TypeScript) new in 1.1.0; Pydantic AI and CrewAI (Python, `leeway-guard` preview) in 1.2.0; ElizaOS (preview) new in 1.3.0. Design notes and sources: [design/adapters.md](design/adapters.md)._

Leeway's checks inside the frameworks agents are built with: the Vercel AI SDK, the OpenAI Agents SDK (JS), LangChain.js, Mastra, Google's Agent Development Kit for TypeScript, ElizaOS (preview, [below](#elizaos-preview)) and Coinbase AgentKit; for Python agents (OpenAI Agents SDK, LangChain, Pydantic AI, CrewAI), the `leeway-guard` package (preview, [below](#python-leeway-guard-preview)). There are two ways in, and you can use both:

1. **MCP (no adapter).** Every one of these frameworks has an MCP client, so it can use Leeway's MCP server as it is: the agent gets Leeway's tools, and every spend goes through Leeway's policy, simulation, approvals and ledger. Runnable examples: [`integrations/`](../integrations/).
2. **The adapters** (`leeway-mcp/adapters/*`, shipped inside the `leeway-mcp` package). They add two things MCP alone does not give:
   - **Leeway's "parked for the owner" becomes the framework's own approval flow** (an AI SDK tool approval request, an Agents SDK interruption, a LangChain human-in-the-loop interrupt, a Mastra tool suspension, an ADK tool confirmation, an ElizaOS confirmation), so your app's approval UI shows it, and the run resumes when the owner has decided.
   - **A wallet you already have sends through Leeway.** `firewallSend()` and `firewallTransport()` route an agent's own wallet (a viem account, a node or wallet backend that holds the key, AgentKit's `ViemWalletProvider`) through the [Leeway Firewall](FIREWALL.md).

Runnable examples, with no keys and nothing that can sign: [`examples/adapters/`](../examples/adapters/).

## What the adapters never do

- **They only route.** Every decision (policy, simulation, approval, the ledger) is made by the Leeway server or the Leeway Firewall. An adapter sends the call there and reads the answer.
- **A framework's approval never approves a spend.** When the app approves an interruption (or a framework approves automatically, `alwaysApprove`, an AI SDK `'approved'` status), the adapter asks Leeway again. It sends the same call with its approval id only when Leeway says the **owner** approved it (`approval_status`, read-only). Otherwise the model is told the spend is still waiting. Approvals stay bound to the exact parameters and single use, in Leeway. Rejecting in the app drops the call, but the parked request stays open in Leeway until its TTL (`LEEWAY_APPROVAL_TTL_MIN`, 15 minutes): the owner can still approve it there, and an identical call within that time picks the approval up. Nothing on the framework side can use it.
- **Fail closed.** If Leeway or the firewall cannot be reached, or answers something the adapter cannot read, the outcome is `refused` and nothing was sent. If a signing call was sent and then timed out (or the connection broke), the outcome is `failed` with "outcome unknown": Leeway may have run it. Two things make a retry safe:
  - **Leeway's idempotency key.** Every signing call the adapter sends carries `idempotency_key` (MCP) or `X-Leeway-Idempotency-Key` (firewall), derived from the tool, its canonical arguments and the framework's tool call id. Leeway records the outcome under that key (see below), so the **same tool call asked again gets the recorded outcome** (the transaction hash, the failure, or the parked call with the same approval id) and is never run twice, also after the adapter's process restarted. After an "outcome unknown", the adapter does not just repeat its own memory: the same tool call (the same call id and arguments, or an identical call within 10 minutes) is sent to Leeway again with the **same key**, and Leeway's answer replaces the unknown (done with the replayed hash, parked with its approval id, or still running: outcome unknown again). A call that never reached Leeway runs then, once. A refusal under the key (in flight, conflict, an unreadable record) and a replayed executor error come back as `failed` / outcome unknown with the check-first wording, never as "nothing was signed or sent". For `firewallSend({ account })` the adapter asks the firewall what it recorded under the key (`leeway_idempotency`) before it signs anything; the approved retry of a parked raw send needs the signed bytes, which only the guard's `store` holds: use `fileStore` to keep them across a restart. Servers before 1.0.1 have no key: the adapter sends none to them.
  - **The adapter's own memory.** An identical call within 10 minutes is never run as a new call. With a key, Leeway is asked under the original call's key (above); without one (a server or firewall before 1.0.1, which keeps no keys: a 1.0.1 firewall's `GET /health` says `idempotency_keys: true`), or while Leeway cannot be reached, it gets the remembered "outcome unknown" answer. Parked calls, this memory and the firewall transport's parked bytes live in the guard's `store` (a Map by default; pass `fileStore(path)` from `leeway-mcp/adapters` to keep them across a restart). A store write never throws: `fileStore` retries the rename with a short backoff, then keeps the change in memory, logs it and counts it (`writeFailures`, `flush()`), and the guard returns the real outcome flagged `storeWriteFailed: true` (a custom store that throws is caught the same way). `fileStore` writes mode 0600 and holds **signed transactions** (`firewallTransport`, `firewallSend({ account })`): anyone who can read it could broadcast them around the firewall (nonce-bound, once), so keep it where only the agent process reads.

  An unreadable approval status is never an approval. A new tool call (a new call id) for the same spend is a new spend, with or without the key: that is the model asking again, which Leeway decides afresh.
- **One tool call never runs twice.** The adapter remembers each call by the framework's tool call id, and Leeway remembers it by the derived idempotency key. The approval hook and the tool share the result, and a call that ran is never sent again under the same id (a Mastra workflow step has no id of its own: see the Mastra known limits). Identical calls made in parallel wait for each other, so the owner gets one request. A tool call id the guard already holds, used again with another tool or other arguments, is refused ("tool call id reused with other arguments; nothing was sent"): it never gets the earlier call's outcome. Keys are scoped where the framework gives a scope (LangChain: the LangGraph thread; Mastra: the run; ADK: the invocation the call was made in); the AI SDK and the Agents SDK have none that lasts across an approval round trip, so give their bindings a `namespace` (a conversation or tenant id) when one guard serves several conversations.
- **The model cannot attach approval ids or keys.** `approval_id`, `idempotency_key` and any `leeway` member are removed from the model's arguments, and the schemas it sees allow no extra properties. Only the adapter attaches an approval id (the one Leeway gave it for that exact call) and an idempotency key (derived from the framework's call id, never chosen by the model).
- **No framework is a dependency.** `leeway-mcp` does not depend on any framework library. You pass your framework's module in (`{ ai }`, `{ agents }`, `{ tools }`, `{ adk }`), or the adapter imports it from your app.

## The core: a guard

```js
import { connectLeeway, createLeewayGuard } from 'leeway-mcp/adapters';
import { firewallSend } from 'leeway-mcp/adapters/firewall';

const leeway = await connectLeeway();              // stdio: this package's own server; or { url, token } for `leeway-mcp http`
const guard = createLeewayGuard({
  client: leeway,
  // optional: your own wallet, through the firewall (the URL and the chain are always explicit)
  actions: { wallet_send: firewallSend({ url: process.env.LEEWAY_FIREWALL_URL, account, chainId: 84532 }) },
});
```

`connectLeeway()` passes only `LEEWAY_*` variables to the server it starts (never an LLM key).

**The URLs are a trust decision.** Whatever answers at the Leeway or firewall URL receives the agent's spends and its token, so the adapters never guess one and check what answers before sending anything:

- `connectLeeway({ url })` (or `LEEWAY_MCP_URL`) refuses plain `http://` unless the host is loopback (127.0.0.0/8, `::1`, `localhost`): the token would cross the network unencrypted. It first asks `GET /health` without the token and needs `name: "leeway-mcp"`; after connecting, the server must name itself `leeway-mcp` and offer `approval_status`. Otherwise it closes and throws.
- The firewall helpers have no default URL: pass `url` or set `LEEWAY_FIREWALL_URL` (nothing is sent otherwise). Before the first request to a URL, and again after a transport error, they check `GET /health` (`name: "leeway-firewall"` and the `x-leeway-firewall` header), and they refuse every answer without that header, so a plain node on the usual port is never taken for the firewall. The token is sent only after the check.
- `firewallSend({ account })` needs the chain the key may sign for (`chainId` or `chain`); it refuses to sign when the firewall serves another chain, or gives a nonce, gas or fees out of range.
- These checks catch a wrong or forgotten URL. They do not authenticate a server that imitates Leeway on purpose: point the adapters only at a Leeway you run, over loopback or TLS.

Each call ends as one of four outcomes:

| Outcome | Meaning | What the model sees |
|---|---|---|
| `done` | Leeway ran it (a read, or a spend the policy allowed) | the tool's result |
| `parked` | parked for the owner (`approval_id`); nothing was signed | `{"status": "pending_owner_approval", "approval_id": …, "note": "only the owner can approve…"}` |
| `refused` | refused by Leeway, or Leeway unreachable (fail closed) | `{"status": "refused_by_leeway", "reason": …}` |
| `failed` | let through, then failed (the node refused it, a payment failed), or sent and then no answer (`unknown: true`, "outcome unknown"), or a partial batch (`partial: true`, from 1.1.0: earlier steps of a sequential batch were sent and a later one was refused; Leeway's `status: "partial"` with the sent hashes in `steps` and `refused_step`; the reason starts with `partial:`. Never `done`, never "nothing was sent": the same tool call is answered from Leeway's record, so the sent steps are not sent again; Python: `Outcome.partial` and `Outcome.sent_hashes`) | `{"status": "failed", "reason": "partial: …", "details": …}` |

`guard.run(name, args, { key })` routes one call; `guard.status(id)` and `guard.waitForApproval(id)` read the owner's decision; `waitForOwnerMs` makes a resumed call wait for the owner before it reports "still waiting". A new call identical to a parked one waits on that same approval instead of asking the owner again. With a `key`, the call carries Leeway's idempotency key (`idempotencyKeyFor(tool, canonicalArgs, key)`; `idempotency: false` turns it off); `store` keeps parked calls and the "outcome unknown" memory (`fileStore('/path/leeway-guard.json')` makes them survive a restart).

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
- **Keys:** the AI SDK's tool call id. One guard for several conversations: `leewayAiTools(guard, { ai, namespace: conversationId })` (the same `namespace` for `leewayToolApproval`).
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
- **Keys:** the SDK's call id. One guard for several conversations: `leewayAgentTools(guard, { agents, namespace })` and `leewayInterruption(guard, item, { namespace })`.
- **Known limits:** the Agents SDK's local MCP servers (`MCPServerStdio`, `MCPServerStreamableHttp`) have no approval hook, so path 1 cannot map approvals; use these function tools for that. Parked calls are remembered in the guard's `store` (memory by default): a run restored in another process without that store asks Leeway again, and Leeway's idempotency key answers it with the same parked call (the same approval id, no second request and never a second spend). Pass `fileStore(path)` as `store` to keep the adapter's own memory too. Tested with `@openai/agents` 0.23.1.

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
- **Keys:** the LangGraph thread (`configurable.thread_id`, seen by the tool and by `when`) with the tool call id. Pass `namespace` to both `leewayLangChainTools(guard, { tools, namespace })` and `leewayInterruptOn(guard, { namespace })` to key by something else.
- **Known limits:** interrupts need a checkpointer. Same in-memory note as above. Tested with `langchain` 1.6.10, `@langchain/core` 1.5.2, `@langchain/langgraph` 1.7.7.

## Mastra

```js
import * as mastraTools from '@mastra/core/tools';
import { Mastra } from '@mastra/core';
import { Agent } from '@mastra/core/agent';
import { leewayMastraTools, leewaySuspension } from 'leeway-mcp/adapters/mastra';

const tools = await leewayMastraTools(guard, { tools: mastraTools });
const mastra = new Mastra({ agents: { payer: new Agent({ id: 'payer', name, instructions, model, tools }) }, storage });
const agent = mastra.getAgent('payer');
let out = await agent.generate(prompt);
if (out.finishReason === 'suspended') {
  console.log(leewaySuspension(guard, out));      // { approvalId, reason, prompt, stillPending }
  out = await agent.resumeGenerate({ approved: true }, { runId: out.runId, toolCallId: out.suspendPayload.toolCallId });
}
```

- **Guarded:** every Leeway tool and guard action, as Mastra tools keyed by name (Leeway's JSON schemas without `approval_id`; Mastra accepts plain JSON Schema). The key of an agent's call (and of its idempotency key) is Mastra's run id with the tool call id (`context.runId`, `context.agent.toolCallId`; the run id stays the same across suspend and resume).
- **Approval mapping:** Mastra's runtime suspension. Leeway decides inside `execute`; a parked spend calls `suspend()` with `{ leeway: 'pending_owner_approval', approval_id, reason, prompt, still_pending }` (the tool's `suspendSchema`): a `tool-call-suspended` chunk with `stream()`, `finishReason: 'suspended'` with `generate()`. Resume with `resumeStream` / `resumeGenerate({ approved: true })` (the tool's `resumeSchema`): Mastra runs the tool again under the same run and tool call id, and the guard sends the same call with the approval id only once the owner approved it in Leeway; until then the tool suspends again with `still_pending: true`. `{ approved: false }` drops the call (the model gets a refusal; the request stays open in Leeway until it expires). As a workflow step (`createStep(tool)`) the tool suspends the run the same way and `run.resume({ step, resumeData: { approved: true } })` looks again. Mastra passes no step id or iteration to a tool, so every workflow execution gets a key of its own (two steps or iterations with the same arguments are two calls); the suspend payload carries it (`call_key`) and the resumed step continues that call. `leewaySuspension(guard, x)` takes generate()'s result, a `tool-call-suspended` chunk or `{ runId, toolCallId }`.
- **Known limits:** suspension needs storage on the Mastra instance (snapshots; "snapshot not found" otherwise). Mastra's pre-execution approval (`requireApproval`) is not used: its predicate gets no tool call id, and Leeway, not the tool definition, decides which calls need the owner; a `requireToolApproval` your app sets still applies first. With `autoResumeSuspendedTools`, the model turns a user message into `{ approved: true }`: that only lets the tool look again. Mastra re-runs a recovered resume (`recoverResume`): for an agent's tool call, and for a workflow step resumed with its resume data, the guard's memory or Leeway's idempotency record answers it, never a second spend. A workflow step (a Leeway tool used as a step) gets no step id, attempt or iteration from Mastra (1.87.0 passes the tool only the run id and the workflow id), so its key is minted per execution: a step Mastra executes again without resume data (a run restarted or recovered after the process stopped before the step's result was saved) is a new call under a new key and can pay again, within Leeway's limits like any call. Use an agent tool call, or keep paying steps behind a check of your own, when that matters. `@mastra/mcp`'s `MCPClient` (path 1) loads Leeway's tools with no mapping of a parked answer. Same in-memory note as the Agents SDK. Tested with `@mastra/core` 1.87.0.

## Google ADK (TypeScript)

```js
import * as adk from '@google/adk';
import { leewayAdkTools, leewayConfirmations, confirmationMessage } from 'leeway-mcp/adapters/adk';

const agent = new adk.LlmAgent({ name: 'payer', model, instruction, tools: await leewayAdkTools(guard, { adk }) });
const runner = new adk.InMemoryRunner({ agent, appName });
for await (const event of runner.runAsync({ userId, sessionId, newMessage })) {
  for (const c of leewayConfirmations(guard, event)) console.log(c.prompt);   // { approvalId, reason, prompt, requestId }
}
// the app answers: runner.runAsync({ userId, sessionId, newMessage: confirmationMessage(c, true) })
```

- **Guarded:** every Leeway tool and guard action, as `FunctionTool`s with a genai `Schema` (converted from Leeway's JSON schema, without `approval_id`). The key of a call (and of its idempotency key) is the invocation the model made it in with its function call id (a model may supply its own ids, which repeat); the call ADK re-invokes after the confirmation, in a new invocation, keeps its key (read from the session event that holds the original call), and the confirmation payload carries it (`call_key`).
- **Approval mapping:** ADK's tool confirmation, as its TypeScript docs describe it: a parked spend calls `toolContext.requestConfirmation({ hint, payload })` (hint: Leeway's reason and approval id; payload: `{ leeway, tool, approval_id, reason }`), and ADK emits an `adk_request_confirmation` function call. The app answers with a FunctionResponse of that name (`confirmationMessage(c, true)`): ADK runs the original call again with `toolContext.toolConfirmation`, and the guard sends it with the approval id only once the owner approved it in Leeway (otherwise the model is told it is still waiting; asking again picks up the same approval). `confirmed: false` drops the call.
- **Known limits:** ADK's `requireConfirmation` flag is not used (Leeway decides which calls need the owner, and the flag's own hint would replace Leeway's). Tool confirmation is marked experimental in ADK TypeScript (since 0.2.0). ADK does not validate a genai `Schema`: the arguments reach Leeway as the model wrote them, and Leeway checks them. ADK refuses confirmations delivered over A2A unless `allowRemoteToolConfirmation` is set. `MCPToolset` (path 1) loads Leeway's tools with no mapping of a parked answer. Same in-memory note as the Agents SDK. Tested with `@google/adk` 2.5.0.

## ElizaOS (preview)

_Preview, new in 1.3.0. Tutorial: [ElizaOS in 5 minutes](tutorials/elizaos.md); example: [`examples/adapters/eliza/`](../examples/adapters/eliza/)._

```js
import * as core from '@elizaos/core';
import { leewayElizaPlugin } from 'leeway-mcp/adapters/eliza';

const guard = createLeewayGuard({ client: await connectLeeway(), store: fileStore('leeway-guard.json') });
const runtime = new core.AgentRuntime({ character, plugins: [sqlPlugin, await leewayElizaPlugin(guard, { core })] });
await runtime.initialize();   // the plugin's init refuses a runtime that holds a wallet key setting
// a parked spend: the agent replies with Leeway's approval id and asks the user to reply "yes" once the owner approved
```

- **What it replaces:** the signing actions of `@elizaos/plugin-evm` (`EVM_TRANSFER_TOKENS`, `EVM_SWAP_TOKENS` in 1.0.13; `TRANSFER`, `SWAP` in its 2.0 alphas) and the on-chain writes of `@elizaos/plugin-wallet` 2.0.5 (its `WALLET` action: transfer, swap, bridge, …). Those sign inside the agent process with a key from the settings: `EVM_PRIVATE_KEY` (plugin-evm 2.0.0-alpha.8 generates and stores one when it is missing), or plugin-wallet's local backend (`EVM_PRIVATE_KEY`, `SOLANA_PRIVATE_KEY`; its other backend, Steward, signs in the cloud). The plugin offers `LEEWAY_SEND_TRANSACTION`, `LEEWAY_EXECUTE_SWAP`, `LEEWAY_X402_PAY` and `LEEWAY_POLICY_CHECK` instead (those the Leeway server offers; `tools` picks others, including guard actions such as `wallet_send`), with those plugins' intents as similes (`TRANSFER`, `SEND_TOKENS`, `EVM_TRANSFER_TOKENS`, `SWAP`, …). Each action is a call to the Leeway MCP server. The key stays in the Leeway server: the character, its settings, the actions, the provider and the action results hold none. The plugin's `init` refuses to start when the runtime can read a wallet key setting (`EVM_PRIVATE_KEY`, `SOLANA_PRIVATE_KEY`, `WALLET_PRIVATE_KEY`, `PRIVATE_KEY`, `LEEWAY_AGENT_KEY`, the mnemonic settings), naming the setting and never its value; `allowAgentKeys: true` starts anyway. A plugin-evm left in the same agent can still sign around Leeway: remove it, or its signing.
- **Guarded:** every listed tool, as an ElizaOS `Action` with `parameters` converted from Leeway's JSON schema (without `approval_id` and `idempotency_key`; ElizaOS validates the planner's arguments against them and rejects unknown ones), the contexts `wallet`, `crypto`, `payments`, and `capability:send` on the spend actions. `roleGate` (for example `{ minRole: 'OWNER' }`) restricts who may ask for a spend; ElizaOS gives every action `{ minRole: 'USER' }` by default.
- **Keys:** ElizaOS passes an action handler no tool call id, so a call is keyed by the message the planner acted on: the agent, the room, `message.id` and the action (`elizaCallKey`; `namespace` adds a tenant). The same action asked again for the same message (the planner retrying in one turn, a re-delivered message, a restarted agent re-processing it) is the same call: the guard's memory or Leeway's record answers it under the same idempotency key, never a second spend. The same action for the same message with other arguments is refused ("tool call id reused with other arguments; nothing was sent"). A host with its own tool call ids passes `callId: ({ runtime, message, state, options, actionName }) => id`.
- **Approval mapping:** ElizaOS's own confirmation for financial writes: core's `requireConfirmation`, the helper `@elizaos/plugin-wallet` gates its transfers with. A parked spend replies with Leeway's approval id and reason (`data.awaitingUserInput`, `requiresConfirmation`, a `preview` effect receipt) and stashes a confirmation bound to the room, the user, the tool, the exact arguments and the approval id, plus a record the `LEEWAY_PARKED_SPENDS` provider shows the planner (the action and its exact parameters). The user's own reply on a later turn decides, never a model parameter. When the planner calls the same action with the same parameters again: "yes" makes the guard ask Leeway (`approval_status`) and send the same call with the approval id and the first call's idempotency key **only** when the owner approved it in Leeway; otherwise the reply says Leeway still holds it and the confirmation is asked again. "no" drops the call (the request stays open in Leeway until it expires). Anything else asks again. A "yes" with other parameters confirms nothing: it is a new spend, which Leeway decides afresh. The owner denying or the approval expiring comes back as a refusal. With a core that has no `requireConfirmation`, the reply says the spend awaits the owner and a later call with the same parameters looks again.
- **Results:** `success` is true for a send and for a parked spend awaiting the user (as plugin-wallet does), false otherwise. `text` is what the other adapters give the model (`outcomeForModel`); `userFacingText` is the reply, bound to effect receipts, so ElizaOS delivers it and grounds a payment claim only on an `applied` receipt: `applied` with the transaction hash for a send, `preview` for a parked spend, `failed` (acceptance `rejected`) for a refusal, `failed` (acceptance `unknown`) for an outcome unknown, and for a partial batch an `applied` receipt per sent step plus a `failed` one.
- **Known limits:** preview. Tested with `@elizaos/core` 2.0.5: its `AgentRuntime` and lifecycle, `executePlannedToolCall` (the executor the planner hands each tool call to) and `requireConfirmation`, with the planner's tool calls scripted. The planner loop itself ships in `@elizaos/agent`, which these tests do not run, so whether a live model routes a user's "yes" back to the same action with the same parameters is up to the model; the provider tells it which. One spend per action per message (above). ElizaOS 1.x (no action parameters, no `requireConfirmation`) is not supported. Same in-memory note as the Agents SDK: pass `fileStore(path)` so the guard remembers parked calls across a restart (without it, the first "yes" after a restart gets Leeway's replayed record, and the plugin asks once more in the same turn).

## Coinbase AgentKit

```js
import { AgentKit, ViemWalletProvider } from '@coinbase/agentkit';
import { createWalletClient } from 'viem';
import { firewallTransport } from 'leeway-mcp/adapters/firewall';
import { guardWalletProvider, leewayAgentKitActions } from 'leeway-mcp/adapters/agentkit';

const walletClient = createWalletClient({ account, chain: baseSepolia, transport: firewallTransport({ url: process.env.LEEWAY_FIREWALL_URL }) });
const walletProvider = guardWalletProvider(new ViemWalletProvider(walletClient));
const agentKit = await AgentKit.from({ walletProvider, actionProviders });
const actions = leewayAgentKitActions(agentKit.getActions());
```

- **Guarded:** every transaction AgentKit's actions send through this wallet goes through the firewall (simulation, policy, approval, ledger). `firewallTransport` keeps the signed bytes of a parked raw transaction: AgentKit re-signs a retried send (new fees), so after the owner approves, the retry sends exactly the approved bytes.
- **Approval mapping:** AgentKit has no approval flow. `leewayAgentKitActions` turns a firewall answer in an action's result into the outcomes above, so the model sees `pending_owner_approval` with the approval id; use the adapter of your agent framework for the human side.
- **Known limits:** `guardWalletProvider` refuses `signMessage`, `signTypedData`, `sign` and `signTransaction`: a viem local account signs them without any RPC call, so the firewall never sees them (an x402 or Permit signature is a spend). Allow one only after review (`{ allow: ['signMessage'] }`). `getPublicClient()` returns a client whose send and sign methods (`sendRawTransaction`, `request` with `eth_send*`, `eth_sign*`, `wallet_*`) are refused. AgentKit reads (balances, receipts, gas estimates) go to `RPC_URL` or the chain's public RPC, not the firewall. `leewayAgentKitActions` only reads the results of actions that send or sign, and only AgentKit's error texts (`Error …`). Wallet providers that sign and send through a hosted API (CDP server wallets) never go through an RPC URL, so the firewall cannot guard them. Same boundary as [FIREWALL.md](FIREWALL.md): an agent that holds its own key can always send somewhere else; isolate it or keep the key behind the firewall. Tested with `@coinbase/agentkit` 0.10.4.

## The Firewall helpers (any wallet)

| Helper | What it does |
|---|---|
| `firewallSend({ url, account, chainId \| from, token })` | A guard action `{ to, value, data }`. With a viem local `account` (and the chain it may sign for) it prepares the transaction through the firewall, checks the chain and the values, signs locally and sends the raw bytes (kept for the approved retry); with `from` it sends `eth_sendTransaction` for an upstream that holds the key |
| `firewallTransport({ url, token, store })` | A viem transport: identity check, bearer token, no automatic retries, parked raw bytes kept for the approved retry (in `store`, a Map or `fileStore(path)`) |
| `firewallOutcome(error)` | Reads a firewall answer out of a viem, ethers or AgentKit error (`parked`, `refused`, `failed`, or null) |
| `firewallHealth(url)` | `GET /health`: throws when no Leeway Firewall answers, so an agent can refuse to start |
| `startFirewall({ upstream })` | Runs this package's `leeway-mcp proxy` as a child process (examples, tests) |

The firewall URL is `url` or `LEEWAY_FIREWALL_URL` (no default); the token defaults to `LEEWAY_PROXY_TOKEN`. In multi-agent mode ([MULTI_AGENT.md](MULTI_AGENT.md)) every firewall client is one registered agent: give each agent's adapters its own agent token (`token`), never a shared one, so its requests, approvals and ledger entries are its own.

## Idempotency keys (Leeway side)

Since 1.0.1 the signing tools (`send_transaction`, `execute_swap`, `x402_pay`, `revoke_allowance`) take an optional `idempotency_key`, and the firewall's sends (`eth_sendTransaction`, `eth_signTransaction`, `eth_sendRawTransaction`, `wallet_sendCalls`) take the header `X-Leeway-Idempotency-Key` or `"leeway": {"idempotency_key": "…"}`. The adapters use it for every signing call; any MCP client can:

- **One key, one call.** 1 to 128 characters (letters, digits, `_ . : -`), chosen by the client, one per intended action. Leeway records the outcome under the key, bound to the exact arguments, as one small file per (scope, key) in the `idempotency/` folder next to `approvals.json` (`LEEWAY_IDEMPOTENCY`), written atomically (mode 0600; the live version is copied to `.bak` and replaced in one rename, never moved away), shared by the stdio server, the HTTP server and the firewall, so it survives restarts. In multi-agent mode keys are scoped to the agent (at the firewall also to the client name); in single-agent mode every client of one server shares one scope.
- **The same key again** returns the recorded outcome with `idempotency: {state: "replayed"}` and the note "Replayed: the recorded outcome of an earlier call with this key; nothing was signed again." The record is compact: status, transaction hash, approval id, a short reason, the receipt's transaction and a SHA-256 of the full first answer (`result_sha256`); never paid content or simulation details. Its text (reasons, notes, errors) is scrubbed before it is stored: URLs keep only scheme and host, and RPC overrides and key-like subdomains are masked. A parked call is replayed with the **same approval id** (no second request to the owner). Presenting that approval id with the same key runs the approved retry once; asked again, it is replayed, and the approval is never used twice. A retry that was blocked (the owner undecided, other bytes than approved) leaves the key parked.
- **Refused, fail closed, never "nothing was sent":** the same key with other arguments (`state: "conflict"`); a key whose call is still running (`"in_flight"`) or was left running by a process that is gone or for over 15 minutes (`"unknown"`); a record that cannot be read, or a missing record with a `.tmp` / `.bak` left by an interrupted write (`"store_unreadable"`: the owner restores it from its `.bak` or moves the leftovers away, `doctor` names the file); a scope at its quota (`"store_full"`: nothing un-expired is evicted for room, the scope's own records expire). A call that ran but whose record could not be completed (the store locked, a full disk) answers with its **real outcome** flagged `commit_failed: true` and `idempotency: {state: "commit_failed"}` (an executor error in that case says "the outcome could not be recorded; outcome unknown"), writes `idempotency_commit_failed` to the ledger and keeps the key refused: the adapters report a send as done with its hash and anything else as outcome unknown. All are written to the ledger as `idempotency_refused`. An error the executor threw is recorded and replayed too (an executor can throw after it sent). The adapters report every one of these as `failed` with "outcome unknown, check `spending_report`, `list_approvals` or the explorer first".
- **Lifetime.** A running record is never removed by time. A finished one goes 24 hours after it finished, 7 days when it names a transaction hash, keeps a firewall answer or recorded an error (outcome unknown), and a parked one only once its approval is settled; the store keeps its own monotonic operation clock, so a clock that jumps forwards or steps back purges nothing. Only expired records are removed: a scope holding 1 000 records gets `store_full` for new keys until its own records expire, and nothing un-expired is evicted for room. With 5 000 records in the store, a scope holding its share (5 000 / scopes present) is refused even below its quota, but every scope keeps 50 keys, so a new or quiet agent is never locked out by others. A transaction pending longer than 7 days is outside the window. A new attempt (after fixing a cause) is a new key.
- **What it is not.** The key never widens anything: the approval, the reservation and single use work exactly as without it, and the key is not part of the approved parameters or the ledger entry.

## Python: `leeway-guard` (preview)

[`python/leeway-guard/`](../python/leeway-guard/README.md) is the guard for Python agents, over Leeway's MCP server. It is not on PyPI yet: `pip install ./python/leeway-guard[openai-agents]`, `[langchain]`, `[pydantic-ai]` or `[crewai]` from a checkout (`crewai` in its own environment: it needs `openai<3`, the Agents SDK `openai>=3`). Its only runtime dependency is the official `mcp` SDK (1.30+ or 2.x). The frameworks are optional extras.

```python
from leeway_guard import LeewayGuard, FileStore
from leeway_guard.openai_agents import leeway_function_tools, leeway_interruption   # [openai-agents]
from leeway_guard.langchain import leeway_langchain_tools                            # [langchain]
from leeway_guard.pydantic_ai import leeway_pydantic_ai_tools, leeway_approvals      # [pydantic-ai]
from leeway_guard.crewai import leeway_crewai_tools, leeway_crewai_parked            # [crewai]

async with LeewayGuard.connect(store=FileStore("leeway-guard.json")) as guard:      # npx -y leeway-mcp@1.1.0, or url= / command=
    o = await guard.run("x402_pay", {"url": url}, key=tool_call_id)                  # done (tx_hash) | parked (approval_id) | refused | failed (unknown)
```

- **The same rules as the JS adapters.** It only routes. A framework's approval never approves a spend: the guard asks `approval_status` and sends the same call with the approval id only once the owner approved. It fails closed. The model cannot attach approval ids or keys. A new tool call identical to a parked one waits on the same approval.
- **The same idempotency keys.** `idempotency_key_for(tool, canonical_json(model_args(args)), call_id)` gives the JS `idempotencyKeyFor` key byte for byte. That covers JS number spellings, UTF-16 key order and `JSON.stringify` escapes. Shared vectors: `python/leeway-guard/tests/vectors/idempotency-keys.json`, written by `server/scripts/python-guard-vectors.mjs` and checked in both languages. After an "outcome unknown" (`signing_timeout`, a broken connection), the same tool call, or an identical one within 10 minutes, is sent to Leeway again under the same key. Leeway's recorded outcome replaces the unknown. `FileStore(path)` keeps parked calls and that memory across a restart.
- **OpenAI Agents SDK (Python)**: `leeway_function_tools(guard)` gives `FunctionTool`s. A signing tool's `needs_approval(run_context, params, call_id)` is True only when Leeway parked the call → `result.interruptions` → `state.approve(item)` looks again; `leeway_interruption(guard, item)` gives the approval id and prompt. Tested with `openai-agents` 0.26.2.
- **LangChain / LangGraph (Python)**: `leeway_langchain_tools(guard)` gives `StructuredTool`s with Leeway's JSON schemas. The call id comes from `ToolRuntime`. A parked call raises `interrupt()` inside the tool → `__interrupt__` → `Command(resume={"type": "approve"})` looks again. This needs a checkpointer. The middleware's `when` predicate is synchronous and cannot ask Leeway, so the interrupt is raised in the tool. Tested with `langchain` 1.5.2, `langgraph` 1.2.25.
- **Pydantic AI**: `leeway_pydantic_ai_tools(guard)` gives `Tool`s keyed by `ctx.tool_call_id`. A parked call raises `ApprovalRequired` with the approval id in its metadata → the run ends with `DeferredToolRequests` (`output_type` must include it) → `DeferredToolResults` with the call approved runs the tool again (`ctx.tool_call_approved`), which looks again; `leeway_approvals(requests)` gives the approval id and prompt; approve only those ids (`DeferredToolResults(approvals={a.tool_call_id: True for a in leeway_approvals(out)})`), never `approve_all=True`, which would also approve the app's own gated tools. Resuming in another process needs `FileStore` (with the in-memory store the approved call stays waiting). A refusal, a failed payment or a partial batch raises `ToolFailed` (a tool error the model sees); `ToolApproved(override_args=...)` is refused as a reused tool call id. Tested with `pydantic-ai-slim` 2.79.0 (Python 3.11+).
- **CrewAI**: `leeway_crewai_tools(guard)` gives `BaseTool`s with CrewAI's tool cache off. CrewAI has no interrupt for a tool call (its human input is a terminal prompt or a pause after a task or flow method), so none is faked: a parked call returns a structured `pending_owner_approval` result (or polls for the owner for `wait_for_owner` seconds inside the call), `leeway_crewai_parked(guard)` lists it after the run, and the app kicks the crew off again once `approval_status` says approved; the same call is then sent once with the approval id. A refusal is a `ToolFailure`. CrewAI does not give a tool its call id, so the key is derived from the kickoff's execution id, the current task id, the calling agent, the tool and its arguments (crews inside one Flow share the execution id; their tasks keep them apart). An identical call answered from the guard's record is marked `replayed: true` (nothing new was sent). A crashed kickoff run again is a new call: `call_id=` from a durable job id makes a re-run reuse the key. The worker thread's wait for the guard is bounded (`bridge_timeout`; "outcome unknown" if it expires after the call was sent). Tested with `crewai` 1.15.50.
- **Hardened after an internal red-team review:** a tool call id reused with another tool or other arguments is refused, and a parked record is never replaced. A store write that fails after Leeway answered returns the real outcome flagged `store_write_failed`, never an exception, and the rename is retried with a backoff. A corrupt store file is moved aside. Plain `http://` goes to loopback only. Windows command lines keep quoted paths with spaces, and executables are never taken from the current folder.
- **Not in Python (yet):** the Firewall helpers (`firewallSend`, `firewallTransport`) and the Vercel AI SDK / AgentKit bindings.

Runnable examples: [`examples/adapters/python/`](../examples/adapters/python/) (OpenAI Agents SDK, LangChain, Pydantic AI, CrewAI; read-only by default; `--spend` shows a refused and a parked x402 payment with a throwaway key and a local merchant). Tutorials: [Pydantic AI](tutorials/pydantic-ai.md), [CrewAI](tutorials/crewai.md). Sources and dates for the framework APIs: the package README, "Documentation used".

## Tests

- `npm test` runs `test/adapters.js` offline: the outcomes, the guard, every binding against fakes of the framework interfaces, and a real Leeway MCP server plus a real firewall (chain stub, fake upstream) end to end, including the idempotency key through the firewall from a "restarted" guard and a persistent store; `test/idempotency.js` covers the key on the server (replay, conflict, parked, the approved retry once, a crash between send and record, expiry, scopes).
- `npm test` also runs `test/adapters-mastra-adk.js` offline: the Mastra and ADK bindings against fakes of their documented tool-call shapes and a fake Leeway that keeps outcomes by idempotency key (allowed, refused, parked → the app's approval → the owner's approval → sent once, decline, a timeout then the same tool call asking again under the same key, a new tool call with a new key, a Mastra workflow step).
- `npm test` also runs `test/adapters-eliza.js` offline: the ElizaOS plugin against a fake of the `@elizaos/core` 2.0.5 interfaces it uses (handlers, the runtime cache, `requireConfirmation`) and a fake Leeway that keeps outcomes by idempotency key (allowed, refused, parked → "yes" too early → the owner approves → "yes" → sent once, denied, "no", an unclear reply, a timeout then the same idempotency key, the same message with other arguments refused, a host `callId` reused, a partial batch, no `requireConfirmation`, the key-setting check), then the real Leeway MCP server with the chain stub and a key Leeway made for itself, checking that the key appears nowhere on the agent's side.
- `npm run test:adapters-frameworks` runs the bindings inside the real frameworks with scripted models (no API key, no network); for ElizaOS, a real `@elizaos/core` 2.0.5 runtime with the planner's tool calls scripted, once against a fake Leeway and once against the real Leeway server (the key checked against the character, settings, tools, providers, the composed state, callbacks, results, cache, guard store and environment). It needs the libraries installed in a separate folder, see the header of `test/adapters-frameworks.js`; it skips when `LEEWAY_ADAPTER_FRAMEWORKS` is not set, and skips each framework that is not installed there.
- `test/python-examples.js` (in `npm test`) checks offline that the Python examples name only real tools and parameters and use the package; with `LEEWAY_PYTHON_EXAMPLES=<python of a venv with the pinned requirements>` (and `LEEWAY_PYTHON_EXAMPLES_CREWAI=<python of the CrewAI venv>`) it also runs them (read-only offline, `--spend` with network).
- `test/python-guard.js` (in `npm test`) checks the cross-language key vectors against the JS adapters, then runs `python/leeway-guard`'s pytest suite (offline: a fake Leeway MCP server process, the bindings inside the real frameworks with scripted models, this repository's server with the chain stub) when a Python 3.10+ with `mcp` and `pytest` is available (`LEEWAY_PYTHON_GUARD=<python>`); otherwise that part is skipped with a message. CI's `python-guard` job runs it on Python 3.10 and 3.13 (Pydantic AI on 3.13 only: it needs 3.11+), the core tests again on mcp 1.30, and the CrewAI tests in an environment of their own on 3.13.
