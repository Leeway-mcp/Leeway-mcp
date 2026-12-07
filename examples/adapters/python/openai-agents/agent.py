"""Leeway inside an OpenAI Agents SDK (Python) agent, over MCP only.

    python agent.py                 read-only (LEEWAY_EXECUTION=off): the agent checks both payments with policy_check
    python agent.py --spend         a throwaway key, a local x402 merchant: $60 refused, $0.80 parked -> an SDK interruption
    python agent.py --spend --wait  then waits while you approve as the owner from another terminal, and pays
    python agent.py approve <state folder> <approval id>      the owner's approval (Leeway's own CLI)

Without OPENAI_API_KEY a scripted model asks for the two payments in order (it shows the mapping, not intelligence);
with it, the real model runs (OPENAI_MODEL, default gpt-4.1-mini). The OpenAI key is never passed to Leeway.

The mapping (the same as leeway-mcp/adapters/openai-agents in JS): every Leeway tool becomes a function tool routed
through the guard; a signing tool's `needs_approval` sends the call to Leeway and is True only when Leeway parked it,
so the run ends with `result.interruptions`. `state.approve(item)` never approves the spend: the tool looks again and
sends the same call with the approval id only once the OWNER approved it in Leeway (approval_status, read-only).
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import time
from typing import Any

import uuid

from agents import Agent, FunctionTool, ModelResponse, Runner, Usage
from agents.mcp import MCPServerStdio
from agents.models.interface import Model
from agents.tool_context import ToolContext
from openai.types.responses import ResponseFunctionToolCall, ResponseOutputMessage, ResponseOutputText

import leeway_mcp as L


def leeway_function_tools(mcp_tools: list[Any], guard: L.LeewayGuard, names: tuple[str, ...]) -> list[FunctionTool]:
    """Leeway's MCP tools as Agents SDK function tools: the guard routes every call; signing tools get `needs_approval`."""
    out: list[FunctionTool] = []
    for t in mcp_tools:
        if t.name not in names:
            continue
        name = t.name

        async def on_invoke(ctx: ToolContext, input_json: str, _name: str = name) -> str:
            args = json.loads(input_json) if input_json else {}
            return (await guard.run(_name, args, ctx.tool_call_id))["model"]

        async def needs_approval(_ctx: Any, params: dict[str, Any], call_id: str, _name: str = name) -> bool:
            # the same answer for the same call: once Leeway parked it, it stays an approval request (the SDK asks again
            # after state restoration); otherwise the call goes to Leeway here, and the tool returns that outcome
            stripped = {k: v for k, v in (params or {}).items() if k not in ("approval_id", "idempotency_key")}
            if (_name, L.canonical(stripped)) in guard.parked:
                return True
            return (await guard.run(_name, params, call_id))["status"] == "parked"

        out.append(FunctionTool(
            name=name, description=t.description or name, params_json_schema=L.model_schema(getattr(t, "input_schema", None) or getattr(t, "inputSchema", None)),
            on_invoke_tool=on_invoke, strict_json_schema=False,
            needs_approval=needs_approval if name in L.SIGNING_TOOLS else False,
        ))
    return out


class ScriptedModel(Model):
    """No API key: asks for `calls` one by one (reading each outcome), then summarises the last outcome."""

    def __init__(self, calls: list[tuple[str, dict[str, Any]]]):
        self.calls = calls
        self.run_id = uuid.uuid4().hex[:8]  # call ids differ per run, so idempotency keys are never reused across runs

    async def get_response(self, system_instructions, input, model_settings, tools, output_schema, handoffs, tracing, *, previous_response_id=None, conversation_id=None, prompt=None) -> ModelResponse:  # noqa: ANN001
        items = input if isinstance(input, list) else []
        outputs = [i for i in items if isinstance(i, dict) and i.get("type") == "function_call_output"]
        n = len(outputs)
        if n < len(self.calls):
            name, args = self.calls[n]
            call = ResponseFunctionToolCall(type="function_call", id=f"fc_{self.run_id}_{n + 1}", call_id=f"call_{self.run_id}_{n + 1}", name=name, arguments=json.dumps(args), status="completed")
            return ModelResponse(output=[call], usage=Usage(), response_id=None)
        last = str(outputs[-1].get("output", "")) if outputs else ""
        text = f"Done. Leeway's last answer: {last[:300]}"
        msg = ResponseOutputMessage(id="msg_1", type="message", role="assistant", status="completed", content=[ResponseOutputText(type="output_text", text=text, annotations=[])])
        return ModelResponse(output=[msg], usage=Usage(), response_id=None)

    async def stream_response(self, *a, **k):  # noqa: ANN001, ANN002, ANN003
        raise NotImplementedError("the scripted model does not stream")


