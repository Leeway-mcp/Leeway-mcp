# Leeway + Pydantic AI

Leeway's MCP tools become Pydantic AI tools routed through the [`leeway-guard`](../../../../python/leeway-guard/) package (`leeway_pydantic_ai_tools`), keyed by Pydantic AI's tool call id. A call Leeway parks raises Pydantic AI's `ApprovalRequired` with Leeway's approval id, so the run ends with `DeferredToolRequests`. Approving it with `DeferredToolResults` never approves the spend: the tool runs again, and the guard sends the same call with the approval id only once the owner approved it in Leeway. A refusal is a `ToolFailed`, a failed tool result the model sees. Shared notes: [`../README.md`](../README.md).

| File | What it does |
|---|---|
| `agent.py` | The example: the scripted `FunctionModel`, the deferred-tools loop, `--spend`, `--wait`, `approve` |
| `leeway_mcp.py` | The demo Leeway (state in a temp folder, demo limits), the local x402 merchant, the owner's CLI |
| `requirements.txt` | `pydantic-ai-slim[openai]==2.79.0` and `leeway-guard` from this repository (Python 3.11+) |

```bash
pip install -r requirements.txt
python agent.py                 # read-only: policy_check says deny and needs_approval
python agent.py --spend         # x402_pay: one refused (ToolFailed), one parked -> DeferredToolRequests
python agent.py --spend --wait  # then approve as the owner from another terminal (the command is printed)
```

The core of the mapping (`agent.py`):

```python
from pydantic_ai import Agent, DeferredToolRequests, DeferredToolResults, ToolDenied
from leeway_guard import LeewayGuard
from leeway_guard.pydantic_ai import leeway_approvals, leeway_pydantic_ai_tools

async with LeewayGuard.connect(command=cmd, env=env) as guard:
    tools = await leeway_pydantic_ai_tools(guard, names=names)
    agent = Agent(model, tools=tools, output_type=[str, DeferredToolRequests])   # a parked call ends the run here
    result = await agent.run(task)
    while isinstance(result.output, DeferredToolRequests):
        out = result.output
        for a in leeway_approvals(out):
            print(a.prompt)                                    # Leeway's approval id and reason
        results = DeferredToolResults(approvals={a.tool_call_id: True for a in leeway_approvals(out)})  # "look again"
        for call in out.approvals:                             # your own tools' approvals: never approved here
            results.approvals.setdefault(call.tool_call_id, ToolDenied("this tool needs the app's own approval"))
        result = await agent.run(message_history=result.all_messages(), deferred_tool_results=results)
```

Approve only Leeway's parked calls (`leeway_approvals()`). Any other deferred call belongs to your own tools (`requires_approval=True`, your own `ApprovalRequired`) and waits for your own human: `build_results(approve_all=True)` would run it with no human at all. Decide it in your own approval flow; the loop above denies it.

Why `ApprovalRequired` raised in the tool and not `requires_approval=True`: `requires_approval` defers every call of the tool before it runs, so the app would approve calls Leeway has not decided yet (and calls Leeway allows or refuses would wait too). Raised inside the tool, the deferral happens only when Leeway parked the call. Pydantic AI documents this conditional form (`ctx.tool_call_approved`).

Run the agent with `await agent.run(...)` in the event loop that holds the guard's connection. With `OPENAI_API_KEY` the real model runs (`openai:` + `OPENAI_MODEL`, default `gpt-4.1-mini`). The key never reaches the Leeway process.
