# Leeway + LangChain (Python), MCP only

Leeway's tools come from `langchain.mcp.MCPAdapter` (`langchain[mcp]`); the signing tools are wrapped so that a call Leeway parks raises LangGraph's `interrupt()` from inside the tool, with Leeway's approval id in the interrupt value. Resuming with `{"type": "approve"}` never approves the spend: the tool body runs again, its idempotency key makes Leeway answer with the same parked call, and the guard sends the call with the approval id only once the owner approved it in Leeway. Shared notes: [`../README.md`](../README.md).

| File | What it does |
|---|---|
| `agent.py` | The example: wrapped tools, the scripted model, the interrupt loop, `--spend`, `--wait`, `approve` |
| `leeway_mcp.py` | The demo Leeway (state in a temp folder, demo limits), the local x402 merchant, the guard |
| `requirements.txt` | `langchain[mcp]==1.5.2`, `langchain-openai==1.8.7` (Python 3.11+) |

```bash
pip install -r requirements.txt
python agent.py                 # read-only: policy_check says deny ($60) and needs_approval ($0.80)
python agent.py --spend         # x402_pay: $60 refused, $0.80 parked -> __interrupt__
python agent.py --spend --wait  # then approve as the owner from another terminal (the command is printed)
```

The core of the mapping (`agent.py`):

```python
async def run(tool_call_id: Annotated[str, InjectedToolCallId], **kwargs) -> str:
    o = await guard.run("x402_pay", kwargs, tool_call_id)
    if o["status"] != "parked":
        return o["model"]
    decision = interrupt({"action_request": {"name": "x402_pay", "args": kwargs}, "approval_id": o["approval_id"], ...})
    if decision.get("type") == "approve":
        return (await guard.run("x402_pay", kwargs, tool_call_id))["model"]   # look again: only the owner's approval lets it out
    return json.dumps({"status": "rejected_in_app", ...})

agent = create_agent(model, tools, system_prompt=..., checkpointer=InMemorySaver())
result = await agent.ainvoke({"messages": [...]}, config)        # config = {"configurable": {"thread_id": ...}}
while result.get("__interrupt__"):
    result = await agent.ainvoke(Command(resume={"type": "approve"}), config)
```

Why `interrupt()` in the tool and not `HumanInTheLoopMiddleware`: the middleware decides **before** the tool runs, and its `when` predicate is synchronous (`Callable[[ToolCallRequest], bool]`), so it cannot ask Leeway whether this call parks. Inside the tool, Leeway has already decided. On resume LangGraph re-executes the tool from the start: the call carries the same idempotency key (derived from the tool call id), so Leeway returns the same parked call instead of filing a second request with the owner. A checkpointer and a `thread_id` are required for interrupts.

With `OPENAI_API_KEY` the real model runs (`openai:` + `OPENAI_MODEL`, default `gpt-4.1-mini`); the key never reaches the Leeway process.