def print_run(result: Any, since: int = 0) -> int:
    """Prints the tool calls and Leeway's answers; a resumed result repeats earlier items, so print from `since`."""
    items = list(result.new_items)
    for item in items[since:]:
        if item.type == "tool_call_item":
            print(f"-> {item.raw_item.name} {item.raw_item.arguments}")
        elif item.type == "tool_call_output_item":
            L.show("<- Leeway", item.output)
    return len(items)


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
    async with MCPServerStdio(name="leeway", params={"command": cmd[0], "args": cmd[1:], "env": env}, cache_tools_list=True, client_session_timeout_seconds=120) as server:
        mcp_tools = await server.list_tools()
        # the server's own schemas: the guard sends idempotency_key only where a tool lists it (Leeway 1.0.1+)
        guard = L.LeewayGuard(lambda name, args: server.call_tool(name, args), schemas={t.name: getattr(t, "inputSchema", None) or getattr(t, "input_schema", None) for t in mcp_tools})
        names = L.READ_TOOLS + (L.SIGNING_TOOLS if spend else ())
        tools = leeway_function_tools(mcp_tools, guard, names)
        print(f"{len(mcp_tools)} Leeway tools; the agent gets {len(tools)}: {', '.join(t.name for t in tools)}"
              + ("" if spend else f"\n(read-only: the signing tools {', '.join(L.SIGNING_TOOLS)} are not offered; --spend offers them)") + "\n")
        if spend:
            task = L.TASK_TEMPLATE.format(base=base)
            script = [("x402_pay", {"url": f"{base}/dataset"}), ("x402_pay", {"url": f"{base}/report"})]
        else:
            task = "Check with policy_check whether paying $60 to data.example for a dataset and $0.80 to data.example for a report would pass. Do not pay."
            script = [("policy_check", {"value_usd": 60, "merchant": "data.example"}), ("policy_check", {"value_usd": 0.8, "merchant": "data.example"})]
        model: Any = os.environ.get("OPENAI_MODEL", "gpt-4.1-mini") if os.environ.get("OPENAI_API_KEY") else ScriptedModel(script)
        if not os.environ.get("OPENAI_API_KEY"):
            print("OPENAI_API_KEY not set: a scripted model asks for the calls in order.\n")
        agent = Agent(name="Leeway guarded buyer", instructions=L.SYSTEM, model=model, tools=tools)

        result = await Runner.run(agent, task, max_turns=8)
        seen = print_run(result)
        while result.interruptions:
            for item in result.interruptions:
                ids = guard.parked_ids()
                print(f"Agents SDK interruption: {item.tool_name} {item.arguments}\n  Leeway parked it: approval {ids[-1] if ids else '?'}. Approving here only lets the agent look again; the owner approves in Leeway:\n  {L.approve_command(state, ids[-1]) if ids else ''}\n")
            run_state = result.to_state()
            for item in result.interruptions:
                run_state.approve(item)  # the app's approval: "look again", never the owner's approval
            result = await Runner.run(agent, run_state)
            seen = print_run(result, seen)
        print(f"Agent: {result.final_output}\n")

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
                model2: Any = model if os.environ.get("OPENAI_API_KEY") else ScriptedModel(script)
                agent2 = Agent(name="Leeway guarded buyer", instructions=L.SYSTEM, model=model2, tools=tools)
                result = await Runner.run(agent2, task, max_turns=8)
                seen = print_run(result)
                # the call Leeway parked is an approval request again; the app approves, the tool looks again, and
                # this time the owner has approved, so the guard sends it with the approval id
                for _ in range(3):
                    if not result.interruptions:
                        break
                    run_state = result.to_state()
                    for item in result.interruptions:
                        run_state.approve(item)
                    result = await Runner.run(agent2, run_state)
                    seen = print_run(result, seen)
                print(f"Agent: {result.final_output}\n")
    if merchant:
        merchant.shutdown()


if __name__ == "__main__":
    asyncio.run(main())
