"""The LangChain binding inside a real `create_agent` graph (ToolRuntime, interrupt(), Command(resume=...), a
checkpointer) with a scripted chat model and the fake Leeway server: no API key, no network. Skipped when langchain /
langgraph are not installed."""
from __future__ import annotations

import json
import uuid
from typing import Any

import pytest

pytest.importorskip("langchain")
pytest.importorskip("langgraph")

from langchain.agents import create_agent  # noqa: E402
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel  # noqa: E402
from langchain_core.messages import AIMessage  # noqa: E402
from langgraph.checkpoint.memory import InMemorySaver  # noqa: E402
from langgraph.types import Command  # noqa: E402

from conftest import FakeLeeway, run  # noqa: E402
from leeway_guard.langchain import leeway_langchain_tools  # noqa: E402


class ScriptedChat(GenericFakeChatModel):
    def bind_tools(self, tools: Any, **kwargs: Any) -> "ScriptedChat":  # noqa: ARG002
        return self


def scripted(calls: list[tuple[str, dict[str, Any]]]) -> ScriptedChat:
    rid = uuid.uuid4().hex[:8]
    msgs = [AIMessage(content="", tool_calls=[{"name": n, "args": a, "id": f"call_{rid}_{i}", "type": "tool_call"}]) for i, (n, a) in enumerate(calls)]
    msgs.append(AIMessage(content="done"))
    return ScriptedChat(messages=iter(msgs))


def tool_outputs(result: dict[str, Any]) -> list[dict[str, Any]]:
    return [json.loads(m.content) for m in result["messages"] if getattr(m, "type", "") == "tool"]


def test_tools_use_leeway_schemas_and_hide_the_runtime(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            tools = {t.name: t for t in await leeway_langchain_tools(g)}
            schema = tools["x402_pay"].tool_call_schema
            schema = schema if isinstance(schema, dict) else schema.model_json_schema()
            assert set(schema["properties"]) == {"url"} and "runtime" not in json.dumps(schema)
    run(main())


def test_refused_and_allowed_without_interrupt(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            agent = create_agent(scripted([("x402_pay", {"url": "https://m.example/dataset"}), ("x402_pay", {"url": "https://m.example/item"})]), await leeway_langchain_tools(g), checkpointer=InMemorySaver())
            result = await agent.ainvoke({"messages": [{"role": "user", "content": "buy"}]}, {"configurable": {"thread_id": "t1"}})
            assert not result.get("__interrupt__")
            outs = tool_outputs(result)
            assert outs[0]["status"] == "refused_by_leeway" and outs[1]["status"] == "paid" and fake.sends == 1
    run(main())


def test_parked_interrupts_and_resume_looks_again(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            tools = await leeway_langchain_tools(g)
            agent = create_agent(scripted([("x402_pay", {"url": "https://m.example/report"})]), tools, checkpointer=InMemorySaver())
            config = {"configurable": {"thread_id": "t2"}}
            result = await agent.ainvoke({"messages": [{"role": "user", "content": "buy"}]}, config)
            intr = result["__interrupt__"][0].value
            assert intr["type"] == "leeway_approval" and len(intr["approval_id"]) == 16 and intr["action_request"]["name"] == "x402_pay"
            # the app approves before the owner: still waiting (the tool body ran again: no second owner request)
            result = await agent.ainvoke(Command(resume={"type": "approve"}), config)
            assert not result.get("__interrupt__")
            out = tool_outputs(result)[-1]
            assert out["status"] == "pending_owner_approval" and out["owner_decision"] == "the owner has not approved yet"
            assert fake.sends == 0 and len(fake.read()["approvals"]) == 1

            # a new thread asks again; the owner approves; resume: paid once with that approval
            agent2 = create_agent(scripted([("x402_pay", {"url": "https://m.example/report"})]), tools, checkpointer=InMemorySaver())
            config2 = {"configurable": {"thread_id": "t3"}}
            result = await agent2.ainvoke({"messages": [{"role": "user", "content": "buy"}]}, config2)
            assert result["__interrupt__"][0].value["approval_id"] == intr["approval_id"]
            fake.decide(intr["approval_id"], "approved")
            result = await agent2.ainvoke(Command(resume={"type": "approve"}), config2)
            out = tool_outputs(result)[-1]
            assert out["status"] == "paid" and out["approved_by"] == intr["approval_id"] and fake.sends == 1
    run(main())


def test_reject_drops_the_call(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            agent = create_agent(scripted([("x402_pay", {"url": "https://m.example/report"})]), await leeway_langchain_tools(g), checkpointer=InMemorySaver())
            config = {"configurable": {"thread_id": "t4"}}
            await agent.ainvoke({"messages": [{"role": "user", "content": "buy"}]}, config)
            result = await agent.ainvoke(Command(resume={"type": "reject"}), config)
            assert tool_outputs(result)[-1]["status"] == "rejected_in_app" and fake.sends == 0
    run(main())
