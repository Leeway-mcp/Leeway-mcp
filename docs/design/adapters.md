# Leeway 1.0 · Framework adapters (design)

Status: implemented on branch `feat/adapters` (unreleased). User guide: [../ADAPTERS.md](../ADAPTERS.md).
Date: 2026-12-05.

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
- **Fail closed.** A connection that never reached Leeway, `isError`, a non-JSON answer from a signing tool, a parked answer without a usable approval id: `refused`. A signing call that was sent and then timed out or lost its connection: `failed`, "outcome unknown" (Leeway may have run it), remembered by (tool, canonical arguments) for 10 minutes so an identical new call gets the same answer instead of running again; signing calls get a longer timeout (300 s). An unreadable approval status is not an approval.
- **The model cannot attach approval ids.** `run()` removes `approval_id` and any `leeway` member from the model's arguments, and the schemas the model sees have no `approval_id` and `additionalProperties: false`. The adapter attaches only the id Leeway gave it for that exact call.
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
- **Idempotency (follow-up).** A Leeway-side idempotency key on `send_transaction` / `x402_pay` would let a client ask whether an unknown call ran; it touches the ledger and approval paths, so it is left for a separate change.

## 6. Tests

- `server/test/adapters.js` (in `npm test`, offline, about 20 s): review O regressions (wrong firewall or MCP URL, no URL, chain mismatch, timeouts, model-supplied approval ids, parallel identical calls, AgentKit public client and signTransaction, read actions not rewritten, spoofed -32040), outcomes, the guard (park, resume, owner deny / expiry, single run, concurrency, identical calls, fail closed), every binding against fakes of the framework interfaces, and end to end against a real Leeway MCP server and a real firewall (chain stub, fake upstream, CLI approval): forwarded once after approval, exact approved bytes, no new approval request on resume, firewall down = refused. Every Leeway process gets its own HOME and state paths in the temp directory.
- `server/test/adapters-frameworks.js` (optional, `LEEWAY_ADAPTER_FRAMEWORKS=<folder with the libraries>`): the real AI SDK, Agents SDK and LangChain loops with scripted models.
- `examples/adapters/*`: run by hand against Base Sepolia (network), with the refused spend, the parked spend and, with `--wait`, the owner's CLI approval.

## 7. Not done / open

- Python frameworks (OpenAI Agents SDK for Python, LangChain Python): MCP path only (`integrations/`).
- Persistent parked-call store across processes: pluggable (`store`, Map-compatible), in memory by default.
- A real model (`OPENAI_API_KEY`) was not run against the adapters; only scripted models.
- The `integrations/` MCP examples run `leeway-mcp@latest` (they pinned 0.7.5 until 1.0.0).
