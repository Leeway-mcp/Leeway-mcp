# Multi-agent mode

One Leeway server can guard a **team** of agents: a research bot that only reads, a buyer that pays x402 APIs, a trader that may swap. Each agent gets:

- its own **identity**: an id, a display name and a bearer token. Only the SHA-256 of the token is stored.
- its own **tool profile** (`readonly`, `payments`, `full`, or an explicit tool list);
- its own **budget**: daily limit, per-transaction limit, hard cap, hourly velocity, allowlist and chains.

All agents share one wallet, so they also share the **treasury**: the global limits (`LEEWAY_DAILY_LIMIT_USD`, `LEEWAY_PER_TX_LIMIT_USD`, `LEEWAY_HARD_CAP_USD`, the velocity limits, `LEEWAY_ALLOWLIST`, `LEEWAY_EXECUTION_CHAINS`). Every spend counts against the agent's own budget **and** the treasury budget. The owner sees who spent what in the owner console.

Without a registry, Leeway runs in single-agent mode, exactly as before. Several owners deciding for the team (approvers with M-of-N quorum rules, each voting from their own machine) are the other half of the team version: [TEAM_APPROVALS.md](TEAM_APPROVALS.md), and the whole deployment in [TEAM.md](TEAM.md).

## Quick start

```bash
# 0. Create the owner key first, in your own terminal (since 1.3.0 multi-agent mode needs one, or the opt-out below)
npx leeway-mcp owner-key init
# 1. Register agents (owner only; you are asked for the owner passphrase)
npx leeway-mcp agents add research --name "Research bot" --profile readonly
npx leeway-mcp agents add buyer    --name "API buyer"    --profile payments --daily 5 --per-tx 0.5 --allowlist api.example.com
npx leeway-mcp agents add trader   --name "Trader"       --profile full     --daily 20 --per-tx 10 --hard-cap 15 --chains base-sepolia
```

Each `add` prints the agent's token **once**:

```
Agent buyer added to /home/me/.leeway-mcp/agents.json. Its token (shown ONCE, only its SHA-256 is stored):

  lwa_3q2…(43 characters)
```

```bash
# 2. Turn multi-agent mode on: in the server's environment (never in config.env)
export LEEWAY_AGENTS_FILE=~/.leeway-mcp/agents.json

# 3a. HTTP: one server for the whole team; each agent sends its own token
npx leeway-mcp http --port 3333          # agent: Authorization: Bearer lwa_…

# 3b. stdio: each MCP client runs the server as one agent
LEEWAY_AGENT_ID=research npx leeway-mcp

# 4. After the first start (1.9.0): acknowledge the agent records it anchored on, in your own terminal
npx leeway-mcp owner-state acknowledge-setup   # lists them, asks for "acknowledge setup" and the owner passphrase
```

## The registry

`LEEWAY_AGENTS_FILE` names a JSON file; `LEEWAY_AGENTS` holds the same JSON inline. Set one, not both. Both are **env-only**: the config file (`config.env`) cannot set them, cannot point at another registry and cannot pick the stdio agent (`LEEWAY_AGENT_ID`). The file gets the same safety checks as the config file: it may not be a symlink, it must be a regular file of at most 64 KB, and on POSIX it must be owned by this user or root and must not be writable by group or others. `agents add` writes it atomically with mode 600.

```json
{
  "agents": [
    {
      "id": "buyer",
      "name": "API buyer",
      "tokenHash": "<sha256 of the token, hex>",
      "profile": "payments",
      "dailyLimitUsd": 5,
      "perTxLimitUsd": 0.5,
      "hardCapUsd": 5,
      "maxTxPerHour": 30,
      "maxMicroPerHour": 30,
      "allowlist": ["api.example.com"],
      "chains": ["base"],
      "createdAt": "2026-12-04T10:00:00.000Z",
      "updatedAt": "2026-12-04T10:00:00.000Z",
      "proof": { "via": "owner", "sig": "…" }
    }
  ]
}
```

