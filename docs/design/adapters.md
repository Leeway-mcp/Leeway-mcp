# Leeway 1.0 · Framework adapters (design)

Status: shipped in 1.0.0; the idempotency key, the persistent store and the Python examples (§8) shipped in 1.0.1. User guide: [../ADAPTERS.md](../ADAPTERS.md).
Date: 2026-12-05; §8 2026-12-06.

## 1. Goal

Roadmap item "1.0 · Adapters": Leeway's checks inside the frameworks agents are built with (Vercel AI SDK, OpenAI Agents SDK, LangChain, Coinbase AgentKit), without weakening Leeway: all policy, simulation, approval and ledger stay in Leeway, a framework's auto-approve never bypasses Leeway's approval, and with no Leeway reachable the adapter fails closed.

## 2. What each framework already offers (research, 2026-12-05)

| Framework (version read) | Tools | MCP client | Human approval |
|---|---|---|---|
| Vercel AI SDK, `ai` 7.1.1 (npm 2026-12-04), `@ai-sdk/mcp` 2.0.110 (2026-12-03) | `tool({ description, inputSchema, execute })`, `jsonSchema()`, `dynamicTool()`; `execute(input, { toolCallId, messages, abortSignal })` | `createMCPClient` with `http`, `sse` or stdio transports; `client.tools()`; MCP annotations are exposed as untrusted hints | `toolApproval` on `generateText` / `streamText` / `ToolLoopAgent`: a generic function or a per-tool map returning `'not-applicable' \| 'approved' \| 'denied' \| 'user-approval'` (or `{ type, reason }`). The call returns `tool-approval-request` parts; the app sends `tool-approval-response` messages and calls again. `needsApproval` on `tool()` is deprecated. Tools run after an approval response are reported in `initialResponseMessages` |
| OpenAI Agents SDK for JS, `@openai/agents` 0.23.1 (2026-12-01) | `tool({ name, description, parameters, strict, execute, needsApproval, errorFunction })`; `execute(input, runContext, details)` with `details.toolCall.callId` | `MCPServerStdio`, `MCPServerStreamableHttp`, `MCPServerSSE` (with `toolFilter`), `hostedMCPTool` | `needsApproval: boolean \| (runContext, input, callId) => Promise<boolean>`; the run ends with `result.interruptions` (`RunToolApprovalItem`), the app calls `state.approve(item)` / `state.reject(item)` and runs again. The policy is evaluated again after state restoration. Local MCP servers have no approval option (only hosted MCP tools do) |
| LangChain.js, `langchain` 1.6.10, `@langchain/core` 1.5.2 (2026-12-03), `@langchain/langgraph` 1.7.7, `@langchain/mcp-adapters` 2.0.3 (2026-11-11) | `tool(fn, { name, description, schema })` (zod or JSON Schema); the tool call reaches `fn` as `config.toolCall` | `MCPAdapter` / `MultiServerMCPClient` (`@langchain/mcp-adapters`) | `humanInTheLoopMiddleware({ interruptOn: { tool: { allowedDecisions, description, when } } })`: a LangGraph interrupt with `actionRequests`; resumed with `Command({ resume: { decisions } })`. `when` runs again on resume and must give the same answer ("if it returns false on resume, the reviewer's answer is skipped and the tool runs") |
| Coinbase AgentKit, `@coinbase/agentkit` 0.10.4 (2026-02-01) | Action providers (`customActionProvider`, zod 3 schemas); `@coinbase/agentkit-langchain` 0.3.0 and `@coinbase/agentkit-vercel-ai-sdk` 0.1.0 (2025-03-27) lag behind the current frameworks | none of its own | none: actions sign with the wallet provider. `ViemWalletProvider` sends through its wallet client's transport; it reads through a separate public client (`RPC_URL` or the chain default); `signMessage`, `signTypedData` and `sign` run in the local account, with no RPC call |

Sources:

