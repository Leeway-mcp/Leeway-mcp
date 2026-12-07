"""Leeway in the OpenAI Agents SDK (Python): `pip install leeway-guard[openai-agents]`. Tested with openai-agents 0.26.2.

    from agents import Agent, Runner
    from leeway_guard import LeewayGuard
    from leeway_guard.openai_agents import leeway_function_tools, leeway_interruption

    async with LeewayGuard.connect() as guard:
        agent = Agent(name="buyer", instructions="...", tools=await leeway_function_tools(guard))
        result = await Runner.run(agent, "Buy the report at https://...")
        while result.interruptions:
            state = result.to_state()
            for item in result.interruptions:
                print(leeway_interruption(guard, item))   # approval id, reason, prompt for your approval UI
                state.approve(item)                       # "look again": only the owner's approval in Leeway lets it out
            result = await Runner.run(agent, state)

Every Leeway tool becomes a `FunctionTool` routed through the guard. A signing tool's `needs_approval` (a callable
`(run_context, params, call_id) -> bool`) sends the call to Leeway and is True only when Leeway parked it, and from then
on for that call (the SDK evaluates it again after a state is restored). Allowed or refused, there is no interruption
and the tool returns that outcome without a second call to Leeway. `state.approve(item)` never approves the spend: the
tool runs, the guard asks `approval_status` and sends the same call with the approval id only once the owner approved
(else the model is told it is still waiting). `state.reject(item)` drops the call; the parked request stays open in
Leeway until its TTL.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Sequence

from .guard import LeewayGuard
from .keys import model_schema
from .outcomes import approval_prompt, refused

__all__ = ["leeway_function_tools", "leeway_needs_approval", "leeway_interruption", "LeewayInterruption"]


@dataclass(frozen=True)
class LeewayInterruption:
    """What an Agents SDK interruption is about, for the app's approval UI."""

    tool: str
    args: dict[str, Any]
    approval_id: str
    reason: str
    expires_at: str | None
    current: str
    prompt: str


def leeway_needs_approval(guard: LeewayGuard, name: str) -> Callable[[Any, dict[str, Any], str], Awaitable[bool]]:
    """`needs_approval` for one Leeway signing tool: True only when Leeway parked this call (and from then on for it)."""

    async def needs_approval(_run_context: Any, params: dict[str, Any], call_id: str) -> bool:
        if not call_id:
            return False  # without a call id the tool asks Leeway itself and reports a parked call to the model
        rec = guard.recall(call_id)
        if rec and rec.get("parked_once"):
            return True
        o = await guard.run(name, params or {}, key=call_id)
        return o.status == "parked"

    return needs_approval


async def leeway_function_tools(guard: LeewayGuard, *, names: Sequence[str] | None = None) -> list[Any]:
    """Leeway's tools (or `names` of them) as Agents SDK `FunctionTool`s routed through `guard`."""
    from agents import FunctionTool

    out: list[Any] = []
    for t in await guard.tools():
        if names is not None and t["name"] not in names:
            continue
        name = t["name"]

        async def on_invoke_tool(ctx: Any, input_json: str, _name: str = name) -> str:
            try:
                args = json.loads(input_json) if input_json else {}
            except ValueError:
                return refused(_name, "the tool arguments are not JSON: nothing was sent").to_model()
            if not isinstance(args, dict):
                return refused(_name, "the tool arguments are not an object: nothing was sent").to_model()
            o = await guard.run(_name, args, key=getattr(ctx, "tool_call_id", None))
            return o.to_model()

        out.append(FunctionTool(
            name=name,
            description=t["description"],
            params_json_schema=model_schema(t["inputSchema"]),
            on_invoke_tool=on_invoke_tool,
            strict_json_schema=False,
            needs_approval=leeway_needs_approval(guard, name) if t["signing"] else False,
        ))
    return out


def leeway_interruption(guard: LeewayGuard, item: Any) -> LeewayInterruption | None:
    """What an interruption (`ToolApprovalItem`) is about, or None if Leeway did not park it."""
    call_id = getattr(item, "call_id", None)
    if call_id is None:
        raw = getattr(item, "raw_item", None)
        call_id = raw.get("call_id") if isinstance(raw, dict) else getattr(raw, "call_id", None)
    rec = guard.recall(call_id)
    if not rec or not rec.get("parked_once") or rec.get("parked") is None:
        return None
    p = rec["parked"]
    return LeewayInterruption(
        tool=rec["name"], args=rec.get("args") or {}, approval_id=p.approval_id or "", reason=p.reason or "",
        expires_at=p.expires_at, current=rec["outcome"].status, prompt=approval_prompt(p),
    )
