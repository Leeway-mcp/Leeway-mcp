# Leeway + OpenAI Agents SDK (Python)

Leeway's MCP tools become Agents SDK function tools routed through the [`leeway-guard`](../../../../python/leeway-guard/) package. A signing tool's `needs_approval` asks Leeway and is `True` only when Leeway parked the call, so the run ends with `result.interruptions`. `state.approve(item)` never approves the spend: the tool looks again, and sends the same call with the approval id only once the owner approved it in Leeway. Shared notes: [`../README.md`](../README.md).

| File | What it does |
|---|---|
| `agent.py` | The example: the scripted model, the interruption loop, `--spend`, `--wait`, `approve` |
| `leeway_mcp.py` | The demo Leeway (state in a temp folder, demo limits), the local x402 merchant, the owner's CLI |
| `requirements.txt` | `openai-agents==0.26.2` and `leeway-guard` from this repository (Python 3.10+) |

```bash
pip install -r requirements.txt
python agent.py                 # read-only: policy_check says deny and needs_approval
python agent.py --spend         # x402_pay: one refused, one parked -> result.interruptions
python agent.py --spend --wait  # then approve as the owner from another terminal (the command is printed)
```

The core of the mapping (`agent.py`):

```python
from leeway_guard import LeewayGuard
from leeway_guard.openai_agents import leeway_function_tools, leeway_interruption

async with LeewayGuard.connect(command=cmd, env=env) as guard:
    agent = Agent(name="buyer", instructions=..., tools=await leeway_function_tools(guard, names=names))
    result = await Runner.run(agent, task)
    while result.interruptions:                           # Leeway parked it
        state = result.to_state()
        for item in result.interruptions:
            print(leeway_interruption(guard, item).prompt)  # approval id and reason for the approval UI
            state.approve(item)                           # "look again", not the owner's approval
        result = await Runner.run(agent, state)           # pending_owner_approval until the owner decides
```

Why function tools and not `MCPServerStdio(require_approval=...)`: the local MCP server's `require_approval` callable receives `(run_context, agent, tool)`, not the arguments or the call id. So it cannot ask Leeway whether this call parks, and it would interrupt every signing call or none. The guard also needs the call id for the idempotency key.

With `OPENAI_API_KEY` the real model runs (`OPENAI_MODEL`, default `gpt-4.1-mini`). The key never reaches the Leeway process.
