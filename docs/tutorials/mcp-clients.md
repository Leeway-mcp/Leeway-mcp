# Claude, Cursor or VS Code: guard your agent in 5 minutes

**Goal:** add Leeway to your MCP client with a tool profile that cannot sign, make a first safe call, and see what an approval looks like when you later let the agent pay on testnet.

Reference: [README, Install](../../README.md#install) and [Tool profiles](../../README.md#tool-profiles).

> **Before an agent can spend, do one of two things.** Set an owner key yourself, in your own terminal, before the agent has a shell on this machine: `npx -y leeway-mcp owner-key init` (it asks for a passphrase only you know; pin the printed key as `LEEWAY_OWNER_PUBKEY` in the client config). Or run the agent in the [Docker-isolated mode](../ISOLATION.md), where it cannot reach Leeway's files. Without either, anything running as your OS user, including the agent, can approve and grant; since 1.3.0 Leeway refuses `approve`, `grant` and `session start` until there is an owner key.

## Prerequisites

- Node.js 18.17 or newer (`npx` on your `PATH`).
- One of: Claude Code, Claude Desktop, Cursor, VS Code (with MCP support).
- No wallet and no keys for steps 1-4.

## Steps

**1. Pick a profile.** The profile decides which tools the agent can even see; a hidden tool cannot be called.

| `LEEWAY_PROFILE` | Tools | The agent can |
|---|---|---|
| `readonly` | 26 | read markets, check risk, simulate, ask the policy. Nothing can sign. Start here |
| `payments` | 32 | also pay x402 merchants within policy and read approvals; cannot send, swap or revoke |
| `full` | 36 | everything, including sends and swaps |

**2. Add Leeway to your client** with `readonly` and execution off.

Claude Code:

```bash
claude mcp add -e LEEWAY_PROFILE=readonly -e LEEWAY_EXECUTION=off --transport stdio leeway -- npx -y leeway-mcp
```

Or install it as a Claude Code plugin (same read-only settings, plus a check-before-you-pay skill): `/plugin marketplace add Leeway-mcp/Leeway-mcp`, then `/plugin install leeway@leeway-mcp` ([details](../../claude-plugin/README.md)).

Claude Desktop (`claude_desktop_config.json`: Settings → Developer → Edit Config), Cursor (`~/.cursor/mcp.json`, or the one-click button in the [README](../../README.md#install)):

```json
{
  "mcpServers": {
    "leeway": {
      "command": "npx",
      "args": ["-y", "leeway-mcp"],
      "env": { "LEEWAY_PROFILE": "readonly", "LEEWAY_EXECUTION": "off" }
    }
  }
}
```

VS Code (`.vscode/mcp.json`, or the one-click button in the [README](../../README.md#install)):

```json
{
  "servers": {
    "leeway": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "leeway-mcp"],
      "env": { "LEEWAY_PROFILE": "readonly", "LEEWAY_EXECUTION": "off" }
    }
  }
}
```

Windows: if the client cannot start `npx`, use `"command": "npx.cmd"` (or `"command": "cmd", "args": ["/c", "npx", "-y", "leeway-mcp"]`).

Restart the client (Claude Desktop, Cursor) or start the server from the MCP view (VS Code). Leeway's tools appear under `leeway`.

**3. Make a first safe call.** Ask the agent:

> Use Leeway's policy_check: would a $30 payment be allowed?

The agent calls `policy_check` with `value_usd: 30` and gets `needs_approval`, because the default per-transaction limit is $25. Nothing was signed; `policy_check` only asks.

**4. Optional: the same call from a terminal**, to see exactly what your client sees. In an empty folder, `npm init -y`, `npm install @modelcontextprotocol/sdk`, then save and run this (`node first-call.mjs`):

```js tutorial-run file=first-call.mjs
// first-call.mjs: start Leeway the way an MCP client does, list the tools, make one safe call
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// LEEWAY_MCP_COMMAND (a JSON list) runs another Leeway, such as a local checkout
const [command, ...args] = process.env.LEEWAY_MCP_COMMAND ? JSON.parse(process.env.LEEWAY_MCP_COMMAND) : ['npx', '-y', 'leeway-mcp'];
const transport = new StdioClientTransport({
  command, args, stderr: 'ignore',
  env: { LEEWAY_PROFILE: 'readonly', LEEWAY_EXECUTION: 'off' }, // added to the default environment (PATH, HOME, ...)
});
const client = new Client({ name: 'first-call', version: '1.0.0' });
await client.connect(transport);

const { tools } = await client.listTools();
const signing = tools.filter((t) => ['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance'].includes(t.name));
console.log(`${tools.length} tools, ${signing.length} that can sign`);

const res = await client.callTool({ name: 'policy_check', arguments: { value_usd: 30 } });
const { decision, reasons } = JSON.parse(res.content[0].text);
console.log(`policy_check $30: ${decision}`);
for (const r of reasons) console.log(`  - ${r}`);
await client.close();
```

```text tutorial-expect
26 tools, 0 that can sign
policy_check $30: needs_approval
- above per-transaction limit of $25
```

**5. What an approval looks like.** When you are ready to let the agent pay, do it on testnet first: switch the profile to `payments`, set `LEEWAY_EXECUTION=on` and `LEEWAY_EXECUTION_CHAINS=base-sepolia` (the default: Leeway signs only on Base Sepolia until you opt in to more chains), and create the agent wallet with `npx -y leeway-mcp init-wallet` (the key stays on your machine; fund it from a Base Sepolia faucet). Then a payment above the per-transaction limit is parked, and the agent gets this instead of a payment (here: an x402 merchant asking 0.80 USDC, with `LEEWAY_PER_TX_LIMIT_USD=0.5`):

```text tutorial-expect id=mcp-parked-agent
{
  "status": "pending_approval",
  "approval_id": "C62FB7006ACBD4F0",
  "expires_at": "…",
  "reasons": [
    "above per-transaction limit of $0.5"
  ],
  "notified_via": [
    "none"
  ],
  "next": "Ask the owner to approve (run `npx leeway-mcp owner-key init` in a terminal, then `npx leeway-mcp approve C62FB7006ACBD4F0`), then call this tool again with the same arguments and approval_id: \"C62FB7006ACBD4F0\". Do not retry without it."
}
```

You get a Telegram message with Approve / Deny when `LEEWAY_TELEGRAM_BOT_TOKEN` and `LEEWAY_TELEGRAM_CHAT_ID` are set; from a terminal, the same request looks like this:

```text tutorial-expect id=mcp-parked-owner
C62FB7006ACBD4F0  pending   $0.8      Pay $0.8 USDC to 127.0.0.1 for http://127.0.0.1:…/report
    Value: $0.8  ·  to 127.0.0.1
    Out: 0.8 USDC ($0.80)
    Risk: x402 exact on base-sepolia, pay-to 0x2222222222222222222222222222222222222222 not flagged
    Why: above per-transaction limit of $0.5
    Expires: … UTC
```

Approve with the Telegram button or `npx -y leeway-mcp approve <approval_id>`, which needs your owner key: without one it is refused, and the agent's hint above says to create it first (`npx -y leeway-mcp owner-key init`, in your own terminal). The approval is bound to that exact payment, expires after 15 minutes and works once; the agent then calls `x402_pay` again with the `approval_id`.

## The same as a folder: `leeway-mcp new mcp-budget`

From 1.4.0, one command writes the `payments` setup above for all three clients at once, plus a budget session you start as the owner. Configuration only: no code, no key, signing on Base Sepolia only.

```bash
npx leeway-mcp new mcp-budget my-agent-budget
cd my-agent-budget
npm install
npm run check
```

You get `.mcp.json` (Claude Code, project scope), `.cursor/mcp.json` and `.vscode/mcp.json`, all starting the same server entry as the install links (`npx -y leeway-mcp`) with `LEEWAY_PROFILE=payments`, `LEEWAY_EXECUTION_CHAINS=base-sepolia`, $5 a day, $1 per payment, a $2 hard cap and `LEEWAY_MICRO_ALLOWANCE_USD=0` (no payment passes on its own), and `budget.json`. `npm run check` refuses a mainnet chain, an auto-approve setting, a key or token in a config, `LEEWAY_UNKEYED_OWNER` and `LEEWAY_OWNER_KEY_FILE`, limits above Leeway's defaults, approvals turned off, clients that disagree and a session above the limits, then prints your next commands: `owner-key init`, `init-wallet` and the exact `session start` for `budget.json`. None of the configs tells a client to run `x402_pay` without asking: the budget session is the "approve once", and it lives in Leeway, where the agent cannot widen it. `server/test/template-mcp-budget.js` checks all of this.

Project-scope configs sit in the folder the agent works in, so a coding agent that can write files there can edit them: raise the limits, add the owner-key opt-out, or pin a key of its own as `LEEWAY_OWNER_PUBKEY`, effective when the client restarts the server. The pinned key protects you only while the agent cannot edit the config. Beyond a first try, put the entry in your user-scope config instead (the project's README says how for each client), and for a real boundary run the agent as another OS user or in a container ([ISOLATION.md](../ISOLATION.md)).

## What just happened

The client starts `npx -y leeway-mcp` as a local process; the profile in its `env` decides which tools the agent sees, and the limits live in the server, not in the conversation, so no prompt can change them. With `readonly`, nothing can sign. With `payments` on testnet, anything above your limits waits for you.

## Next

- Set an owner key so only you can approve, and Telegram approvals: [README, Setup wizard](../../README.md#setup-wizard) (`npx -y leeway-mcp init`).
- Named rules on top of the limits: [a policy file in 5 minutes](policy-file.md).
- Approvals in your framework's own flow: [Vercel AI SDK](vercel-ai.md), [OpenAI Agents SDK](openai-agents-js.md), [LangChain.js](langchain-js.md), [Python](python.md).
- All tutorials: [index](README.md).
