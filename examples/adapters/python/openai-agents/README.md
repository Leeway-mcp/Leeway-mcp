# Leeway + OpenAI Agents SDK (Python), MCP only

Leeway's MCP tools become Agents SDK function tools routed through a small guard; a signing tool's `needs_approval` asks Leeway and is `True` only when Leeway parked the call, so the run ends with `result.interruptions`. `state.approve(item)` never approves the spend: the tool looks again, and sends the same call with the approval id only once the owner approved it in Leeway. Shared notes: [`../README.md`](../README.md).

| File | What it does |
|---|---|
| `agent.py` | The example: tools, the scripted model, the interruption loop, `--spend`, `--wait`, `approve` |
| `leeway_mcp.py` | The demo Leeway (state in a temp folder, demo limits), the local x402 merchant, the guard |
| `requirements.txt` | `openai-agents==0.26.2` (Python 3.10+) |

```bash
pip install -r requirements.txt
python agent.py                 # read-only: policy_check says deny ($60) and needs_approval ($0.80)
python agent.py --spend         # x402_pay: $60 refused, $0.80 parked -> result.interruptions
python agent.py --spend --wait  # then approve as the owner from another terminal (the command is printed)
```

The core of the mapping (`agent.py`):

```python
async def needs_approval(_ctx, params, call_id) -> bool:          # (run context, parsed params, tool call id)
    return (await guard.run("x402_pay", params, call_id))["status"] == "parked"   # True only when Leeway parked it

async def on_invoke(ctx: ToolContext, input_json: str) -> str:
    return (await guard.run("x402_pay", json.loads(input_json), ctx.tool_call_id))["model"]

tool = FunctionTool(name="x402_pay", description=..., params_json_schema=schema_without_ids, on_invoke_tool=on_invoke,
                    strict_json_schema=False, needs_approval=needs_approval)

result = await Runner.run(agent, task)
for item in result.interruptions:                                  # Leeway parked it: approval id in guard.parked_ids()
    state = result.to_state(); state.approve(item)                 # "look again", not the owner's approval
result = await Runner.run(agent, state)                            # pending_owner_approval until the owner decides
```

Why function tools and not `MCPServerStdio(require_approval=...)`: the local MCP server's `require_approval` callable receives `(run_context, agent, tool)`, neither the arguments nor the call id, so it cannot ask Leeway whether this call parks; it would interrupt every signing call, or none. The guard needs the call id for the idempotency key too.

With `OPENAI_API_KEY` the real model runs (`OPENAI_MODEL`, default `gpt-4.1-mini`); the key never reaches the Leeway process.
