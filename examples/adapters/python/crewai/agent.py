"""Leeway inside a CrewAI crew, over MCP.

    python agent.py                 read-only (LEEWAY_EXECUTION=off): the agent checks both payments with policy_check
    python agent.py --spend         a throwaway key, a local x402 merchant: $60 refused (a ToolFailure the agent sees),
                                    $0.80 parked -> a "pending_owner_approval" result (CrewAI has no tool-call interrupt)
    python agent.py --spend --wait  then waits while you approve as the owner from another terminal, and kicks the crew
                                    off again: the same call is sent once, with the owner's approval
    python agent.py approve <state folder> <approval id>      the owner's approval (Leeway's own CLI)

Without OPENAI_API_KEY a scripted LLM asks for the two payments in order (it shows the mapping, not intelligence); with
it, the real model runs (OPENAI_MODEL, default gpt-4.1-mini). The OpenAI key is never passed to Leeway.

The mapping comes from the leeway-guard package (`leeway_guard.crewai`). CrewAI cannot pause a crew inside a tool call
and resume it later, so nothing here pretends to: a call Leeway parks comes back to the agent as a structured
"pending_owner_approval" result (nothing signed, only the owner can approve), `leeway_crewai_parked(guard)` lists it
after the run, the app polls `approval_status` (read-only) and kicks the crew off again once the owner approved, and
the guard then sends the same call with the approval id, once. `wait_for_owner=` lets a tool call wait for the owner
instead (blocking, like CrewAI's own human input).
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import time
import uuid
from typing import Any

# no trace upload, no trace prompt, no telemetry from the demo
for _k, _v in {"CREWAI_TRACING_ENABLED": "false", "CREWAI_DISABLE_TELEMETRY": "true", "OTEL_SDK_DISABLED": "true"}.items():
    os.environ.setdefault(_k, _v)

from crewai import Agent, Crew, Task
from crewai.hooks import ToolCallHookContext, register_after_tool_call_hook
from crewai.llms.base_llm import BaseLLM
from crewai.tools import ToolFailure

from leeway_guard import SIGNING_TOOLS, LeewayGuard
from leeway_guard.crewai import leeway_crewai_parked, leeway_crewai_tools

import leeway_mcp as L


class ScriptedLLM(BaseLLM):
    """No API key: asks for `calls` one by one as native tool calls (reading each result), then summarises."""

    def __init__(self, calls: list[tuple[str, dict[str, Any]]]):
        super().__init__(model="scripted")
        self._calls = calls
        self._run_id = uuid.uuid4().hex[:8]

    def call(self, messages: Any, tools: Any = None, callbacks: Any = None, available_functions: Any = None,
             from_task: Any = None, from_agent: Any = None, response_model: Any = None) -> Any:
        msgs = messages if isinstance(messages, list) else []
        n = sum(1 for m in msgs if isinstance(m, dict) and m.get("role") == "tool")
        if n < len(self._calls):
            name, args = self._calls[n]
            return [{"id": f"call_{self._run_id}_{n + 1}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]
        return "Done: see Leeway's answers above."

    def supports_function_calling(self) -> bool:
        return True

    def get_input_tokens_count(self, messages: Any, tools: Any = None, response_model: Any = None) -> int:
        # a scripted LLM has no tokenizer: the same estimate CrewAI makes, without its warning on every call
        return sum(len(str(m.get("content") or "")) for m in messages if isinstance(m, dict)) // 4 if isinstance(messages, list) else len(str(messages)) // 4

    def supports_stop_words(self) -> bool:
        return False


def print_tool_call(ctx: ToolCallHookContext) -> None:
    """A CrewAI after-tool-call hook: prints each tool call and Leeway's answer as the crew runs (changes nothing)."""
    print(f"-> {ctx.tool_name} {json.dumps(ctx.tool_input)}")
    failed = isinstance(ctx.raw_tool_result, ToolFailure)
    L.show("<- Leeway (a ToolFailure the agent sees)" if failed else "<- Leeway", str(ctx.tool_result))
    return None


async def run_crew(tools: list[Any], make_llm: Any, task_text: str) -> Any:
    agent = Agent(role="Leeway guarded buyer", goal="Buy data for the owner within Leeway's limits", backstory=L.SYSTEM,
                  llm=make_llm(), tools=tools, allow_delegation=False, verbose=False, max_iter=6)
    task = Task(description=task_text, expected_output="What Leeway answered for each payment", agent=agent)
    crew = Crew(agents=[agent], tasks=[task], verbose=False)
    out = await crew.kickoff_async()  # CrewAI runs the crew in a worker thread: the guard's event loop stays free
    print(f"Agent: {out.raw}\n")
    return out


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
    register_after_tool_call_hook(print_tool_call)
    async with LeewayGuard.connect(command=cmd, env=env) as guard:
        offered = await guard.tools()
        names = L.READ_TOOLS + (SIGNING_TOOLS if spend else ())
        tools = await leeway_crewai_tools(guard, names=names)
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
            print("OPENAI_API_KEY not set: a scripted LLM asks for the calls in order.\n")
        make_llm: Any = (lambda: os.environ.get("OPENAI_MODEL", "gpt-4.1-mini")) if real else (lambda: ScriptedLLM(script))

        await run_crew(tools, make_llm, task)
        parked = leeway_crewai_parked(guard)
        for p in parked:
            print(f"Still waiting for the owner after the run: {p.tool} {json.dumps(p.args)}\n  {p.prompt}\n  {L.approve_command(state, p.approval_id)}\n")

        if spend and wait and parked:
            parked_id = parked[-1].approval_id
            print(f"Waiting up to 15 minutes for the owner. In another terminal, in this folder:\n  {L.approve_command(state, parked_id)}\n")
            deadline = time.time() + 15 * 60
            st = await guard.status(parked_id)
            while st in ("pending", "unknown") and time.time() < deadline:
                await asyncio.sleep(3)
                st = await guard.status(parked_id)
            print(f"Leeway says approval {parked_id} is {st}.\n")
            if st == "approved":
                # the crew again: the same call waits on the same approval, and the guard sends it with the approval id, once
                await run_crew(tools, make_llm, task)
    if merchant:
        merchant.shutdown()


if __name__ == "__main__":
    asyncio.run(main())
