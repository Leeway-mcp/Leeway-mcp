# Leeway for Claude Code, Cursor and VS Code: one budget, testnet

Configuration only: no code runs here. Created by `npx leeway-mcp new mcp-budget`. Full walk-through: [docs/tutorials/mcp-clients.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/mcp-clients.md).

```bash
npm install          # leeway-mcp, pinned to the version that created this folder
npm run check        # checks the three configs and budget.json, prints your next commands
```

## What is here

| File | For | What it does |
|---|---|---|
| `.mcp.json` | Claude Code (project scope) | starts Leeway with the `payments` profile |
| `.cursor/mcp.json` | Cursor | the same server entry |
| `.vscode/mcp.json` | VS Code (Copilot agent mode) | the same server entry (`"servers"`, `type: stdio`) |
| `budget.json` | you, the owner | the budget session `npm run check` turns into a `session start` command |
| `check.mjs` | `npm run check` | reads all of the above; changes nothing, starts nothing, no network |

All three clients start the same Leeway: `npx -y leeway-mcp` with

- `LEEWAY_PROFILE=payments`: the read-only tools plus `x402_pay`, `my_budget` and the approval and session reads; no swaps, transfers or contract calls
- `LEEWAY_EXECUTION=on` with `LEEWAY_EXECUTION_CHAINS=base-sepolia`: signing on Base Sepolia (testnet) only
- $5 a day, $1 per payment, $2 hard cap, and `LEEWAY_MICRO_ALLOWANCE_USD=0`: no payment passes on its own. Each one waits for you, unless your budget session covers it
- `LEEWAY_REQUIRE_APPROVAL=true`

No private key, token or webhook is in any of these files, and none of them tells a client to run a Leeway tool without asking. Do not add an auto-approve rule for `x402_pay` in your client: the budget session is the "approve once", and it lives in Leeway, where the agent cannot widen it.

## Steps

As the owner, in your own terminal (not one the agent can type into):

1. `npx leeway-mcp owner-key init`: approvals and sessions need your passphrase from now on. Without an owner key, Leeway refuses to start a session. Add the `LEEWAY_OWNER_PUBKEY` it prints to the `env` of all three configs (a public key: it pins yours, so a swapped key file is refused, as long as the agent cannot edit the config: see below).
2. `npx leeway-mcp init-wallet`: a new key in `~/.leeway-mcp` for the agent's payments. It holds nothing until you send it Base Sepolia test USDC from a faucet.
3. Edit `budget.json` (the merchant hosts your agent pays, the total, the cap per payment, the number of payments, the hours), run `npm run check`, then the `session start` command it prints.
4. Open this folder in your client and enable the `leeway` server (Claude Code asks once for project servers; Cursor: Settings → MCP; VS Code: the `mcp.json` code lens or **MCP: List Servers**).

Ask the agent to pay one of the merchants: payments the session covers go through without a prompt, anything else waits for you (`npx leeway-mcp approvals`, `approve <id>`). `npx leeway-mcp session list` shows what is left; `my_budget` shows the agent the same.

On native Windows, Claude Code needs `"command": "cmd", "args": ["/c", "npx", "-y", "leeway-mcp"]` for an `npx` server.

## Who can edit these files

These are project-scope configs: they sit in the folder the agent works in, and a coding agent that can write files there can edit them. It could raise the limits, add `LEEWAY_UNKEYED_OWNER`, or replace `LEEWAY_OWNER_PUBKEY` with a key of its own, and the change applies the next time the client starts the server. So the pinned key protects you only while the agent cannot edit these files. `npm run check` refuses such settings, but only when you run it.

For anything beyond a first try, keep the Leeway entry out of the agent's folder, in your user-scope config: Claude Code `claude mcp add-json --scope user leeway '<the "leeway" entry of .mcp.json>'`, Cursor `~/.cursor/mcp.json`, VS Code **MCP: Open User Configuration**; then delete the project copies. An agent with a shell that runs as your OS user can still reach those files, so the real boundary is running the agent as another OS user or in a container ([docs/ISOLATION.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/ISOLATION.md)). In Claude Code, `permissions.deny` rules for edits to `.mcp.json`, `.cursor/**` and `.vscode/mcp.json` also help, but they cover its file tools, not a shell command.

## Claude Code plugin

The plugin is the read-only start (`readonly` profile, signing off), in Claude Code:

```
/plugin marketplace add Leeway-mcp/Leeway-mcp
/plugin install leeway@leeway-mcp
```

Use the plugin or this folder's `.mcp.json`, not both: two `leeway` servers would show the agent two sets of tools.

## Before mainnet

Not with these files as they are. Read "Before mainnet" in the tutorial: an owner key, your own wallet behind Leeway Firewall or a funded key you can afford to lose, limits you chose, and `LEEWAY_EXECUTION_CHAINS` naming the chain on purpose.
