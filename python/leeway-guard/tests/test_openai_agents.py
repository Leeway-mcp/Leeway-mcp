"""The OpenAI Agents SDK binding inside the real SDK (Runner, needs_approval, interruptions) with a scripted model and
the fake Leeway server: no API key, no network. Skipped when `openai-agents` is not installed."""
from __future__ import annotations

import json
import os
import uuid
from typing import Any

import pytest

os.environ.setdefault("OPENAI_AGENTS_DISABLE_TRACING", "1")
pytest.importorskip("agents")

from agents import Agent, ModelResponse, Runner, Usage  # noqa: E402
from agents.models.interface import Model  # noqa: E402
from openai.types.responses import ResponseFunctionToolCall, ResponseOutputMessage, ResponseOutputText  # noqa: E402

from conftest import FakeLeeway, run  # noqa: E402
from leeway_guard import LeewayGuard  # noqa: E402
from leeway_guard.openai_agents import leeway_function_tools, leeway_interruption  # noqa: E402


class ScriptedModel(Model):
    """Asks for `calls` one by one (reading each outcome), then answers with the last tool output."""

    def __init__(self, calls: list[tuple[str, dict[str, Any]]]):
        self.calls = calls
        self.run_id = uuid.uuid4().hex[:8]

    async def get_response(self, system_instructions, input, model_settings, tools, output_schema, handoffs, tracing, **_: Any) -> ModelResponse:  # noqa: A002, ANN001
        items = input if isinstance(input, list) else []
        outputs = [i for i in items if isinstance(i, dict) and i.get("type") == "function_call_output"]
        n = len(outputs)
        if n < len(self.calls):
            name, args = self.calls[n]
            call = ResponseFunctionToolCall(type="function_call", id=f"fc_{self.run_id}_{n}", call_id=f"call_{self.run_id}_{n}", name=name, arguments=json.dumps(args), status="completed")
            return ModelResponse(output=[call], usage=Usage(), response_id=None)
        last = str(outputs[-1].get("output", "")) if outputs else ""
        msg = ResponseOutputMessage(id="msg_1", type="message", role="assistant", status="completed", content=[ResponseOutputText(type="output_text", text=last, annotations=[])])
        return ModelResponse(output=[msg], usage=Usage(), response_id=None)

    async def stream_response(self, *a: Any, **k: Any):  # noqa: ANN201
        raise NotImplementedError


def outputs(result: Any) -> list[dict[str, Any]]:
    return [json.loads(i.output) for i in result.new_items if i.type == "tool_call_output_item"]


def test_tools_mirror_leeway_schemas(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            tools = {t.name: t for t in await leeway_function_tools(g)}
            assert "approval_id" not in tools["x402_pay"].params_json_schema["properties"]
            assert "idempotency_key" not in tools["x402_pay"].params_json_schema["properties"]
            assert tools["x402_pay"].params_json_schema["additionalProperties"] is False
            assert callable(tools["x402_pay"].needs_approval) and tools["policy_check"].needs_approval is False
    run(main())


def test_refused_and_allowed_run_without_interruption(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            agent = Agent(name="buyer", instructions="buy", model=ScriptedModel([("x402_pay", {"url": "https://m.example/dataset"}), ("x402_pay", {"url": "https://m.example/item"})]), tools=await leeway_function_tools(g))
            result = await Runner.run(agent, "buy", max_turns=6)
            assert not result.interruptions
            outs = outputs(result)
            assert outs[0]["status"] == "refused_by_leeway" and outs[1]["status"] == "paid"
            assert fake.sends == 1 and len(fake.signing_calls()) == 2  # needs_approval and the tool shared one call each
    run(main())


def test_parked_becomes_an_interruption_and_only_the_owner_lets_it_out(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            tools = await leeway_function_tools(g)
            agent = Agent(name="buyer", instructions="buy", model=ScriptedModel([("x402_pay", {"url": "https://m.example/report"})]), tools=tools)
            result = await Runner.run(agent, "buy", max_turns=6)
            assert len(result.interruptions) == 1
            info = leeway_interruption(g, result.interruptions[0])
            assert info is not None and info.tool == "x402_pay" and len(info.approval_id) == 16 and info.approval_id in info.prompt
            # the app approves before the owner did: the tool looks again and reports "still waiting"
            state = result.to_state()
            state.approve(result.interruptions[0])
            result = await Runner.run(agent, state)
            out = outputs(result)[-1]
            assert out["status"] == "pending_owner_approval" and out["owner_decision"] == "the owner has not approved yet" and fake.sends == 0

            # a new run: parked again (a new tool call waits on the same approval), the owner approves, the app approves
            agent2 = Agent(name="buyer", instructions="buy", model=ScriptedModel([("x402_pay", {"url": "https://m.example/report"})]), tools=tools)
            result = await Runner.run(agent2, "buy", max_turns=6)
            assert len(result.interruptions) == 1
            fake.decide(info.approval_id, "approved")
            state = result.to_state()
            state.approve(result.interruptions[0])
            result = await Runner.run(agent2, state)
            assert outputs(result)[-1]["status"] == "paid" and fake.sends == 1
            assert len(fake.read()["approvals"]) == 1
    run(main())


def test_rejecting_in_the_app_drops_the_call(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            agent = Agent(name="buyer", instructions="buy", model=ScriptedModel([("x402_pay", {"url": "https://m.example/report"})]), tools=await leeway_function_tools(g))
            result = await Runner.run(agent, "buy", max_turns=6)
            state = result.to_state()
            state.reject(result.interruptions[0])
            result = await Runner.run(agent, state)
            assert not result.interruptions and fake.sends == 0
    run(main())


def test_interruption_not_parked_by_leeway_is_none() -> None:
    class Item:
        call_id = "nope"

    class NoClient:
        async def list_tools(self) -> list:
            return []

        async def call_tool(self, *a: Any, **k: Any) -> Any:
            raise AssertionError

    assert leeway_interruption(LeewayGuard(NoClient()), Item()) is None
