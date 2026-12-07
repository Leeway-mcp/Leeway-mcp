# Leeway + LangChain (Python)

Leeway's tools become LangChain tools routed through the [`leeway-guard`](../../../../python/leeway-guard/) package (`leeway_langchain_tools`), with Leeway's own JSON schemas. A call Leeway parks raises LangGraph's `interrupt()` from inside the tool, with Leeway's approval id in the interrupt value. Resuming with `{"type": "approve"}` never approves the spend. The tool body runs again, the guard remembers the call id (and Leeway the idempotency key), so the same parked call is asked again. The call is sent with the approval id only once the owner approved it in Leeway. Shared notes: [`../README.md`](../README.md).

| File | What it does |
|---|---|
| `agent.py` | The example: the scripted model, the interrupt loop, `--spend`, `--wait`, `approve` |
| `leeway_mcp.py` | The demo Leeway (state in a temp folder, demo limits), the local x402 merchant, the owner's CLI |
| `requirements.txt` | `langchain==1.5.2`, `langchain-openai==1.8.7` and `leeway-guard` from this repository (Python 3.11+) |

```bash
pip install -r requirements.txt
python agent.py                 # read-only: policy_check says deny and needs_approval
python agent.py --spend         # x402_pay: one refused, one parked -> __interrupt__
python agent.py --spend --wait  # then approve as the owner from another terminal (the command is printed)
```

The core of the mapping (`agent.py`):

```python
from leeway_guard import LeewayGuard
from leeway_guard.langchain import leeway_langchain_tools

async with LeewayGuard.connect(command=cmd, env=env) as guard:
    tools = await leeway_langchain_tools(guard, names=names)   # the call id comes from ToolRuntime, hidden from the model
    agent = create_agent(model, tools, system_prompt=..., checkpointer=InMemorySaver())
    result = await agent.ainvoke({"messages": [...]}, config)  # config = {"configurable": {"thread_id": ...}}
    while result.get("__interrupt__"):
        print(result["__interrupt__"][0].value["description"])  # Leeway's approval id and reason
        result = await agent.ainvoke(Command(resume={"type": "approve"}), config)
```

Why `interrupt()` in the tool and not `HumanInTheLoopMiddleware`: the middleware decides **before** the tool runs, and its `when` predicate is synchronous (`Callable[[ToolCallRequest], bool]`), so it cannot ask Leeway whether this call parks. Inside the tool, Leeway has already decided. A checkpointer and a `thread_id` are required for interrupts.

With `OPENAI_API_KEY` the real model runs (`openai:` + `OPENAI_MODEL`, default `gpt-4.1-mini`). The key never reaches the Leeway process.