| Field | Meaning | Clamped by |
|---|---|---|
| `id` | 1 to 32 characters: `a-z`, `0-9`, `-`, `_` | |
| `name` | Display name, shown in Telegram approvals and the console | |
| `tokenHash` | SHA-256 (hex) of the agent's token. Tokens from `agents add` are 32 random bytes | |
| `profile` or `tools` | `readonly` (default), `payments`, `full`, or an explicit list | the server's own profile (`LEEWAY_PROFILE` / `LEEWAY_TOOLS`) |
| `dailyLimitUsd`, `perTxLimitUsd`, `hardCapUsd` | The agent's own budget | the global limit of the same name |
| `maxTxPerHour`, `maxMicroPerHour` | The agent's own velocity limits | the global velocity limits |
| `allowlist` | Counterparties this agent may pay, except a priced payment within the micro-allowance (with a micro-allowance of 0, no exception, unpriced tokens included); a call to anyone else that moves no value is parked for the owner. Like `LEEWAY_ALLOWLIST` it checks the counterparty only by default, not the other parties of a spend (an x402 pay-to, a recipient behind a contract call). With `LEEWAY_ALLOWLIST_PARTIES=on` (1.14.0) it also binds the addresses the spend pays or grants a right to ([POLICY.md](POLICY.md#the-allowlist-and-the-parties-of-a-spend)); without it, a policy-file rule scoped with `agent` checks every party ([POLICY.md](POLICY.md#only-listed-parties-receive-value)) | `LEEWAY_ALLOWLIST`, when set (intersection) |
| `chains` | Chains this agent may sign on | `LEEWAY_EXECUTION_CHAINS` (intersection) |
| `disabled` | Set by `agents disable` | |
| `proof` | Owner signature over every other field (owner-key mode) | |

**Every per-agent value is clamped by the global one.** An agent can never exceed a global setting: `perTxLimitUsd: 50` under `LEEWAY_PER_TX_LIMIT_USD=25` means $25. A field left out means the global value. Because the config file can lower the global limits (it is tighten-only), it tightens every agent too, and it can never raise one.

An invalid registry (unknown field, bad id, duplicate id or token hash, unknown profile, tool or chain, a negative limit, unreadable or unsafe file) stops the server at start. If the file breaks while the server runs, no agent authenticates until it is fixed (never a partial team).

The policy file can add rules per agent on top (version 2, [POLICY.md](POLICY.md#agents)): the `agent` condition matches the agent a request authenticated as (`{ "not_in": ["buyer"] }` on x402 payments: only the buyer pays APIs), and `"per": "agent"` gives each agent its own daily, weekly or monthly budget in a rule. Like every rule they can only restrict; in single-agent mode the agent is the fixed value `_single`.

## Owner commands

| Command | What it does |
|---|---|
| `leeway-mcp agents add <id> [--name N] [--profile P \| --tools a,b] [--daily USD] [--per-tx USD] [--hard-cap USD] [--max-tx-per-hour N] [--max-micro-per-hour N] [--allowlist h1,h2] [--chains c1,c2]` | Registers an agent and prints its token once. Records `agent_added` in the ledger |
| `leeway-mcp agents list` | Every agent: status (`active`, `disabled`, `revoked`, `unsigned`), effective profile, tool count and clamped limits |
| `leeway-mcp agents rotate <id>` | New token, printed once. The old token hash is revoked in the ledger (`agent_token_revoked`) and stops working at once |
| `leeway-mcp agents disable <id>` | Disables the agent for good (`agent_disabled` in the ledger). Its token stops working at once, also in a running stdio session |
| `leeway-mcp grant … --agent <id>`, `leeway-mcp session start … --agent <id>` | Grants and budget sessions are bound to one agent; in multi-agent mode `--agent` is required |

These are owner-only. No MCP tool adds, changes, rotates or disables an agent. With an owner key (`leeway-mcp owner-key init`), `add`, `rotate` and `disable` need the owner passphrase from a terminal, like `approve`, and sign the registry entry with it. The server then refuses any entry without a valid owner signature, so an entry added or edited by hand (or by an agent with a shell) does not authenticate. Restoring an older copy of the file does not revive a disabled agent or a rotated token either, because both are recorded in the hash-chained ledger. If the ledger goes backwards (truncated or rebuilt, see `ledger.head.json`), no agent authenticates until the owner checks it.

## What each agent can and cannot do

- **Authentication (HTTP).** Each request to `/mcp` authenticates as exactly one agent. The presented token is hashed and compared in constant time against **every** registered hash, disabled ones included, with no early exit. The status is looked up only after the loop, so a wrong token and a disabled agent's token cost the same. In multi-agent mode the shared `LEEWAY_HTTP_TOKEN` is refused at start, and `LEEWAY_ADMIN_TOKEN` may not equal any agent token.
- **stdio.** The process is one agent: `LEEWAY_AGENT_ID`. In multi-agent mode it must name an active registered agent, or the server refuses to start. In single-agent mode `LEEWAY_AGENT_ID` is optional and only labels ledger entries.
- **Tools.** The agent sees only its profile, intersected with the server's profile. A hidden tool is never registered, so it cannot be listed or called.
- **Budgets.** A spend must fit the agent's own limits and the treasury's. Parallel spends by different agents (or different processes) reserve under the cross-process ledger lock, so together they never pass the global daily cap, and no single agent passes its own.
- **Approvals.** An approval is bound to the agent that asked. The agent id is part of the approved parameters (the owner's signature covers it), so agent B cannot use agent A's approval even for the very same action. `approval_status` and `list_approvals` show an agent only its own requests.
- **Idempotency keys.** A key a signing tool or the firewall records (`idempotency_key`, `X-Leeway-Idempotency-Key`, since 1.0.1) is scoped to the agent (at the firewall also to the client name): agent B's key never replays or conflicts with agent A's call.
- **Grants and sessions.** Each is bound to one agent (`agentId`, part of what the owner signs). A grant or session for agent A never covers agent B. Grants and sessions made from a Telegram approval are bound to the agent that asked. `list_grants` and `list_sessions` show an agent only its own.
- **Intent mandates.** `propose_intent` binds the mandate to the agent that proposed it (taken from its authenticated session, never from the arguments). The agent is part of the scope and its hash, so the owner sees it and signs it. A mandate for agent A never covers agent B, and `list_intents` / `intent_status` show an agent only its own. A mandate also counts against the agent's own limits like a grant: it may stand in for the agent's per-transaction and daily limits as for the global ones (owner rule, per-tx, daily budget), never for its velocity, hard cap or allowlist.
- **Spend radar.** `spend_report` and `radar_alerts` show an agent only its own ledger entries; the owner's radar (alerts, digest, pause) runs over the whole ledger. Radar events (`policy_denied`, `approval_requested`, `approval_decided`) carry the agent id.
- **Grants and sessions from before.** A grant or session created before multi-agent mode names no agent, so it covers no registered agent. Create new ones with `--agent <id>`.
- **Telegram.** Approval messages name the agent: `Agent: API buyer (buyer)`.
- **Ledger.** Every entry an agent causes carries `agentId`, which is part of the hashed entry: spends (`mandate_used` included), `approval_used`, `approval_decided`, `grant_created`, `session_started` / `session_ended`, `mandate_created` / `mandate_ended`, the radar events and the firewall's requests. Changing who spent breaks the chain (`verify_ledger`).

## `my_budget` and `leeway://my-budget`

A read-only tool, in every profile, plus the same data as a resource. It returns what the **calling** agent may still spend:

```json
{
  "agent": { "id": "buyer", "name": "API buyer" },
  "day": "2026-12-04",
  "spentTodayUsd": 1.2, "dailyLimitUsd": 5, "remainingTodayUsd": 3.8,
  "perTxLimitUsd": 0.5, "hardCapUsd": 5, "microAllowanceUsd": 1,
  "lastHour": { "transactions": 4, "maxTransactions": 30, "microPayments": 4, "maxMicroPayments": 30 },
  "allowlist": ["api.example.com"], "chains": ["base"],
  "treasury": { "spentTodayUsd": 21.7, "dailyLimitUsd": 50, "remainingTodayUsd": 28.3 },
  "effectiveRemainingUsd": 3.8,
  "requireApproval": true
}
```

In single-agent mode it shows the global limits. `spending_report` is scoped to the calling agent too, with the treasury totals alongside.

## Owner console

`GET /dashboard` (owner token) gains an **Agents** section: per agent, its status, profile and tool count, spend today against its daily limit, spend over the last 7 days, and its last actions. Spends recorded before multi-agent mode are listed as "no agent". Pending and recent approvals show which agent asked. `leeway-mcp doctor` lists the active and inactive agents and warns when the registry is not signed.

## Limits of this design

- One signer per server: every agent signs through the server's `LEEWAY_SIGNER` (the local key, a smart account, a Privy or Turnkey wallet, a Safe: [SIGNERS.md](SIGNERS.md)). A registry entry cannot carry signer settings (it is refused); for separate wallets run separate servers.
- The agents share one wallet. Per-agent budgets are enforced by the server, like every other Leeway limit (see THREAT_MODEL L1). On-chain per-agent limits are a 0.8 topic.
- Without an owner key, any process running as the server's OS user could edit the registry and add or widen an agent, so since 1.3.0 the server refuses every agent then (status `unsigned`; a stdio server started as one does not start) and `agents add` / `rotate` refuse, with one line saying what to do. After `owner-key init` and a restart, run `agents rotate <id>` for each existing agent (it signs the entry; the agent gets a new token). The opt-out `LEEWAY_UNKEYED_OWNER=agent-can-approve` in the server environment brings back the unsigned registry for throwaway setups; then any such process can add or widen an agent (within the global limits). Use an owner key and run the server as a separate OS user (THREAT_MODEL S47, L2).
- An inline registry (`LEEWAY_AGENTS`) is edited in the client or service env; the CLI cannot change it, and disabling an inline agent means removing it from the env.
