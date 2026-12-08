# Leeway adapter examples

One folder per framework. Each runs with **no keys and nothing that can sign**: a scripted model (or your model, with `OPENAI_API_KEY`; ADK: `GEMINI_API_KEY`) asks for two spends from a demo wallet on Base Sepolia, and Leeway decides:

1. **1 test ETH**: above the demo's $50 hard cap, so the Leeway Firewall **refuses** it.
2. **0.002 test ETH**: above the demo's $0.50 per-transaction limit, so Leeway **parks** it for the owner, and the framework's own approval flow shows it (AI SDK tool approval, Agents SDK interruption, LangChain interrupt, Mastra tool suspension, ADK tool confirmation). The app approves, and the spend is still held, because only the owner's approval in Leeway lets it out.
3. With `--wait`, the example waits while you approve it as the owner from another terminal (it prints the command), then resumes. Leeway lets it through; the public RPC holds no key for the demo wallet, so the node refuses it: nothing can move.

| Folder | Framework | Mapping |
|---|---|---|
| [`vercel-ai/`](vercel-ai/) | Vercel AI SDK 7 | `toolApproval` → `tool-approval-request` |
| [`openai-agents/`](openai-agents/) | OpenAI Agents SDK (JS) 0.23 | `needsApproval` → `result.interruptions` |
| [`langchain/`](langchain/) | LangChain.js 1.6 | `humanInTheLoopMiddleware` → `__interrupt__` |
| [`mastra/`](mastra/) | Mastra 1.87 | `suspend()` in the tool → `finishReason: 'suspended'` → `resumeGenerate` |
| [`adk/`](adk/) | Google ADK (TypeScript) 2.5 | `requestConfirmation()` in the tool → `adk_request_confirmation` → FunctionResponse |
| [`eliza/`](eliza/) | ElizaOS 2.0 (preview) | the MCP server's spend tools, the key in Leeway; parked → core's `requireConfirmation` → the user's "yes" makes the plugin look again (its own `leeway-demo.mjs`, no firewall; Node 24) |
| [`agentkit/`](agentkit/) | Coinbase AgentKit 0.10 | the AgentKit wallet sends through the firewall |
| [`python/openai-agents/`](python/openai-agents/) | OpenAI Agents SDK (Python) 0.26 | the `leeway-guard` package over MCP: `needs_approval` → `result.interruptions` |
| [`python/langchain/`](python/langchain/) | LangChain (Python) 1.5 | the `leeway-guard` package over MCP: `interrupt()` in the tool → `__interrupt__` |

The Python examples work differently from the JS ones (MCP only, no firewall; the guard is the [`leeway-guard`](../../python/leeway-guard/) package): Leeway runs read-only by default, and `--spend` turns execution on for a throwaway key against a local x402 merchant. See [`python/`](python/).

The ElizaOS example (preview) is MCP only too: its own `leeway-demo.mjs` runs the MCP server with execution on for Base Sepolia and a fresh key Leeway makes for itself in the demo folder (`leeway-mcp init-wallet`), so the spends go through `send_transaction` with the key in Leeway. See [`eliza/`](eliza/).

What every other JS example does (`leeway-demo.mjs`, the same file in each of those folders):

- starts this repository's Leeway MCP server read-only (`LEEWAY_EXECUTION=off`) and the Leeway Firewall in front of `https://base-sepolia-rpc.publicnode.com` (override with `LEEWAY_PROXY_UPSTREAM`);
- keeps all Leeway state in a new temp folder (`LEEWAY_DEMO_STATE` to choose one), never `~/.leeway-mcp`;
- uses `0x000000000000000000000000000000000000dEaD` as the wallet: it holds test ETH, so the firewall's simulation on live Base Sepolia works, and nobody holds its key;
- for tests only, `LEEWAY_DEMO_PRELOAD` names a module node preloads into the two Leeway processes: `server/test/tutorials.js` runs these examples offline that way, with the repository's chain stub and a local stand-in for the upstream node ([tutorials](../../docs/tutorials/README.md)).

The examples need network access (Base Sepolia RPC, price feeds) and Node 22 (LangChain: 20; ElizaOS: 24). They depend on this repository's `server/` (`"leeway-mcp": "file:../../../server"`); outside the repository, use the released `leeway-mcp` version that ships the adapters. Docs: [docs/ADAPTERS.md](../../docs/ADAPTERS.md).

Install each example with `npm ci` (the lockfiles were generated with npm 11); a plain `npm install` under another npm version may rewrite them.
