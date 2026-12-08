"""Leeway inside a Pydantic AI agent, over MCP.

    python agent.py                 read-only (LEEWAY_EXECUTION=off): the agent checks both payments with policy_check
    python agent.py --spend         a throwaway key, a local x402 merchant: $60 refused (a tool error the model sees),
                                    $0.80 parked -> DeferredToolRequests (Pydantic AI's human-in-the-loop)
    python agent.py --spend --wait  then waits while you approve as the owner from another terminal, and pays
    python agent.py approve <state folder> <approval id>      the owner's approval (Leeway's own CLI)

Without OPENAI_API_KEY a scripted model asks for the two payments in order (it shows the mapping, not intelligence);
with it, the real model runs (OPENAI_MODEL, default gpt-4.1-mini). The OpenAI key is never passed to Leeway.

The mapping comes from the leeway-guard package (`leeway_guard.pydantic_ai`): every Leeway tool becomes a Pydantic AI
tool routed through the guard, keyed by Pydantic AI's tool call id. A call Leeway parks raises `ApprovalRequired` with
Leeway's approval id, so the run ends with `DeferredToolRequests`. Approving it (`DeferredToolResults`) never approves
the spend: the tool runs again, and the guard sends the same call with the approval id only once the OWNER approved it
in Leeway (approval_status, read-only). A refusal is a `ToolFailed`: a failed tool result the model sees.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import time
import uuid
from typing import Any

os.environ.setdefault("PYDANTIC_AI_NO_BANNER", "1")

from pydantic_ai import Agent, DeferredToolRequests, DeferredToolResults, ToolDenied
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import AgentInfo, FunctionModel

from leeway_guard import SIGNING_TOOLS, LeewayGuard
from leeway_guard.pydantic_ai import leeway_approvals, leeway_pydantic_ai_tools

import leeway_mcp as L


def scripted(calls: list[tuple[str, dict[str, Any]]]) -> FunctionModel:
    """No API key: asks for `calls` one by one (reading each result), then summarises."""
    run_id = uuid.uuid4().hex[:8]  # call ids differ per run, so idempotency keys are never reused across runs

    def fn(messages: list[Any], info: AgentInfo) -> ModelResponse:  # noqa: ARG001
        n = sum(1 for m in messages for p in getattr(m, "parts", []) if isinstance(p, ToolReturnPart))
        if n < len(calls):
            name, args = calls[n]
            return ModelResponse(parts=[ToolCallPart(name, args, tool_call_id=f"call_{run_id}_{n + 1}")])
        return ModelResponse(parts=[TextPart("Done: see Leeway's answers above.")])

    return FunctionModel(fn)


def print_new(result: Any, since: int = 0) -> int:
    """Prints the tool calls and Leeway's answers from message `since` on; returns the message count."""
    msgs = result.all_messages()
    for m in msgs[since:]:
        for p in getattr(m, "parts", []):
            if isinstance(p, ToolCallPart):
                print(f"-> {p.tool_name} {json.dumps(p.args_as_dict())}")
            elif isinstance(p, ToolReturnPart):
                label = "<- Leeway (a tool error the model sees)" if p.outcome == "failed" else "<- Leeway"
                L.show(label, p.content if isinstance(p.content, str) else json.dumps(p.content))
    return len(msgs)


async def run_agent(agent: Agent, task: str, state: str) -> str | None:
    """Runs until no deferred call is left; returns the last approval id Leeway parked, if any."""
    result = await agent.run(task)
    seen = print_new(result)
    parked_id = None
    while isinstance(result.output, DeferredToolRequests):
        out = result.output
        for a in leeway_approvals(out):
            parked_id = a.approval_id
            print(f"Pydantic AI deferred tool call: {a.tool} {json.dumps(a.args)}\n  {a.prompt}\n  {L.approve_command(state, a.approval_id)}\n")
        # the app approves Leeway's parked calls only: "look again", never the owner's approval
        results = DeferredToolResults(approvals={a.tool_call_id: True for a in leeway_approvals(out)})
        # any other deferred call is one of the app's own tools (requires_approval=True, its own ApprovalRequired): it
        # waits for the app's own human, so this loop never approves it (approve_all=True would run it unreviewed)
        for call in out.approvals:
            if call.tool_call_id not in results.approvals:
                print(f"Not a Leeway call, denied here (it needs the app's own approval): {call.tool_name}\n")
                results.approvals[call.tool_call_id] = ToolDenied("this tool needs the app's own approval")
        result = await agent.run(message_history=result.all_messages(), deferred_tool_results=results)
        seen = print_new(result, seen)
    print(f"Agent: {result.output}\n")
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
        tools = await leeway_pydantic_ai_tools(guard, names=names)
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
        make_model: Any = (lambda: "openai:" + os.environ.get("OPENAI_MODEL", "gpt-4.1-mini")) if real else (lambda: scripted(script))

        def make_agent() -> Agent:
            # output_type includes DeferredToolRequests: a parked call ends the run there (Pydantic AI's documented flow)
            return Agent(make_model(), instructions=L.SYSTEM, tools=tools, output_type=[str, DeferredToolRequests])

        parked_id = await run_agent(make_agent(), task, state)

        if spend and wait and parked_id:
            print(f"Waiting up to 15 minutes for the owner. In another terminal, in this folder:\n  {L.approve_command(state, parked_id)}\n")
            deadline = time.time() + 15 * 60
            st = await guard.status(parked_id)
            while st in ("pending", "unknown") and time.time() < deadline:
                await asyncio.sleep(3)
                st = await guard.status(parked_id)
            print(f"Leeway says approval {parked_id} is {st}.\n")
            if st == "approved":
                # the model asks again (new tool calls): the guard finds the parked call; the owner has approved it, so
                # the guard sends it with the approval id, once (no second request to the owner, no second deferral)
                await run_agent(make_agent(), task, state)
    if merchant:
        merchant.shutdown()


if __name__ == "__main__":
    asyncio.run(main())
