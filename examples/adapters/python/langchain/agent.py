"""Leeway inside a LangChain (Python) agent, over MCP only.

    python agent.py                 read-only (LEEWAY_EXECUTION=off): the agent checks both payments with policy_check
    python agent.py --spend         a throwaway key, a local x402 merchant: $60 refused, $0.80 parked -> a LangGraph interrupt
    python agent.py --spend --wait  then waits while you approve as the owner from another terminal, and pays
    python agent.py approve <state folder> <approval id>      the owner's approval (Leeway's own CLI)

Without OPENAI_API_KEY a scripted model asks for the two payments in order (it shows the mapping, not intelligence);
with it, the real model runs (OPENAI_MODEL, default gpt-4.1-mini). The OpenAI key is never passed to Leeway.

The mapping: Leeway's tools come from `langchain.mcp.MCPAdapter`; the signing tools are wrapped so that a call Leeway
parks raises LangGraph's own `interrupt()` from inside the tool (the documented human-in-the-loop primitive), with
Leeway's approval id in the interrupt value. Resuming with {"type": "approve"} never approves the spend: the tool body
runs again from the top (LangGraph re-executes the node), its idempotency key makes Leeway answer with the SAME parked
call, and the guard sends the call with the approval id only once the OWNER approved it in Leeway.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import time
import uuid
import warnings
from typing import Annotated, Any

from langchain_core._api import LangChainBetaWarning

warnings.filterwarnings("ignore", category=LangChainBetaWarning)  # langchain.mcp is marked beta
from langchain.agents import create_agent  # noqa: E402
from langchain.mcp import MCPAdapter  # noqa: E402
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel  # noqa: E402
from langchain_core.messages import AIMessage  # noqa: E402
from langchain_core.tools import InjectedToolCallId, StructuredTool  # noqa: E402
from langgraph.checkpoint.memory import InMemorySaver  # noqa: E402
from langgraph.types import Command, interrupt  # noqa: E402
from pydantic import Field, create_model  # noqa: E402

import leeway_mcp as L  # noqa: E402

JSON_TYPES = {"string": str, "number": float, "integer": int, "boolean": bool, "array": list, "object": dict}


def json_schema_of(tool: Any) -> dict[str, Any]:
    s = tool.args_schema
    if isinstance(s, dict):
        return s
    if s is not None and hasattr(s, "model_json_schema"):
        return s.model_json_schema()
    return {"type": "object", "properties": tool.args}


def args_model(name: str, schema: dict[str, Any]) -> type:
    """A pydantic model from the tool's JSON schema (approval_id / idempotency_key removed) plus the injected tool call id."""
    fields: dict[str, Any] = {}
    required = set(schema.get("required") or [])
    for k, p in (schema.get("properties") or {}).items():
        t: Any = JSON_TYPES.get(p.get("type"), Any)
        fields[k] = (t, Field(..., description=p.get("description"))) if k in required else (t | None, Field(None, description=p.get("description")))
    fields["tool_call_id"] = (Annotated[str, InjectedToolCallId], Field())
    return create_model(f"{name}_args", **fields)


def leeway_langchain_tools(mcp_tools: list[Any], guard: L.LeewayGuard, names: tuple[str, ...]) -> list[StructuredTool]:
    """Leeway's MCP tools, routed through the guard; a parked signing call pauses the graph with interrupt()."""
    out: list[StructuredTool] = []
    for t in mcp_tools:
        if t.name not in names:
            continue
        name = t.name

        async def run(tool_call_id: str, _name: str = name, **kwargs: Any) -> str:
            args = {k: v for k, v in kwargs.items() if v is not None}
            o = await guard.run(_name, args, tool_call_id)
            if o["status"] != "parked":
                return o["model"]
            # LangGraph human-in-the-loop: the graph stops here. On resume this body runs again from the top; the call
            # carries the same idempotency key, so Leeway answers with the same parked call (no second owner request)
            decision = interrupt({
                "action_request": {"name": _name, "args": args}, "approval_id": o["approval_id"], "reason": o["reason"],
                "description": f"Leeway parked {_name} for the owner's approval (approval {o['approval_id']}): {o['reason']}. Approving here does not approve the spend: it lets the agent retry once the owner has approved in Leeway.",
                "allowed_decisions": ["approve", "reject"],
            })
            if isinstance(decision, dict) and decision.get("type") == "approve":
                return (await guard.run(_name, args, tool_call_id))["model"]  # look again: only the owner's approval lets it out
            return json.dumps({"status": "rejected_in_app", "tool": _name, "approval_id": o["approval_id"], "note": "the reviewer rejected the call here; nothing was sent. The parked request stays open in Leeway until it expires."})

        out.append(StructuredTool.from_function(coroutine=run, name=name, description=t.description or name, args_schema=args_model(name, L.model_schema(json_schema_of(t)))))
    return out


class ScriptedChat(GenericFakeChatModel):
    """No API key: replays the scripted messages (tool calls, then a summary). bind_tools is a no-op."""

    def bind_tools(self, tools: Any, **kwargs: Any) -> "ScriptedChat":  # noqa: ARG002
        return self


