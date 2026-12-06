# Leeway + LangChain (Python)

Load Leeway's tools into a [LangChain](https://docs.langchain.com/oss/python/langchain/mcp) agent with `MCPAdapter` from `langchain.mcp`. The agent checks every spend with `policy_check`, `simulate_tx` and `x402_quote` before it acts, and it cannot approve anything itself.

**Which package.** LangChain's current MCP support ships inside `langchain` itself as the `mcp` extra (`pip install "langchain[mcp]"`, `langchain>=1.4`). The `langchain.mcp` namespace is marked beta and warns once on import (this example silences that warning). The older standalone `langchain-mcp-adapters` package (`MultiServerMCPClient`) still installs, but its repository is archived and LangChain points to `langchain[mcp]` instead.

| File | What it does |
|---|---|
| `list_tools.py` | Starts `npx -y leeway-mcp@latest` read-only and lists its tools as LangChain tools. No LLM key needed. |
| `agent.py` | `create_agent` with the guard instructions. Without `OPENAI_API_KEY` it invokes the guard tools directly. |
| `leeway.py` | Adapter config (stdio or HTTP), the read-only filter and the guard instructions. |

Pinned versions: `langchain[mcp]` 1.5.2 (brings `fastmcp` and `mcp`), `langchain-openai` 1.8.6, Python 3.11+, `leeway-mcp` 0.7.5. Node 18+ must be on `PATH` for `npx`.

## Run it

```bash
python -m venv .venv
. .venv/bin/activate              # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python list_tools.py              # 26 tools, 22 handed to the agent (signing tools kept back)
python agent.py                   # no key: runs policy_check directly
python agent.py --simulate        # also dry-runs a Base Sepolia transfer (needs network)
OPENAI_API_KEY=sk-... python agent.py "Can I pay $5 to api.example.com for a dataset?"
```

The core of it:

```python
from langchain.agents import create_agent
from langchain.mcp import MCPAdapter

config = {"mcpServers": {"leeway": {
    "command": "npx", "args": ["-y", "leeway-mcp@latest"], "env": {"LEEWAY_EXECUTION": "off"},
}}}
async with MCPAdapter(config) as adapter:
    signing = {"send_transaction", "execute_swap", "x402_pay", "revoke_allowance"}
    tools = [t for t in await adapter.list_tools() if t.name not in signing]
    agent = create_agent("openai:gpt-4.1-mini", tools, system_prompt="...call policy_check first...")
    result = await agent.ainvoke({"messages": [{"role": "user", "content": "Can I pay $5 to api.example.com?"}]})
```

**Remote server (Streamable HTTP).**

```bash
LEEWAY_HTTP_TOKEN=<agent token> npx -y leeway-mcp@latest http --port 3333          # on the Leeway host
LEEWAY_MCP_URL=http://127.0.0.1:3333/mcp LEEWAY_HTTP_TOKEN=<agent token> python list_tools.py
```

`leeway.py` then uses `{"transport": "http", "url": ..., "headers": {"Authorization": "Bearer ..."}}` as the server entry.

## Environment

| Variable | Default here | Meaning |
|---|---|---|
| `LEEWAY_EXECUTION` | `off` | `on` lets the server sign (Base Sepolia only unless `LEEWAY_EXECUTION_CHAINS` says otherwise) and hands the signing tools to the agent |
| `LEEWAY_*` | server defaults | Every other `LEEWAY_*` variable (limits, Telegram, allowlists) is passed to the spawned server |
| `LEEWAY_MCP_URL` / `LEEWAY_HTTP_TOKEN` | (empty) | Use a running Leeway over Streamable HTTP |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | (empty) / `gpt-4.1-mini` | Only for the LLM agent. Never passed to the Leeway process |

## How approvals work

The agent cannot approve itself, and neither can this app.

1. A signing tool (`send_transaction`, `execute_swap`, `x402_pay`, `revoke_allowance`) always runs simulate, then policy, inside the server.
2. On `needs_approval` Leeway parks the action and returns `status: "pending_approval"` with an `approval_id`. The owner gets a Telegram message (`LEEWAY_TELEGRAM_BOT_TOKEN` + `LEEWAY_TELEGRAM_CHAT_ID`) with *Approve once*, *Approve + 1h grant* or *Deny*, or runs `npx leeway-mcp@latest approve <id>` on the Leeway machine.
3. The approval is bound to a hash of the exact parameters, works once and expires after 15 minutes. The agent checks `approval_status`, then repeats the same call with `approval_id`.
4. No MCP tool approves or creates grants.

LangChain's `HumanInTheLoopMiddleware` can pause a tool call for whoever runs the app. It is a good extra layer, but it is not the owner's approval: Leeway still parks the spend until the owner decides.

## Safety notes

- **Read-only by default.** `LEEWAY_EXECUTION=off`, and the signing tools are filtered out before the agent is built.
- **The prompt rules are advice; the server is the guard.** Limits, simulation and approvals are enforced in Leeway's code. A model that skips `policy_check` still hits them.
- **Keys stay out of the model.** The agent wallet key lives in the Leeway process. Only `LEEWAY_*` variables are passed to it, never the OpenAI key.
- **Same OS user is not isolation.** Set an owner key (`npx leeway-mcp@latest owner-key init`), and for real funds run Leeway as a separate user or container in HTTP mode. See the [threat model](../../docs/THREAT_MODEL.md).
- **Testnet first.** Signing is limited to Base Sepolia until the owner opts a mainnet in. Use no real keys or funds while you try this.
