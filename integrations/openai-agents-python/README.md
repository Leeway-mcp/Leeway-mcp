# Leeway + OpenAI Agents SDK (Python)

Attach Leeway to an [OpenAI Agents SDK](https://openai.github.io/openai-agents-python/mcp/) agent as a local MCP server (`MCPServerStdio`) or a remote one (`MCPServerStreamableHttp`). The agent checks every spend with `policy_check`, `simulate_tx` and `x402_quote` before it acts, and it cannot approve anything itself.

| File | What it does |
|---|---|
| `list_tools.py` | Starts `npx -y leeway-mcp@latest` read-only and lists the tools the agent receives. No LLM key needed. |
| `agent.py` | `Agent` + `Runner.run` with the guard instructions. Without `OPENAI_API_KEY` it calls the guard tools directly through `server.call_tool`. |
| `leeway.py` | Server construction (stdio or HTTP), the static tool filter and the guard instructions. |

Pinned versions: `openai-agents` 0.26.2 (Python 3.10+), `leeway-mcp` 0.7.5. Node 18+ must be on `PATH` for `npx`.

## Run it

```bash
python -m venv .venv
. .venv/bin/activate              # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python list_tools.py              # 22 tools after the filter (4 signing tools removed)
python agent.py                   # no key: runs policy_check directly
python agent.py --simulate        # also dry-runs a Base Sepolia transfer (needs network)
OPENAI_API_KEY=sk-... python agent.py "Can I pay $5 to api.example.com for a dataset?"
```

The core of it:

```python
from agents import Agent, Runner
from agents.mcp import MCPServerStdio, create_static_tool_filter

async with MCPServerStdio(
    name="leeway",
    params={"command": "npx", "args": ["-y", "leeway-mcp@latest"], "env": {"LEEWAY_EXECUTION": "off"}},
    tool_filter=create_static_tool_filter(
        blocked_tool_names=["send_transaction", "execute_swap", "x402_pay", "revoke_allowance"]),
    client_session_timeout_seconds=60,  # the first npx run downloads the package
) as leeway:
    agent = Agent(name="Guarded agent", instructions="...call policy_check first...", mcp_servers=[leeway])
    result = await Runner.run(agent, "Can I pay $5 to api.example.com?")
```

The MCP stdio client merges `env` over a safe default set (`PATH`, home folder), so `npx` still starts.

**Remote server (Streamable HTTP).**

```bash
LEEWAY_HTTP_TOKEN=<agent token> npx -y leeway-mcp@latest http --port 3333          # on the Leeway host
LEEWAY_MCP_URL=http://127.0.0.1:3333/mcp LEEWAY_HTTP_TOKEN=<agent token> python list_tools.py
```

`leeway.py` then builds `MCPServerStreamableHttp(params={"url": ..., "headers": {"Authorization": "Bearer ..."}})`.

## Environment

| Variable | Default here | Meaning |
|---|---|---|
| `LEEWAY_EXECUTION` | `off` | `on` lets the server sign (Base Sepolia only unless `LEEWAY_EXECUTION_CHAINS` says otherwise) and removes the tool filter |
| `LEEWAY_*` | server defaults | Every other `LEEWAY_*` variable (limits, Telegram, allowlists) is passed to the spawned server |
| `LEEWAY_MCP_URL` / `LEEWAY_HTTP_TOKEN` | (empty) | Use a running Leeway over Streamable HTTP |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | (empty) / `gpt-4.1-mini` | Only for the LLM agent. Never passed to the Leeway process |

## How approvals work

The agent cannot approve itself, and neither can this app.

1. A signing tool (`send_transaction`, `execute_swap`, `x402_pay`, `revoke_allowance`) always runs simulate, then policy, inside the server.
2. On `needs_approval` Leeway parks the action and returns `status: "pending_approval"` with an `approval_id`. The owner gets a Telegram message (`LEEWAY_TELEGRAM_BOT_TOKEN` + `LEEWAY_TELEGRAM_CHAT_ID`) with *Approve once*, *Approve + 1h grant* or *Deny*, or runs `npx leeway-mcp@latest approve <id>` on the Leeway machine.
3. The approval is bound to a hash of the exact parameters, works once and expires after 15 minutes. The agent checks `approval_status`, then repeats the same call with `approval_id`.
4. No MCP tool approves or creates grants.

`MCPServerStdio(require_approval=...)` adds the SDK's own approval step, which asks whoever runs the app. It is a good extra layer, but it is not the owner's approval: Leeway still parks the spend until the owner decides.

## Safety notes

- **Read-only by default.** `LEEWAY_EXECUTION=off`, and the static tool filter keeps the signing tools away from the agent.
- **The prompt rules are advice; the server is the guard.** Limits, simulation and approvals are enforced in Leeway's code. A model that skips `policy_check` still hits them.
- **Keys stay out of the model.** The agent wallet key lives in the Leeway process. Only `LEEWAY_*` variables are passed to it, never the OpenAI key.
- **Same OS user is not isolation.** Set an owner key (`npx leeway-mcp@latest owner-key init`), and for real funds run Leeway as a separate user or container in HTTP mode. See the [threat model](../../docs/THREAT_MODEL.md).
- **Testnet first.** Signing is limited to Base Sepolia until the owner opts a mainnet in. Use no real keys or funds while you try this.
