# Use Leeway with your framework

Runnable examples that plug [Leeway MCP](../server/) into the agent frameworks people use. Each one starts the published `leeway-mcp@0.7.5` from npm (`npx -y leeway-mcp@0.7.5`) **read-only** (`LEEWAY_EXECUTION=off`), lists its tools, and runs an agent that calls `policy_check`, `simulate_tx` and `x402_quote` before it acts. Each also connects to a remote Leeway over Streamable HTTP when you set `LEEWAY_MCP_URL` and `LEEWAY_HTTP_TOKEN`.

| Framework | Folder | MCP API used | Pinned |
|---|---|---|---|
| Vercel AI SDK | [`vercel-ai-sdk/`](vercel-ai-sdk/) | `createMCPClient` (`@ai-sdk/mcp`), `StdioMCPTransport` | `ai` 7.1.0, `@ai-sdk/mcp` 2.0.110 |
| OpenAI Agents SDK (JS) | [`openai-agents-js/`](openai-agents-js/) | `MCPServerStdio`, `MCPServerStreamableHttp` | `@openai/agents` 0.23.1 |
| OpenAI Agents SDK (Python) | [`openai-agents-python/`](openai-agents-python/) | `MCPServerStdio`, `MCPServerStreamableHttp` | `openai-agents` 0.26.2 |
| LangChain.js | [`langchain-js/`](langchain-js/) | `MCPAdapter` (`@langchain/mcp-adapters`) | `@langchain/mcp-adapters` 2.0.3, `langchain` 1.6.10 |
| LangChain (Python) | [`langchain-python/`](langchain-python/) | `MCPAdapter` (`langchain.mcp`, `langchain[mcp]`) | `langchain[mcp]` 1.5.2 |
| Coinbase AgentKit | [`agentkit/`](agentkit/) | `customActionProvider` + MCP client; guard on AgentKit's own transfer | `@coinbase/agentkit` 0.10.4 |

Every folder works the same way:

```bash
npm install && npm run list-tools        # JS: no keys needed
npm run agent                            # no OPENAI_API_KEY: calls the guard tools directly
OPENAI_API_KEY=sk-... npm run agent -- "Can I pay $5 to api.example.com?"
# Python: pip install -r requirements.txt && python list_tools.py && python agent.py
```

## The rules every example follows

- **Read-only by default.** The server starts with `LEEWAY_EXECUTION=off`, and the four signing tools (`send_transaction`, `execute_swap`, `x402_pay`, `revoke_allowance`) are kept from the model unless the owner turns execution on.
- **Check before acting.** The agent is told to call `policy_check` before any spend, `simulate_tx` before any transaction and `x402_quote` before paying a URL, and to stop on `deny` or a bad verdict.
- **The agent can't approve itself.** When a spend needs a human, Leeway parks it and the owner approves in Telegram (or on the CLI). No MCP tool approves, approvals are bound to the exact parameters, single use, and expire after 15 minutes. A framework's own human-in-the-loop prompt is an extra layer, not a replacement.
- **The server is the guard.** Prompt rules are advice. Limits, simulation and approvals are enforced in Leeway's code, so an agent that skips the checks still hits them.
- **No LLM key reaches Leeway.** Only `LEEWAY_*` variables are passed to the server process.
- **No real keys or funds.** Signing is Base Sepolia only until the owner opts a mainnet in; the AgentKit example uses a throwaway in-memory key.

Each README covers install, environment, approvals and safety notes for that framework.

To show a parked spend in the framework's own approval flow (AI SDK tool approvals, Agents SDK interruptions, LangChain interrupts) or to send from a wallet the agent already has through the Leeway Firewall, use the adapters (unreleased): [docs/ADAPTERS.md](../docs/ADAPTERS.md), examples in [`examples/adapters/`](../examples/adapters/).
