# Tutorials: guard your agent in 5 minutes

One short tutorial per way in. Each has exact commands and the output you should see, captured from a real run; `server/test/tutorials.js` (part of `npm test`) runs them offline against the repository's chain stub and fails when an output changes, so these pages cannot drift from what Leeway prints.

> **Before an agent can spend, do one of two things.** Set an owner key yourself, in your own terminal, before the agent has a shell on this machine: `npx -y leeway-mcp owner-key init` (it asks for a passphrase only you know; pin the printed key as `LEEWAY_OWNER_PUBKEY` in the client config). Or run the agent in the [Docker-isolated mode](../ISOLATION.md), where it cannot reach Leeway's files. Without either, anything running as your OS user, including the agent, can approve and grant; since 1.3.0 Leeway refuses `approve`, `grant` and `session start` until there is an owner key.

Everything here runs on testnet (Base Sepolia) or signs nothing at all. None of it is a mainnet setup: before real funds, read the [threat model](../THREAT_MODEL.md), set an owner key and keep your limits small. The demos approve from the CLI in a throwaway state folder with `LEEWAY_UNKEYED_OWNER=agent-can-approve` set by the demo itself, because they have no owner key; never set that for real use.

| Tutorial | You'll have… |
|---|---|
| [x402 agent from npm (`leeway-mcp new`)](x402-agent.md) | a TypeScript AI SDK agent created with `npx leeway-mcp new x402-agent`: one budget session covers the routine x402 payments, one larger payment is parked and approved in the terminal, the ledger verifies (testnet, no clone) |
| [Cloudflare Agents x402 client from npm (`leeway-mcp new cloudflare-agent`, preview)](cloudflare-agent.md) | Cloudflare's `withX402Client` with Leeway as its confirmation callback: a paid MCP tool call paid under the micro-allowance, a larger one parked and paid once after the owner's approval, the ledger verifies (testnet, from 1.4.0) |
| [Claude, Cursor or VS Code (MCP)](mcp-clients.md) | Leeway in your MCP client with a profile that cannot sign, a first `policy_check`, a look at a parked payment, and `leeway-mcp new mcp-budget`: the `payments` setup for all three clients plus one budget session (from 1.4.0) |
| [Vercel AI SDK](vercel-ai.md) | an AI SDK agent whose parked spends arrive as AI SDK tool approval requests |
| [OpenAI Agents SDK (JS)](openai-agents-js.md) | an Agents SDK run that stops with an interruption when Leeway parks a spend |
| [LangChain.js](langchain-js.md) | a LangChain agent whose parked spends become human-in-the-loop interrupts |
| [Mastra](mastra.md) | a Mastra agent whose parked spends become tool suspensions, resumed once the owner approves (and the workflow-step limit) |
| [Google ADK (TypeScript)](google-adk.md) | an ADK agent whose parked spends arrive as ADK tool confirmations |
| [ElizaOS (preview)](elizaos.md) | an ElizaOS agent with the wallet key in Leeway, whose parked spends become ElizaOS confirmations the owner settles in Leeway |
| [Coinbase AgentKit](agentkit.md) | an AgentKit wallet that sends through the Leeway Firewall, with local-only signatures refused |
| [Python: OpenAI Agents SDK and LangChain](python.md) | a Python agent on Leeway's MCP server, with a refused and a parked x402 payment in the framework's own approval flow |
| [Pydantic AI](pydantic-ai.md) | a Pydantic AI agent whose parked spends arrive as deferred tool calls (`DeferredToolRequests`) and whose refused spends are tool errors the model sees, and `leeway-mcp new pydantic-ai`: the same as a project (from 1.4.0) |
| [CrewAI](crewai.md) | a CrewAI crew whose refused spends are `ToolFailure`s and whose parked spends wait for the owner, then run once on the next kickoff (CrewAI has no tool-call interrupt) |
| [Approve once: budget sessions](approve-once.md) | one decision that covers many small x402 payments to named merchants, what is left shown everywhere, and `session suggest` proposing the next session from your approvals |
| [Leeway Firewall](firewall.md) | Leeway's limits, approvals and ledger in front of a wallet it does not control, by changing one RPC URL |
| [A policy file](policy-file.md) | a `leeway.policy.json` with fixture tests and a replay against your ledger, ready for review and CI |
| [A policy template](policy-v2-templates.md) | a template copied with `policy init --template`, three rules changed (allow-list, weekly budget per vendor, local hours), tested and replayed |

Windows: in PowerShell, use `npx.cmd` and `npm.cmd` where a command fails with "running scripts is disabled on this system", and set variables with `$env:NAME = "value"`. Each tutorial notes where commands differ.

Reference docs for depth: [ADAPTERS.md](../ADAPTERS.md), [FIREWALL.md](../FIREWALL.md), [POLICY.md](../POLICY.md), [README](../../README.md).
