"""Leeway inside a LangChain (Python) agent, over MCP.

    python agent.py                 read-only (LEEWAY_EXECUTION=off): the agent checks both payments with policy_check
    python agent.py --spend         a throwaway key, a local x402 merchant: $60 refused, $0.80 parked -> a LangGraph interrupt
    python agent.py --spend --wait  then waits while you approve as the owner from another terminal, and pays
    python agent.py approve <state folder> <approval id>      the owner's approval (Leeway's own CLI)

Without OPENAI_API_KEY a scripted model asks for the two payments in order (it shows the mapping, not intelligence);
with it, the real model runs (OPENAI_MODEL, default gpt-4.1-mini). The OpenAI key is never passed to Leeway.

The mapping comes from the leeway-guard package (`leeway_guard.langchain`): every Leeway tool becomes a LangChain tool
with Leeway's own schema, and a call Leeway parks raises LangGraph's own `interrupt()` from inside the tool (the
documented human-in-the-loop primitive), with Leeway's approval id in the interrupt value. Resuming with
{"type": "approve"} never approves the spend: the tool body runs again from the top (LangGraph re-executes the node),
the guard remembers the call id (and Leeway the idempotency key), so the SAME parked call is asked again, and the call
is sent with the approval id only once the OWNER approved it in Leeway.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import time
import uuid
from typing import Any

from langchain.agents import create_agent
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command

from leeway_guard import SIGNING_TOOLS, LeewayGuard
from leeway_guard.langchain import leeway_langchain_tools

import leeway_mcp as L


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


async def run_agent(agent: Any, task: str, thread: str, state: str) -> str | None:
    """Runs until no interrupt is left; returns the last approval id Leeway parked, if any."""
    config = {"configurable": {"thread_id": thread}}
    result = await agent.ainvoke({"messages": [{"role": "user", "content": task}]}, config)
    seen = print_messages(result)
    parked_id = None
    while result.get("__interrupt__"):
        for intr in result["__interrupt__"]:
            v = intr.value
            parked_id = v["approval_id"]
            print(f"LangGraph interrupt: {v['action_request']['name']} {json.dumps(v['action_request']['args'])}\n  {v['description']}\n  {L.approve_command(state, v['approval_id'])}\n")
        # the app approves: "look again", never the owner's approval
        result = await agent.ainvoke(Command(resume={"type": "approve"}), config)
        seen = print_messages(result, seen)
    return parked_id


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
    async with LeewayGuard.connect(command=cmd, env=env) as guard:
        offered = await guard.tools()
        names = L.READ_TOOLS + (SIGNING_TOOLS if spend else ())
        tools = await leeway_langchain_tools(guard, names=names)
        print(f"{len(offered)} Leeway tools; the agent gets {len(tools)}: {', '.join(t.name for t in tools)}"
              + ("" if spend else f"\n(read-only: the signing tools {', '.join(SIGNING_TOOLS)} are not offered; --spend offers them)") + "\n")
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
        parked_id = await run_agent(agent, task, "demo-1", state)

        if spend and wait and parked_id:
            print(f"Waiting up to 15 minutes for the owner. In another terminal, in this folder:\n  {L.approve_command(state, parked_id)}\n")
            deadline = time.time() + 15 * 60
            st = await guard.status(parked_id)
            while st in ("pending", "unknown") and time.time() < deadline:
                await asyncio.sleep(3)
                st = await guard.status(parked_id)
            print(f"Leeway says approval {parked_id} is {st}.\n")
            if st == "approved":
                # the model asks again (new tool calls): the guard resumes the parked call with its approval id, once
                agent2 = create_agent(make_model(), tools, system_prompt=L.SYSTEM, checkpointer=InMemorySaver())
                await run_agent(agent2, task, "demo-2", state)
    if merchant:
        merchant.shutdown()


if __name__ == "__main__":
    asyncio.run(main())