1. AI SDK, Tool Calling: https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling (read 2026-12-05)
2. AI SDK, MCP Tools: https://ai-sdk.dev/docs/ai-sdk-core/mcp-tools (read 2026-12-05)
3. `ai` 7.1.1 type definitions (`dist/index-*.d.ts`: `ToolApprovalStatus`, `ToolApprovalConfiguration`), `@ai-sdk/provider-utils` (`needsApproval`), read from the npm package on 2026-12-05
4. OpenAI Agents SDK for JS, guides (https://openai.github.io/openai-agents-js/guides/human-in-the-loop/, /guides/tools/): the pages fetched as navigation only on 2026-12-05, so the API was read from `@openai/agents-core` 0.23.1 `dist/tool.d.ts` (`ToolApprovalFunction`, `needsApproval`), `dist/mcp.d.ts`, `dist/items.d.ts` (`RunToolApprovalItem`) and `RunState.approve` / `reject`
5. LangChain.js 1.6.10 `dist/agents/middleware/hitl.d.ts` (`InterruptOnConfig`, `when`, `HITLRequest`, decisions), `@langchain/core` 1.5.2 `testing` (`fakeModel`), read 2026-12-05
6. Coinbase AgentKit 0.10.4 `dist/wallet-providers/viemWalletProvider.js`, `dist/action-providers/wallet/walletActionProvider.js`, read 2026-12-05
7. Versions and dates: `npm view <package> version time.modified`, 2026-12-05

Every API above was also exercised: `server/test/adapters-frameworks.js` runs the adapters inside the real libraries at these versions (11 checks, all passing on 2026-12-05).

## 3. Decision: MCP where it is enough, a thin adapter where it adds something

**Path (a), MCP, needs no adapter.** All four can reach Leeway's MCP server (AgentKit through an MCP client wrapped as actions). The runnable examples have been in `integrations/` since 0.7.5. That path already guards every spend: the agent's signing tools are Leeway's, and Leeway parks or refuses. What it cannot do:

1. **Show a parked spend in the framework's approval flow.** Over MCP a parked spend is a tool result the model reads (`pending_approval`); the app's approval UI never sees it, and nothing resumes the run when the owner decides.
2. **Guard a wallet the agent already has.** AgentKit actions, and any agent that holds a viem / ethers wallet, sign outside Leeway's MCP server.

**Path (b), thin adapters, only for those two.** Subpath exports of the existing `leeway-mcp` package (no new package name):

| Export | What |
|---|---|
| `leeway-mcp/adapters` | `connectLeeway` (MCP client, stdio or Streamable HTTP; spawns this package's own server), `createLeewayGuard` (routes calls, outcomes, parked calls, resume), outcome helpers |
| `leeway-mcp/adapters/firewall` | `firewallSend` (a guard action that spends through the Leeway Firewall), `firewallTransport` (viem transport), `firewallOutcome`, `firewallHealth`, `startFirewall` |
| `leeway-mcp/adapters/vercel-ai` | `leewayAiTools` → `{ tools, toolApproval }` |
| `leeway-mcp/adapters/openai-agents` | `leewayAgentTools`, `leewayNeedsApproval`, `leewayInterruption` |
| `leeway-mcp/adapters/langchain` | `leewayLangChainTools`, `leewayInterruptOn` |
| `leeway-mcp/adapters/agentkit` | `guardWalletProvider`, `leewayAgentKitActions` |

`exports` also keeps `"."` (the CLI entry, as `main`), `"./src/*"` (deep imports keep working) and `"./package.json"`.

**No framework dependency.** The adapters import no framework. The caller passes its own module (`{ ai }`, `{ agents }`, `{ tools }`); without it the adapter tries a dynamic `import()` from the app, and fails with a clear message. This also works with pnpm and linked installs, where a dynamic import from inside `leeway-mcp` cannot see the app's packages (seen with the examples' `file:` dependency). Declaring the frameworks as optional peer dependencies was rejected: npm checks the range of an optional peer that is installed and fails installs with another major version, for a package the server never imports. The only libraries the adapters use are the server's own dependencies (`@modelcontextprotocol/sdk`, `viem`).

## 4. How the approval mapping works

The three agent frameworks ask "does this call need approval?" **before** running the tool. Leeway only knows whether a spend parks by deciding it. So the approval hook of a signing tool sends the call to Leeway (through the guard), and the guard remembers the outcome by the framework's tool call id:

```
model asks for a spend (tool call id K)
  → approval hook: guard.run(tool, args, {key: K}) → Leeway decides
      done / refused / failed → no approval needed; the tool returns that outcome (no second call)
      parked (approval_id A)  → the framework's approval request, reason = Leeway's reason + A
  → app approves (or the framework auto-approves) → the tool runs: guard.run(tool, args, {key: K})
      → approval_status(A) (read-only) → approved: same tool, same args, approval_id A → Leeway checks and runs once
                                      → pending: "still waiting for the owner" (nothing sent, no new request)
                                      → denied / expired / used: refused
  → app rejects → the tool never runs; A expires in Leeway
```

Rules that keep this from weakening Leeway:

- **The adapter never decides.** Only `approval_status` (owner decision) unlocks a retry, and Leeway itself checks the approval (bound to the exact parameters, single use in the ledger, owner signature). The framework's decision is necessary, never sufficient: approve = look again; reject = drop.
- **Stable hooks.** Once a call was parked, its hook answers "needs approval" every time (LangChain and the Agents SDK evaluate it again on resume; a hook that flipped to "no" would skip the reviewer's reject).
- **One call, one run.** The same key and arguments return the remembered outcome. Other arguments under a key that already ran return what ran (never a second spend; frameworks may normalise the input differently between hook and tool). Concurrent runs of one key share one call.
- **No second request to the owner.** A new tool call identical to a parked one (the model asks again) waits on the same approval.
- **Fail closed.** A connection that never reached Leeway, `isError`, a non-JSON answer from a signing tool, a parked answer without a usable approval id: `refused`. A signing call that was sent and then timed out or lost its connection: `failed`, "outcome unknown" (Leeway may have run it), remembered by (tool, canonical arguments) for 10 minutes in the guard's `store` so an identical new call gets the same answer instead of running again; signing calls get a longer timeout (300 s). An unreadable approval status is not an approval. Since 1.0.1 every signing call also carries Leeway's idempotency key (§8), so the same tool call asked again gets Leeway's recorded outcome whatever the adapter's process remembers.
- **The model cannot attach approval ids or keys.** `run()` removes `approval_id`, `idempotency_key` and any `leeway` member from the model's arguments, and the schemas the model sees have neither and `additionalProperties: false`. The adapter attaches only the id Leeway gave it for that exact call, and a key derived from the framework's tool call id.
- **Parallel identical calls** wait for each other (in flight by tool and canonical arguments), so they file one owner request.
- **The URLs are checked before use** (§5): the MCP server's `/health` and `serverInfo` and `approval_status`, the firewall's `/health` and `x-leeway-firewall` header on every answer. No default firewall URL.

Side effect to know about: the spend runs in the approval hook when Leeway allows it outright. All three frameworks call the hook right before the tool, in the same step; if a framework dropped the step after the hook, an allowed spend would have run without its result reaching the model (it is in Leeway's ledger either way).

## 5. The Firewall path for existing wallets

- `firewallSend({ from })`: `eth_sendTransaction` through the firewall, for an upstream that holds the key. An approved resend with the same parameters is matched by the firewall (or carries `X-Leeway-Approval`). Presenting an id before the owner decided gets "approval … is pending" without creating a new request, which the adapter reads as still parked.
- `firewallSend({ account })`: prepares the transaction through the firewall (reads pass through), signs locally, sends the raw bytes and keeps them with the parked call: the owner's approval is bound to those bytes, so the approved retry sends exactly them.
- `firewallTransport()`: for wallets the app does not control step by step (AgentKit). No automatic retries (a retried send would park twice). When a parked raw transaction is sent again re-signed (same chain, sender, recipient, value, calldata), the transport sends the kept bytes with their approval id instead; if they are denied, expired or stale, it drops them and the new bytes go through as a new request.
- `guardWalletProvider()`: refuses AgentKit's off-RPC signatures, the one AgentKit path the firewall could never see.
- Upstream errors after Leeway let a request through (for example "unknown account") are `failed`, not Leeway refusals; the firewall's own answers (message `Leeway Firewall: …`) are refusals.

- **Firewall identity.** The proxy sets `x-leeway-firewall: <version>` on every answer and on `/health`. The helpers check `/health` once per URL (and again after a transport error) before the first request, so a token is never sent to a responder that is not the firewall, and they refuse any answer without the header. `firewallSend({ account })` signs only for the chain the caller names, when `eth_chainId` and `/health` agree with it and nonce, gas and fees are in range. A `-32040` counts as parked only with the firewall's `leeway: "needs_approval"` marker. These checks stop a wrong or forgotten URL, not a deliberate imitation (the URL is a trust decision, documented).
- **Idempotency.** Done in 1.0.1 (§8): `X-Leeway-Idempotency-Key` on sends, recorded by the firewall under the agent and client scope.

## 6. Tests

- `server/test/adapters.js` (in `npm test`, offline, about 20 s): review O regressions (wrong firewall or MCP URL, no URL, chain mismatch, timeouts, model-supplied approval ids, parallel identical calls, AgentKit public client and signTransaction, read actions not rewritten, spoofed -32040), outcomes, the guard (park, resume, owner deny / expiry, single run, concurrency, identical calls, fail closed), every binding against fakes of the framework interfaces, and end to end against a real Leeway MCP server and a real firewall (chain stub, fake upstream, CLI approval): forwarded once after approval, exact approved bytes, no new approval request on resume, firewall down = refused, the idempotency key from a fresh guard (replayed, conflict, parked kept, approved retry once), a persistent `fileStore`. Every Leeway process gets its own HOME and state paths in the temp directory.
- `server/test/idempotency.js` (in `npm test`, offline): the key module and the MCP server with the chain stub (§8).
- `server/test/adapters-frameworks.js` (optional, `LEEWAY_ADAPTER_FRAMEWORKS=<folder with the libraries>`): the real AI SDK, Agents SDK and LangChain loops with scripted models.
- `examples/adapters/*`: run by hand against Base Sepolia (network), with the refused spend, the parked spend and, with `--wait`, the owner's CLI approval.

## 7. Not done / open

- A real model (`OPENAI_API_KEY`) was not run against the adapters or the Python examples; only scripted models.
- The `integrations/` MCP examples run `leeway-mcp@latest` (they pinned 0.7.5 until 1.0.0).
- The Python examples are examples, not a package: the guard in `leeway_mcp.py` is copied per folder (as the JS examples copy `leeway-demo.mjs`).
- LangChain Python's `HumanInTheLoopMiddleware` `when` predicate is synchronous (`Callable[[ToolCallRequest], bool]`), so it cannot ask Leeway; the example uses `interrupt()` inside the tool instead (§8).

## 8. Follow-up (1.0.1): idempotency key, persistent store, Python examples

**Why.** Review O #2: a signing call whose answer is lost (timeout, broken connection, a crash of the client) is "outcome unknown", and the only memory that stopped a second spend lived in the adapter's process. The firewall and the MCP server had no way to say "that call ran, here is what happened".

**Leeway side** (`server/src/idempotency.js`). An optional `idempotency_key` on `send_transaction`, `execute_swap`, `x402_pay`, `revoke_allowance`; `X-Leeway-Idempotency-Key` / `leeway.idempotency_key` on the firewall's sends (`eth_sendTransaction`, `eth_signTransaction`, `eth_sendRawTransaction`, `wallet_sendCalls`; signatures ignore it). Rules:

- bounded (`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`), client-chosen, one per intended action; invalid keys are refused by the schema (MCP) or `-32600` (firewall) before anything runs;
- scoped: `agent:<bindId>` (MCP, multi-agent mode; `agent:` in single-agent mode), plus `|client:<name>` at the firewall;
- the record is written as `running` **before** the executor runs and completed after, one file per (scope, key) in the `idempotency/` folder next to `approvals.json` (`LEEWAY_IDEMPOTENCY`), written atomically (tmp, fsync, the live version copied to `.bak`, then one rename over the live file, 0600: the live record is never moved away), under a cross-process lock that names its holder's pid and carries a heartbeat (taken over only when the heartbeat is stale and the holder is gone or has held it over 10 s; waiters wait 30 s). A record that cannot be read, or a missing record with a `.tmp` / `.bak` left by an interrupted write, refuses its key (`store_unreadable`, a ledger event, a `doctor` error): a damaged store fails closed. Records hold a compact outcome (status, hashes, approval id, a short reason, `result_sha256`), never bodies or simulations;
- same key, same arguments (hash of `{tool, params}` without `approval_id` / `idempotency_key`): the recorded outcome, with `idempotency: {state: "replayed"}`. A parked record (`pending_approval` with an id) is replayed as is; the same key **with that approval id** runs the approved retry once (the record goes back to `running`, then final); if the retry did not run (Leeway says "approval … is pending", or `failed` with `approval_used: false`) the record stays parked, so the next retry can still run;
- same key, other arguments or another tool, or another approval id than the parked one: refused (`state: "conflict"`); a `running` record: refused (`state: "in_flight"`, or `"unknown"` when its process is gone or it is older than 15 minutes; "outcome unknown", check the ledger / approvals / explorer, then a new key). Both are `idempotency_refused` events in the ledger;
- an executor may `commit()` its outcome the moment it knows it: the firewall does right after the upstream answered, before the ledger write, so a ledger failure flags the record (`ledger_write_failed`) instead of releasing the key; a commit that cannot be written leaves the key running (refused) and records `idempotency_commit_failed`, and the firewall writes its ledger entry all the same. Errors thrown before a commit are recorded and replayed as "outcome unknown" unless the caller vouches for them (`releaseOn`): the firewall releases only on its own deliberate refusals, which forward nothing;
- lifetime: `running` never by time; finished after 24 h (7 days with a transaction hash, a kept firewall answer or a recorded error); parked while the approval is pending; a monotonic operation clock (at most an hour per step) must agree with the wall clock, so a clock jump purges nothing. Only expired records are dropped: a scope at 1 000 records, or over its share of a store at 5 000 (every scope keeps 50 keys), gets `store_full` for new keys (no eviction, so no live record can be pushed out), checked from cached per-scope counts before the lock (expiry passes at most once a minute, time-boxed); a completion write that fails after the executor ran returns its real outcome flagged `commit_failed` (or an "outcome unknown" error), records `idempotency_commit_failed` and keeps the key refused; firewall results are kept whole up to 256 Ki characters, else as a digest (replayed as `-32050`);
- a raw transaction's key binds to the canonical unsigned transaction (a deterministic re-sign is the same call); `leeway_idempotency [key]` returns a client's own record; the key header on a batch is refused; replays carry `X-Leeway-Idempotency: replayed`; the 6-character approval id form matches a parked record;
- the key is never part of the approved parameters, the ledger entry or anything the gate reads: a replay is the outcome that was recorded, nothing more.

Alternatives rejected: deriving the key server-side from the arguments (two legitimate identical spends would collide); storing the record in the ledger (the ledger is hash-chained and append-only, a `running` marker would need a second entry on every call and would widen `MARKER_ERA_KINDS` for nothing); keying by approval id (most calls never park); one JSON file for the whole store (the first version: O(n) rewrites, a single corruptible file, found by an internal review to fail open when damaged and to be released by a ledger failure after a forward; replaced by per-key files, fail-closed reads and the commit hook).

**Adapters.** `createLeewayGuard` sends `idempotencyKeyFor(tool, canonicalJson(args), toolCallId)` (`lw1-` + 40 hex of SHA-256) with every signing call that has a tool call id, to MCP tools whose schema lists `idempotency_key` (older servers get none) and to firewall actions (`firewallSend` forwards it as the header). The approved retry reuses the key of the first call. A `used` approval status on resume now asks Leeway with the key first (another process ran the approved retry: Leeway replays its outcome instead of "already used"). The "outcome unknown" memory moved from a process Map into the guard's `store` (`UNKNOWN_PREFIX` keys), `firewallTransport` keeps parked bytes in a `store` too, and `fileStore(path)` is a JSON-file Map for both. `modelSchema` / `modelArgs` strip `idempotency_key` as they strip `approval_id`.

**Python examples** (`examples/adapters/python/`, MCP only, no package). Research, 2026-12-06:

| Framework (version read) | MCP client | Human approval | Used in the example |
|---|---|---|---|
| OpenAI Agents SDK for Python, `openai-agents` 0.26.2 (PyPI, Python ≥ 3.10) | `agents.mcp.MCPServerStdio` / `MCPServerStreamableHttp` (`params: {command, args, env}` / `{url, headers}`, `tool_filter`, `cache_tools_list`, `client_session_timeout_seconds`); `server.call_tool(name, arguments)`, `server.list_tools()` | `FunctionTool.needs_approval: bool \| Callable[[RunContextWrapper, dict, str], Awaitable[bool]]` (run context, parsed params, call id); `result.interruptions` (`ToolApprovalItem`: `tool_name`, `arguments`, `call_id`); `state = result.to_state()`, `state.approve(item)` / `state.reject(item)`, `Runner.run(agent, state)`. Local MCP servers take `require_approval` (`(run_context, agent, tool) -> bool`), which sees neither the arguments nor the call id | Leeway's tools wrapped as `FunctionTool`s (`on_invoke_tool(ToolContext, json)`, `ctx.tool_call_id`); `needs_approval` asks Leeway through the guard and is `True` only when Leeway parked the call, and stays `True` for it |
| LangChain (Python), `langchain[mcp]` 1.5.2 (`fastmcp`, `mcp` 2.3; Python ≥ 3.11), `langchain-openai` 1.8.7 | `langchain.mcp.MCPAdapter` (beta; `{"mcpServers": {name: {command, args, env}}}` or a URL), `await adapter.list_tools()` → LangChain tools | `HumanInTheLoopMiddleware(interrupt_on={tool: {allowed_decisions, description, when}})`: `when: Callable[[ToolCallRequest], bool]` (synchronous, `request.tool_call["args"]`), `interrupt_mode` batched / per_call; result `__interrupt__` with `action_requests`; `Command(resume={"decisions": [{"type": "approve"}]})`; a checkpointer is required. `interrupt()` from `langgraph.types` may be called inside a tool body; on resume the node (the tool) re-executes from the start | The signing tools are wrapped as `StructuredTool`s (a pydantic model generated from Leeway's JSON schema, plus `InjectedToolCallId`); a parked call raises `interrupt({...approval_id...})` from the tool; on resume the body re-runs with the same idempotency key, so Leeway answers with the same parked call, and the guard retries only once `approval_status` says the owner approved |

Sources: https://openai.github.io/openai-agents-python/human_in_the_loop/ and /mcp/ (read 2026-12-06); `agents` 0.26.2 installed package (`FunctionTool`, `ToolContext`, `ToolApprovalItem`, `MCPServerStdio.call_tool`, `Model.get_response`, inspected 2026-12-06); https://docs.langchain.com/oss/python/langchain/mcp, /human-in-the-loop and /langgraph/interrupts (read 2026-12-06); `langchain` 1.5.2 installed package (`InterruptOnConfig.when: Callable[[ToolCallRequest], bool]`, `GenericFakeChatModel`, `MCPAdapter.list_tools`, inspected 2026-12-06); PyPI JSON for the versions (2026-12-06). Both examples were run on 2026-12-06 with their scripted models: read-only (offline) and `--spend` (a throwaway key, a local x402 merchant, Base Sepolia reads).

Example design: read-only by default (`LEEWAY_EXECUTION=off`, the signing tools are not offered, the agent checks both payments with `policy_check`); `--spend` turns execution on for a private key made for the run (it owns nothing), lowers the micro-allowance below the per-transaction limit and starts a local x402 v2 merchant (`/dataset` $60 → refused by the hard cap, `/report` $0.80 → parked); nothing can move (no funds, a merchant that settles nothing). `--wait` polls `approval_status` while the owner approves with `python agent.py approve <state> <id>` (Leeway's CLI), then runs the agent again: the guard sends the same call with the approval id and the original key. Without `OPENAI_API_KEY` a scripted model (an `agents.Model` / a `GenericFakeChatModel` subclass) asks for the two payments in order.

Tests: `server/test/idempotency.js` (module and MCP server, offline, chain stub), the idempotency and store checks in `server/test/adapters.js` (real firewall), `server/test/python-examples.js` (offline name and parameter check against the server's tool list; the examples run only with `LEEWAY_PYTHON_EXAMPLES=<python>`).

## 9. Follow-up (unreleased): Mastra and Google ADK for TypeScript

**Research, 2026-12-07.**

| Framework (version read) | Tools | MCP client | Human approval |
|---|---|---|---|
| Mastra, `@mastra/core` 1.87.0 (npm 2026-12-04), `@mastra/mcp` 2.12.0 (2026-12-04) | `createTool({ id, description, inputSchema, suspendSchema, resumeSchema, requireApproval, beforeApproval, execute })`; schemas are Standard JSON Schema, and a plain JSON Schema object is accepted (`PublicSchema` includes `JSONSchema7`); `execute(inputData, context)` with `context.agent = { toolCallId, suspend, resumeData, … }` when an agent runs the tool, `context.workflow = { runId, workflowId, suspend, resumeData, … }` in a workflow step | `MCPClient` (`@mastra/mcp`), with a server-level `requireToolApproval` | Pre-execution approval: `requireApproval` on the tool or `requireToolApproval` per request, a `tool-call-approval` chunk, `approveToolCall` / `declineToolCall`; the `requireApproval` predicate gets the input and request context but no tool call id (`beforeApproval` gets it, and runs only once approval is already required). Runtime suspension: the tool calls `suspend(payload)` (it does not throw: return right after), a `tool-call-suspended` chunk or `finishReason: 'suspended'` with `suspendPayload.{toolCallId, toolName, args, suspendPayload}`; `resumeStream` / `resumeGenerate(resumeData, { runId, toolCallId })` runs the tool again with `resumeData`. Both need storage (snapshots). The docs warn that a recovered resume runs the tool call again: side-effecting tools must be idempotent |
| Google ADK for TypeScript, `@google/adk` 2.5.0 (npm 2026-11-12) | `new FunctionTool({ name, description, parameters, execute, isLongRunning, requireConfirmation })`; `parameters` is a Zod object (validated) or a genai `Schema` (shown to the model, not validated); `execute(input, toolContext)` with `toolContext.functionCallId`, `toolConfirmation`, `requestConfirmation({ hint, payload })`, `actions` | `MCPToolset` | Tool confirmation (TypeScript since 0.2.0, marked experimental): the tool calls `requestConfirmation`, or sets `requireConfirmation` (a flag or a predicate, 2.x); ADK emits an `adk_request_confirmation` function call with `originalFunctionCall` and `toolConfirmation`; the app answers with a FunctionResponse of that name (`{ confirmed, payload }`); ADK checks that the answer binds to the original call (same id, name and arguments; the tool gates on confirmation or requested it during that call) and runs the original call again with `toolContext.toolConfirmation`. `LongRunningFunctionTool` is for results that arrive later, not for approval |

Sources:

1. Mastra, Human-in-the-loop (agents): https://mastra.ai/docs/agents/human-in-the-loop, and Agent approval: https://mastra.ai/docs/agents/agent-approval (read 2026-12-07; the first is also bundled in `@mastra/core` 1.87.0 as `dist/docs/references/docs-agents-human-in-the-loop.md`)
2. Mastra, `createTool()`: https://mastra.ai/reference/tools/create-tool; `Agent.generate()`: https://mastra.ai/reference/agents/generate; workflow suspend and resume: https://mastra.ai/docs/workflows/suspend-and-resume; MCP client: https://mastra.ai/reference/tools/mcp-client (read 2026-12-07)
3. `@mastra/core` 1.87.0 `dist/tools/types.d.ts` (`ToolExecutionContext`, `AgentToolExecutionContext`, `WorkflowToolExecutionContext`, `requireApproval`, `beforeApproval`) and `@mastra/schema-compat` 1.4.2 `dist/schema.types.d.ts` (`PublicSchema`), read 2026-12-07
4. ADK, Get action confirmation for ADK Tools: https://adk.dev/tools-custom/confirmation/ with its TypeScript snippets (`examples/typescript/snippets/tools/confirmation/*.ts` in github.com/google/adk-docs), read 2026-12-07
5. `@google/adk` 2.5.0 `dist/types/tools/function_tool.d.ts`, `dist/types/agents/context.d.ts`, `dist/esm/agents/functions.js`, `dist/esm/agents/processors/request_confirmation_llm_request_processor.js` (the binding checks), read 2026-12-07
6. Versions and dates: `npm view <package> version time.modified`, 2026-12-07

ADK has a TypeScript SDK, so ADK gets a JS adapter like the other frameworks, not a Python example.

**Decision.** Leeway decides inside the tool whether a call needs the owner, so both bindings use the framework's in-tool pause, not its pre-execution flag:

- **Mastra: runtime suspension.** `execute` routes the call through the guard keyed by `context.agent.toolCallId`; a parked outcome calls `suspend({ leeway, tool, approval_id, reason, expires_at, still_pending, prompt })` (the declared `suspendSchema`); resume data is `{ approved: boolean }` (`resumeSchema`). `approved: true` runs the guard again under the same key (the owner approved: the same call with the approval id, once; not yet: suspend again with `still_pending: true`); `approved: false` returns a refusal and sends nothing. `requireApproval` is not used: its predicate gets no tool call id, so it could not key the call, and it would ask the app before Leeway. A recovered resume that runs the tool again is answered from the guard's memory or from Leeway's idempotency record. A workflow step has no tool call id: the key is the workflow id, the run id, the tool and its canonical arguments, so one workflow run makes a given call once.
- **ADK: tool confirmation from inside the call.** `execute` routes through the guard keyed by `toolContext.functionCallId`; a parked outcome calls `requestConfirmation({ hint: approvalPrompt, payload: { leeway, tool, approval_id, reason } })` and sets `actions.skipSummarization`, as ADK's own gate does. The re-invoked call carries `toolConfirmation`: `confirmed: true` runs the guard again (the owner approved: sent once with the approval id; not yet: the model is told it is still waiting), `confirmed: false` returns a refusal. `requireConfirmation` is not used: ADK's gate would replace Leeway's hint with its generic one, and a request made during the call passes ADK's binding check. Schemas become a genai `Schema` (the module's `toGeminiSchema` when it exports one); ADK does not validate them, Leeway checks the arguments. `leewayConfirmations(guard, event)` and `confirmationMessage(request, confirmed)` read and answer the confirmation call.

**Tests.** `server/test/adapters-mastra-adk.js` (in `npm test`, offline, fakes of the documented shapes and a fake Leeway that keeps outcomes by idempotency key): allowed, refused, parked then the app's approval (nothing sent) then the owner's approval (sent once with the approval id), decline, a timeout then the same tool call asking again under the same key (the recorded outcome, one spend), a new tool call with a new key, a Mastra workflow step. `server/test/adapters-frameworks.js` runs both bindings inside `@mastra/core` 1.87.0 and `@google/adk` 2.5.0 with scripted models (8 checks, passing on 2026-12-07). Both examples were run on 2026-12-07 against Base Sepolia, with and without `--wait`.

**Open.** No real model (OpenAI, Gemini) was run; Mastra's stream path (`resumeStream`) and durable agents were not exercised; ADK refuses a confirmation delivered over A2A unless `allowRemoteToolConfirmation` is set.