def scripted(calls: list[tuple[str, dict[str, Any]]]) -> ScriptedChat:
    run_id = uuid.uuid4().hex[:8]  # call ids differ per run, so idempotency keys are never reused across runs
    msgs = [AIMessage(content="", tool_calls=[{"name": n, "args": a, "id": f"call_{run_id}_{i + 1}", "type": "tool_call"}]) for i, (n, a) in enumerate(calls)]
    msgs.append(AIMessage(content="Done: see Leeway's answers above."))
    return ScriptedChat(messages=iter(msgs))


def print_messages(result: dict[str, Any], since: int = 0) -> int:
    msgs = result.get("messages", [])
    for m in msgs[since:]:
        for c in getattr(m, "tool_calls", None) or []:
            print(f"-> {c['name']} {json.dumps(c['args'])}")
        if getattr(m, "type", "") == "tool":
            L.show("<- Leeway", m.content if isinstance(m.content, str) else json.dumps(m.content))
        elif getattr(m, "type", "") == "ai" and m.content:
            print(f"Agent: {m.content}\n")
    return len(msgs)


async def run_agent(agent: Any, task: str, thread: str, state: str, guard: L.LeewayGuard) -> None:
    config = {"configurable": {"thread_id": thread}}
    result = await agent.ainvoke({"messages": [{"role": "user", "content": task}]}, config)
    seen = print_messages(result)
    while result.get("__interrupt__"):
        for intr in result["__interrupt__"]:
            v = intr.value
            print(f"LangGraph interrupt: {v['action_request']['name']} {json.dumps(v['action_request']['args'])}\n  {v['description']}\n  {L.approve_command(state, v['approval_id'])}\n")
        # the app approves: "look again", never the owner's approval
        result = await agent.ainvoke(Command(resume={"type": "approve"}), config)
        seen = print_messages(result, seen)


async def main() -> None:
    if len(sys.argv) >= 4 and sys.argv[1] == "approve":
        sys.exit(L.approve_cli(sys.argv[2], sys.argv[3]))
    spend, wait = L.execution_on(), "--wait" in sys.argv
    state = L.new_state()
    key = L.throwaway_key() if spend else None
    merchant, base = L.start_merchant() if spend else (None, None)
    env = L.demo_env(state, spend, key)
    cmd = L.server_command()
    print(f"Leeway demo: state in {state}, server `{' '.join(cmd)}`, execution {env['LEEWAY_EXECUTION']}, limits ${env['LEEWAY_PER_TX_LIMIT_USD']} per tx, ${env['LEEWAY_HARD_CAP_USD']} hard cap"
          + (f", x402 merchant {base}" if base else "") + "\n")
    async with MCPAdapter({"mcpServers": {"leeway": {"command": cmd[0], "args": cmd[1:], "env": env}}}) as adapter:
        mcp_tools = await adapter.list_tools()
        by_name = {t.name: t for t in mcp_tools}
        # the server's own schemas: the guard sends idempotency_key only where a tool lists it (Leeway 1.0.1+)
        guard = L.LeewayGuard(lambda name, args: by_name[name].ainvoke(args), schemas={t.name: json_schema_of(t) for t in mcp_tools})
        names = L.READ_TOOLS + (L.SIGNING_TOOLS if spend else ())
        tools = leeway_langchain_tools(mcp_tools, guard, names)
        print(f"{len(mcp_tools)} Leeway tools; the agent gets {len(tools)}: {', '.join(t.name for t in tools)}"
              + ("" if spend else f"\n(read-only: the signing tools {', '.join(L.SIGNING_TOOLS)} are not offered; --spend offers them)") + "\n")
        if spend:
            task = L.TASK_TEMPLATE.format(base=base)
            script = [("x402_pay", {"url": f"{base}/dataset"}), ("x402_pay", {"url": f"{base}/report"})]
        else:
            task = "Check with policy_check whether paying $60 to data.example for a dataset and $0.80 to data.example for a report would pass. Do not pay."
            script = [("policy_check", {"value_usd": 60, "merchant": "data.example"}), ("policy_check", {"value_usd": 0.8, "merchant": "data.example"})]
        real = bool(os.environ.get("OPENAI_API_KEY"))
        if not real:
            print("OPENAI_API_KEY not set: a scripted model asks for the calls in order.\n")
        make_model = (lambda: "openai:" + os.environ.get("OPENAI_MODEL", "gpt-4.1-mini")) if real else (lambda: scripted(script))
        agent = create_agent(make_model(), tools, system_prompt=L.SYSTEM, checkpointer=InMemorySaver())
        await run_agent(agent, task, "demo-1", state, guard)

        if spend and wait and guard.parked_ids():
            approval_id = guard.parked_ids()[-1]
            print(f"Waiting up to 15 minutes for the owner. In another terminal, in this folder:\n  {L.approve_command(state, approval_id)}\n")
            deadline = time.time() + 15 * 60
            st = await guard.status(approval_id)
            while st in ("pending", "unknown") and time.time() < deadline:
                await asyncio.sleep(3)
                st = await guard.status(approval_id)
            print(f"Leeway says approval {approval_id} is {st}.\n")
            if st == "approved":
                agent2 = create_agent(make_model(), tools, system_prompt=L.SYSTEM, checkpointer=InMemorySaver())
                await run_agent(agent2, task, "demo-2", state, guard)
    if merchant:
        merchant.shutdown()


if __name__ == "__main__":
    asyncio.run(main())
