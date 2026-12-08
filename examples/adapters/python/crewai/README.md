# Leeway + CrewAI

Leeway's MCP tools become CrewAI `BaseTool`s routed through the [`leeway-guard`](../../../../python/leeway-guard/) package (`leeway_crewai_tools`), with Leeway's own JSON schemas and CrewAI's tool cache turned off. Shared notes: [`../README.md`](../README.md).

**CrewAI has no interrupt for a tool call, and this example does not fake one.** CrewAI 1.15.50 cannot pause a crew in the middle of a tool call and resume it later. `Task(human_input=True)` asks for feedback on a task's final answer in the terminal. A tool hook can block a call or ask in the terminal. `@human_feedback` and the enterprise webhooks pause after a flow method or a task. The experimental conversational `Agent(tools_requiring_approval=...)` pauses every call of a listed tool before it runs, so Leeway would not have decided yet. So the mapping is:

- A call Leeway parks comes back to the agent as a structured `pending_owner_approval` result: the approval id, the reason, "nothing was signed or sent, only the owner can approve", and what to do next. The crew goes on.
- After the run, `leeway_crewai_parked(guard)` lists what waits for the owner. The app polls `approval_status` (`guard.wait_for_approval`, read-only) and kicks the crew off again once the owner approved. The same call (same tool and arguments) waits on that same approval instead of filing a second request, and the guard sends it with the approval id, once.
- `leeway_crewai_tools(guard, wait_for_owner=60)` makes a parked tool call poll for the owner for up to 60 seconds instead, blocking that call the way CrewAI's own human input blocks.
- A refusal is CrewAI's `ToolFailure`, a tool error the agent sees, recorded on the task's `tool_failures`.

| File | What it does |
|---|---|
| `agent.py` | The example: the scripted LLM, a printing after-tool-call hook, the re-kickoff after the owner's approval, `--spend`, `--wait`, `approve` |
| `leeway_mcp.py` | The demo Leeway (state in a temp folder, demo limits), the local x402 merchant, the owner's CLI |
| `requirements.txt` | `crewai==1.15.50` and `leeway-guard` from this repository (Python 3.10 to 3.13). Use its own venv: CrewAI needs `openai<3`, the OpenAI Agents SDK example `openai>=3` |

```bash
pip install -r requirements.txt
python agent.py                 # read-only: policy_check says deny and needs_approval
python agent.py --spend         # x402_pay: one refused (ToolFailure), one parked -> pending_owner_approval
python agent.py --spend --wait  # then approve as the owner from another terminal; the crew runs again and pays once
```

The core of the mapping (`agent.py`):

```python
from leeway_guard import LeewayGuard
from leeway_guard.crewai import leeway_crewai_parked, leeway_crewai_tools

async with LeewayGuard.connect(command=cmd, env=env) as guard:
    tools = await leeway_crewai_tools(guard, names=names)
    await crew_with(tools).kickoff_async()            # CrewAI runs the tools in a worker thread; the guard's loop stays free
    for p in leeway_crewai_parked(guard):             # still waiting for the owner
        if await guard.wait_for_approval(p.approval_id, timeout=900) == "approved":
            await crew_with(tools).kickoff_async()    # the same call: sent once, with the owner's approval
```

The tool call id: CrewAI does not give a tool its call id. The guard's key for a call is the kickoff's execution id, the current task id, the calling agent, the tool and its canonical arguments. So the same call asked again by the same agent in one task of one kickoff is answered from the guard's record (marked `"replayed": true`: nothing new was sent), and another task, agent or kickoff is a new call (except that a call identical to a parked one waits on that approval). Crews inside one Flow share its execution id; their tasks keep them apart. A crashed kickoff run again is a new call: pass `call_id=` built from a durable job id when a re-run must not pay twice.

The example sets `CREWAI_TRACING_ENABLED=false`, `CREWAI_DISABLE_TELEMETRY=true` and `OTEL_SDK_DISABLED=true` unless you set them. With `OPENAI_API_KEY` the real model runs (`OPENAI_MODEL`, default `gpt-4.1-mini`). The key never reaches the Leeway process.
