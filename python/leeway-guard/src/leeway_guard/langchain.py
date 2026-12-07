"""Leeway in LangChain / LangGraph (Python): `pip install leeway-guard[langchain]`. Tested with langchain 1.5.2,
langchain-core 1.9.2, langgraph 1.2.25.

    from langchain.agents import create_agent
    from langgraph.checkpoint.memory import InMemorySaver
    from langgraph.types import Command
    from leeway_guard import LeewayGuard
    from leeway_guard.langchain import leeway_langchain_tools

    async with LeewayGuard.connect() as guard:
        agent = create_agent(model, await leeway_langchain_tools(guard), checkpointer=InMemorySaver())
        config = {"configurable": {"thread_id": "t1"}}
        result = await agent.ainvoke({"messages": [{"role": "user", "content": "..."}]}, config)
        while result.get("__interrupt__"):
            print(result["__interrupt__"][0].value)          # Leeway's approval id, reason, description
            result = await agent.ainvoke(Command(resume={"type": "approve"}), config)

Every Leeway tool becomes a LangChain tool with Leeway's own JSON schema (without `approval_id` / `idempotency_key`)
routed through the guard; the tool call id comes from LangChain's `ToolRuntime` (injected by the agent's tool node,
hidden from the model). When Leeway parks a signing call, the tool raises LangGraph's `interrupt()` with the approval
id in the interrupt value (the documented human-in-the-loop primitive; needs a checkpointer). On resume the tool body
runs again from the top: the guard remembers the call id (and Leeway the idempotency key), so the same parked call is
asked again, never filed twice. `{"type": "approve"}` never approves the spend: the guard sends the call with the
approval id only once the OWNER approved in Leeway (else the model is told it is still waiting). Any other resume value
drops the call; the parked request stays open in Leeway until its TTL.

Why not `HumanInTheLoopMiddleware(interrupt_on={..., "when": ...})`: its `when` predicate is synchronous and runs in
`after_model`, so it cannot ask Leeway (an async MCP call) whether a call parks without blocking the event loop. The
interrupt raised from inside the tool gives the same `__interrupt__` / `Command(resume=...)` flow.
"""
from __future__ import annotations

import json
from typing import Any, Sequence

from .guard import LeewayGuard
from .keys import model_schema
from .outcomes import Outcome

__all__ = ["leeway_langchain_tools", "interrupt_value"]


def interrupt_value(o: Outcome, args: dict[str, Any]) -> dict[str, Any]:
    """The value of the interrupt raised for a parked call (JSON-serialisable, as LangGraph requires)."""
    return {
        "type": "leeway_approval",
        "action_request": {"name": o.tool, "args": args},
        "approval_id": o.approval_id,
        "reason": o.reason,
        "expires_at": o.expires_at,
        "description": (
            f"Leeway parked {o.tool} for the owner's approval (approval {o.approval_id}): {o.reason}. Approving here does not "
            "approve the spend: it lets the agent retry once the owner has approved in Leeway."
        ),
        "allowed_decisions": ["approve", "reject"],
    }


def _approved(decision: Any) -> bool:
    if decision is True:
        return True
    if isinstance(decision, dict):
        if decision.get("type") == "approve":
            return True
        ds = decision.get("decisions")
        if isinstance(ds, list) and ds and isinstance(ds[0], dict) and ds[0].get("type") == "approve":
            return True
    return False


async def leeway_langchain_tools(guard: LeewayGuard, *, names: Sequence[str] | None = None) -> list[Any]:
    """Leeway's tools (or `names` of them) as LangChain `StructuredTool`s routed through `guard`."""
    from langchain.tools import ToolRuntime
    from langchain_core.tools import StructuredTool
    from langgraph.types import interrupt

    out: list[Any] = []
    for t in await guard.tools():
        if names is not None and t["name"] not in names:
            continue
        name, signing = t["name"], t["signing"]

        def make(_name: str, _signing: bool) -> Any:
            async def run(runtime: ToolRuntime, **kwargs: Any) -> str:
                call_id = getattr(runtime, "tool_call_id", None)
                o = await guard.run(_name, kwargs, key=call_id)
                if o.status != "parked" or not _signing or not call_id:
                    return o.to_model()
                # LangGraph human-in-the-loop: the graph stops here; on resume this body runs again from the top
                decision = interrupt(interrupt_value(o, dict(kwargs)))
                if _approved(decision):
                    return (await guard.run(_name, kwargs, key=call_id)).to_model()  # look again: only the owner approves
                return json.dumps({
                    "status": "rejected_in_app", "tool": _name, "approval_id": o.approval_id,
                    "note": "The reviewer rejected the call here; nothing was signed or sent. The parked request stays open in Leeway until it expires.",
                })

            run.__annotations__["runtime"] = ToolRuntime
            return run

        out.append(StructuredTool.from_function(
            coroutine=make(name, signing), name=name, description=t["description"], args_schema=model_schema(t["inputSchema"]),
        ))
    return out
