"""Leeway in Pydantic AI: `pip install leeway-guard[pydantic-ai]`. Tested with pydantic-ai-slim 2.79.0.

    from pydantic_ai import Agent, DeferredToolRequests, DeferredToolResults, ToolDenied
    from leeway_guard import LeewayGuard
    from leeway_guard.pydantic_ai import leeway_pydantic_ai_tools, leeway_approvals

    async with LeewayGuard.connect() as guard:
        agent = Agent(model, tools=await leeway_pydantic_ai_tools(guard), output_type=[str, DeferredToolRequests])
        result = await agent.run("Buy the report at https://...")
        while isinstance(result.output, DeferredToolRequests):
            out = result.output
            for a in leeway_approvals(out):
                print(a.prompt)                       # approval id, reason: for your approval UI
            # "look again" for Leeway's parked calls only: only the owner approves the spend
            results = DeferredToolResults(approvals={a.tool_call_id: True for a in leeway_approvals(out)})
            for call in out.approvals:                # your own tools' approvals: never approved by this loop
                results.approvals.setdefault(call.tool_call_id, ToolDenied("this tool needs the app's own approval"))
            result = await agent.run(message_history=result.all_messages(), deferred_tool_results=results)

Approve only the calls `leeway_approvals()` returns. Any other deferred call belongs to your own tools
(`requires_approval=True`, your own `ApprovalRequired`) and waits for your own human: `build_results(approve_all=True)`
would run those with no human at all, and `leeway_approvals()` does not list them. Decide them in your own approval
flow (the loop above denies them); external calls (`out.calls`) need results from your own code.

Every Leeway tool becomes a Pydantic AI `Tool` (`Tool.from_schema`, Leeway's JSON schema without `approval_id` /
`idempotency_key`) routed through the guard, keyed by Pydantic AI's `ctx.tool_call_id`. The mapping:

- allowed (and every read): the tool returns Leeway's answer.
- parked (`pending_approval`): the tool raises Pydantic AI's `ApprovalRequired` with Leeway's approval id in its
  metadata, so the run ends with `DeferredToolRequests` (the documented human-in-the-loop flow; the agent's
  `output_type` must include `DeferredToolRequests`). Approving the call (`True` / `ToolApproved()`) never approves the
  spend: the tool runs again with `ctx.tool_call_approved`, the guard asks `approval_status` (read-only) and sends the
  SAME call with the approval id only once the OWNER approved it in Leeway. Until then the model is told the call is
  still waiting. `False` / `ToolDenied(...)` drops the call (Pydantic AI does not run the tool); the parked request
  stays open in Leeway until its TTL.
- refused by Leeway (and a denial by the owner, a payment that failed, a partial batch): the tool raises Pydantic AI's
  `ToolFailed`, a failed tool result the model sees and is not asked to retry.
- outcome unknown: the tool returns the outcome (the model is told Leeway may have run it). The same tool call asked
  again (a re-run of the call, or the model asking again with the same arguments within `unknown_cooldown`) goes to
  Leeway under the SAME idempotency key and gets Leeway's recorded outcome, never a second spend.
- `ToolApproved(override_args=...)` gives the approved call other arguments under the same tool call id: refused
  ("tool call id reused with other arguments; nothing was sent"), the parked call stays as it was.

Run the agent with `await agent.run(...)` in the event loop that holds the guard's connection: the guard's MCP session
belongs to the loop that opened it.

Resuming in another process (a restart between the deferral and the resume) needs a persistent store
(`LeewayGuard.connect(store=FileStore(path))`). With the default in-memory store the new process does not know the
parked call: the approved call is asked again under the same key, Leeway answers with its recorded "pending approval",
and the call stays waiting even after the owner approved (it fails closed: nothing is sent).
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Sequence

from .guard import LeewayGuard
from .keys import model_schema
from .outcomes import Outcome, approval_prompt

__all__ = ["leeway_pydantic_ai_tools", "leeway_approvals", "LeewayApproval", "approval_metadata"]

#: The key of Leeway's entry in `DeferredToolRequests.metadata[tool_call_id]`.
METADATA_KEY = "leeway"


@dataclass(frozen=True)
class LeewayApproval:
    """A deferred tool call Leeway parked, for the app's approval UI."""

    tool_call_id: str
    tool: str
    args: dict[str, Any]
    approval_id: str
    reason: str
    expires_at: str | None
    prompt: str


def approval_metadata(o: Outcome, args: dict[str, Any]) -> dict[str, Any]:
    """The metadata of the `ApprovalRequired` raised for a parked call (JSON-serialisable)."""
    return {METADATA_KEY: {
        "type": "leeway_approval", "tool": o.tool, "args": args, "approval_id": o.approval_id, "reason": o.reason,
        "expires_at": o.expires_at, "prompt": approval_prompt(o),
    }}


def leeway_approvals(requests: Any) -> list[LeewayApproval]:
    """The calls in a `DeferredToolRequests` that Leeway parked (others, from your own tools, are left out)."""
    out: list[LeewayApproval] = []
    meta = getattr(requests, "metadata", None) or {}
    for call in getattr(requests, "approvals", None) or []:
        m = (meta.get(call.tool_call_id) or {}).get(METADATA_KEY)
        if not isinstance(m, dict) or m.get("type") != "leeway_approval":
            continue
        out.append(LeewayApproval(
            tool_call_id=call.tool_call_id, tool=str(m.get("tool")), args=dict(m.get("args") or {}),
            approval_id=str(m.get("approval_id") or ""), reason=str(m.get("reason") or ""), expires_at=m.get("expires_at"),
            prompt=str(m.get("prompt") or ""),
        ))
    return out


async def leeway_pydantic_ai_tools(guard: LeewayGuard, *, names: Sequence[str] | None = None) -> list[Any]:
    """Leeway's tools (or `names` of them) as Pydantic AI `Tool`s routed through `guard`."""
    from pydantic_ai import ApprovalRequired, RunContext, Tool, ToolFailed

    def make(name: str, signing: bool) -> Any:
        # positional-only ctx: a tool argument can never collide with it
        async def run(ctx: RunContext[Any], /, **kwargs: Any) -> str:
            call_id = ctx.tool_call_id or None
            o = await guard.run(name, kwargs, key=call_id)
            if o.status == "parked" and signing and call_id and not ctx.tool_call_approved:
                # Pydantic AI's human-in-the-loop: the run ends with DeferredToolRequests; resuming it with the call
                # approved runs this tool again (same tool call id), and the guard looks again
                raise ApprovalRequired(metadata=approval_metadata(o, dict(kwargs)))
            if o.status == "refused" or (o.status == "failed" and not o.unknown):
                raise ToolFailed(o.to_model())
            return o.to_model()

        return run

    out: list[Any] = []
    for t in await guard.tools():
        if names is not None and t["name"] not in names:
            continue
        out.append(Tool.from_schema(
            make(t["name"], t["signing"]), name=t["name"], description=t["description"],
            json_schema=model_schema(t["inputSchema"]), takes_ctx=True,
        ))
    return out
