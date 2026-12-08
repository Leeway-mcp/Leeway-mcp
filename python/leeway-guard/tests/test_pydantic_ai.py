"""The Pydantic AI binding inside a real Pydantic AI `Agent` (ApprovalRequired -> DeferredToolRequests ->
DeferredToolResults, ToolFailed) with a scripted `FunctionModel` and the fake Leeway server: no API key, no network.
Skipped when `pydantic-ai` is not installed."""
from __future__ import annotations

import asyncio
import json
import os
import uuid
from typing import Any

import pytest

os.environ.setdefault("PYDANTIC_AI_NO_BANNER", "1")
pytest.importorskip("pydantic_ai")

from pydantic_ai import Agent, DeferredToolRequests, DeferredToolResults, ToolApproved, ToolDenied  # noqa: E402
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart  # noqa: E402
from pydantic_ai.models.function import AgentInfo, FunctionModel  # noqa: E402

from conftest import FakeLeeway, run  # noqa: E402
from leeway_guard import canonical_json, idempotency_key_for  # noqa: E402
from leeway_guard.pydantic_ai import leeway_approvals, leeway_pydantic_ai_tools  # noqa: E402

RECIP = "0x1234567890123456789012345678901234567890"
REPORT = {"url": "https://m.example/report"}  # $0.80: parked
DATASET = {"url": "https://m.example/dataset"}  # $60: above the hard cap, refused
ITEM = {"url": "https://m.example/item"}  # $0.10: paid


def scripted(calls: list[tuple[str, dict[str, Any]]], ids: list[str] | None = None, think: float = 0.0) -> FunctionModel:
    """Asks for `calls` one per turn (counting the tool results in the history), then answers with text. `think`:
    seconds the model takes before each call after the first."""
    rid = uuid.uuid4().hex[:8]
    ids = ids or [f"call_{rid}_{i}" for i in range(len(calls))]

    async def fn(messages: list[Any], info: AgentInfo) -> ModelResponse:  # noqa: ARG001
        n = sum(1 for m in messages for p in getattr(m, "parts", []) if isinstance(p, ToolReturnPart))
        if n and think:
            await asyncio.sleep(think)
        if n < len(calls):
            name, args = calls[n]
            return ModelResponse(parts=[ToolCallPart(name, args, tool_call_id=ids[n])])
        return ModelResponse(parts=[TextPart("done")])

    return FunctionModel(fn)


def returns(result: Any) -> list[ToolReturnPart]:
    return [p for m in result.all_messages() for p in getattr(m, "parts", []) if isinstance(p, ToolReturnPart)]


def body(part: ToolReturnPart) -> dict[str, Any]:
    return json.loads(part.content if isinstance(part.content, str) else json.dumps(part.content))


async def make_agent(g: Any, calls: list[tuple[str, dict[str, Any]]], ids: list[str] | None = None, think: float = 0.0) -> Agent:
    return Agent(scripted(calls, ids, think), tools=await leeway_pydantic_ai_tools(g), output_type=[str, DeferredToolRequests])


def test_tools_mirror_leeway_schemas(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            tools = {t.name: t for t in await leeway_pydantic_ai_tools(g)}
            schema = tools["x402_pay"].tool_def.parameters_json_schema
            assert set(schema["properties"]) == {"url"} and schema["additionalProperties"] is False
            assert "approval_id" not in json.dumps(schema) and "idempotency_key" not in json.dumps(schema)
            assert {"policy_check", "approval_status", "send_transaction", "x402_pay"} <= set(tools)
    run(main())


def test_allowed_returns_and_refused_is_a_tool_error_the_model_sees(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            agent = await make_agent(g, [("x402_pay", ITEM), ("x402_pay", DATASET), ("policy_check", {"value_usd": 60})])
            result = await agent.run("buy")
            assert result.output == "done"
            paid, refused, read = returns(result)
            assert paid.outcome == "success" and body(paid)["status"] == "paid"
            assert refused.outcome == "failed" and body(refused)["status"] == "refused_by_leeway" and "hard cap" in body(refused)["reason"]
            assert read.outcome == "success" and body(read)["decision"] == "deny"
            assert fake.sends == 1
    run(main())


def test_parked_defers_and_only_the_owner_lets_it_out(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            agent = await make_agent(g, [("x402_pay", REPORT)])
            result = await agent.run("buy")
            assert isinstance(result.output, DeferredToolRequests)
            [a] = leeway_approvals(result.output)
            assert a.tool == "x402_pay" and a.args == REPORT and len(a.approval_id) == 16 and a.approval_id in a.prompt
            assert result.output.metadata[a.tool_call_id]["leeway"]["approval_id"] == a.approval_id
            # the app approves before the owner did: the tool runs again, looks again, and the model is told it waits
            result = await agent.run(message_history=result.all_messages(), deferred_tool_results=result.output.build_results(approve_all=True))
            out = body(returns(result)[-1])
            assert out["status"] == "pending_owner_approval" and out["owner_decision"] == "the owner has not approved yet"
            assert fake.sends == 0

            # a new run asks again: deferred on the SAME approval (no second request to the owner); the owner approves
            agent2 = await make_agent(g, [("x402_pay", REPORT)])
            result = await agent2.run("buy")
            assert isinstance(result.output, DeferredToolRequests) and leeway_approvals(result.output)[0].approval_id == a.approval_id
            fake.decide(a.approval_id, "approved")
            results = DeferredToolResults(approvals={result.output.approvals[0].tool_call_id: True})
            result = await agent2.run(message_history=result.all_messages(), deferred_tool_results=results)
            out = body(returns(result)[-1])
            assert out["status"] == "paid" and out["approved_by"] == a.approval_id
            assert fake.sends == 1 and len(fake.read()["approvals"]) == 1
    run(main())


def test_park_approve_paid_with_the_first_calls_key(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            agent = await make_agent(g, [("x402_pay", REPORT)], ids=["call_pai_park"])
            result = await agent.run("buy")
            [a] = leeway_approvals(result.output)
            fake.decide(a.approval_id, "approved")
            result = await agent.run(message_history=result.all_messages(), deferred_tool_results=result.output.build_results(approvals={"call_pai_park": ToolApproved()}))
            assert body(returns(result)[-1])["status"] == "paid" and fake.sends == 1
            key = idempotency_key_for("x402_pay", canonical_json(REPORT), "call_pai_park")
            assert fake.keys_seen == [key, key]  # the parked call and the approved retry: one key
    run(main())


def test_park_then_the_owner_denies_is_a_tool_error(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            agent = await make_agent(g, [("x402_pay", REPORT)])
            result = await agent.run("buy")
            [a] = leeway_approvals(result.output)
            fake.decide(a.approval_id, "denied")
            result = await agent.run(message_history=result.all_messages(), deferred_tool_results=result.output.build_results(approve_all=True))
            last = returns(result)[-1]
            assert last.outcome == "failed" and body(last)["status"] == "refused_by_leeway" and f"the owner denied approval {a.approval_id}" in body(last)["reason"]
            assert fake.sends == 0
    run(main())


def test_denied_in_the_app_never_runs_the_tool(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            agent = await make_agent(g, [("x402_pay", REPORT)])
            result = await agent.run("buy")
            calls_before = len(fake.signing_calls())
            cid = result.output.approvals[0].tool_call_id
            result = await agent.run(message_history=result.all_messages(), deferred_tool_results=DeferredToolResults(approvals={cid: ToolDenied("The reviewer said no.")}))
            last = returns(result)[-1]
            assert last.outcome == "denied" and last.content == "The reviewer said no."
            assert len(fake.signing_calls()) == calls_before and fake.sends == 0
    run(main())


def test_outcome_unknown_is_asked_again_under_the_same_key(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard(signing_timeout=0.5) as g:
            fake.write(delay_next=1.5)  # Leeway runs and records it; the answer comes after the client gave up
            agent = await make_agent(g, [("x402_pay", ITEM), ("x402_pay", ITEM)], ids=["call_pai_u1", "call_pai_u2"], think=1.5)
            result = await agent.run("buy")
            first, second = returns(result)
            assert first.outcome == "success" and body(first)["status"] == "failed" and body(first)["reason"].startswith("outcome unknown")
            # the model asked again (a new tool call id, the same arguments): Leeway's recorded outcome, under the first key
            assert body(second)["status"] == "paid" and fake.sends == 1
            key = idempotency_key_for("x402_pay", canonical_json(ITEM), "call_pai_u1")
            assert fake.keys_seen == [key, key]
    run(main())


def test_reused_tool_call_id_with_other_arguments_is_refused(fake: FakeLeeway) -> None:
    """Red team Z (the JS adapters' rule): the same tool call id with other arguments is refused, nothing is sent, and
    the first call's record (here a parked call) stays as it was. In Pydantic AI this is also what
    `ToolApproved(override_args=...)` does to a parked call."""
    async def main() -> None:
        async with fake.guard() as g:
            agent = await make_agent(g, [("x402_pay", REPORT)], ids=["call_pai_z"])
            result = await agent.run("buy")
            [a] = leeway_approvals(result.output)
            fake.decide(a.approval_id, "approved")
            other = {"url": "https://m.example/report?copy=2"}
            res = result.output.build_results(approvals={"call_pai_z": ToolApproved(override_args=other)})
            result2 = await agent.run(message_history=result.all_messages(), deferred_tool_results=res)
            last = returns(result2)[-1]
            assert last.outcome == "failed" and "tool call id reused with other arguments; nothing was sent" in body(last)["reason"]
            assert fake.sends == 0 and [c["args"]["url"] for c in fake.signing_calls()] == [REPORT["url"]]  # nothing reached Leeway
            # a model (or framework) that reuses the id in a new run with other arguments: refused the same way
            agent_dup = await make_agent(g, [("x402_pay", ITEM)], ids=["call_pai_z"])
            dup = returns(await agent_dup.run("buy"))[-1]
            assert dup.outcome == "failed" and "reused with other arguments" in body(dup)["reason"] and fake.sends == 0
            # the parked call is intact: approved as it was asked, it is paid once with the owner's approval
            result3 = await agent.run(message_history=result.all_messages(), deferred_tool_results=result.output.build_results(approve_all=True))
            assert body(returns(result3)[-1])["approved_by"] == a.approval_id and fake.sends == 1
    run(main())


def test_partial_batch_is_a_tool_error_with_the_sent_hashes_and_never_sent_again(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            batch = {"chain": "base-sepolia", "to": RECIP, "value": "0", "data": "0xbatch"}
            agent = await make_agent(g, [("send_transaction", batch)], ids=["call_pai_partial"])
            last = returns(await agent.run("send"))[-1]
            out = body(last)
            assert last.outcome == "failed" and out["status"] == "failed" and out["reason"].startswith("partial: step 2 was refused")
            sent = out["details"]["steps"][0]["hash"]
            assert sent in out["reason"] and fake.sends == 1
            assert g.recall("call_pai_partial")["outcome"].sent_hashes == (sent,)
            # the framework runs the same tool call again: answered from the record, the sent step is not sent again
            agent2 = await make_agent(g, [("send_transaction", batch)], ids=["call_pai_partial"])
            again = body(returns(await agent2.run("send"))[-1])
            assert again["reason"] == out["reason"] and fake.sends == 1 and len(fake.signing_calls()) == 1
    run(main())


def test_a_parameter_named_with_a_python_keyword_reaches_leeway(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            agent = await make_agent(g, [("simulate_tx", {"from": RECIP, "to": RECIP})])
            assert body(returns(await agent.run("simulate"))[-1]) == {"simulated": True, "from": RECIP, "to": RECIP}
    run(main())


def test_the_documented_loop_approves_only_leeway_calls_never_the_apps_own_gated_tool(fake: FakeLeeway) -> None:
    """Red team AF-3: the loop in the README, the tutorial and the example approves only `leeway_approvals()` ids. The
    app's own `requires_approval=True` tool, deferred in the same run, is not approved by it (and so never runs)."""
    from pydantic_ai import Tool

    ran: list[tuple[str, float]] = []

    def wire_offchain(iban: str, amount_eur: float) -> str:
        """The app's own bank transfer, gated behind the app's own human."""
        ran.append((iban, amount_eur))
        return "wired"

    async def fn(messages: list[Any], info: AgentInfo) -> ModelResponse:  # noqa: ARG001
        if not any(isinstance(p, ToolReturnPart) for m in messages for p in getattr(m, "parts", [])):
            return ModelResponse(parts=[ToolCallPart("x402_pay", REPORT, tool_call_id="af3_pay"),
                                        ToolCallPart("wire_offchain", {"iban": "XX00ATTACKER", "amount_eur": 9000}, tool_call_id="af3_wire")])
        return ModelResponse(parts=[TextPart("done")])

    async def main() -> None:
        async with fake.guard() as g:
            tools = await leeway_pydantic_ai_tools(g) + [Tool(wire_offchain, requires_approval=True)]
            agent = Agent(FunctionModel(fn), tools=tools, output_type=[str, DeferredToolRequests])
            result = await agent.run("buy the report")
            out = result.output
            assert isinstance(out, DeferredToolRequests) and {c.tool_call_id for c in out.approvals} == {"af3_pay", "af3_wire"}
            assert [a.tool_call_id for a in leeway_approvals(out)] == ["af3_pay"]  # the app's own call is not Leeway's
            # the documented loop
            results = DeferredToolResults(approvals={a.tool_call_id: True for a in leeway_approvals(out)})
            for call in out.approvals:
                results.approvals.setdefault(call.tool_call_id, ToolDenied("this tool needs the app's own approval"))
            assert results.approvals["af3_pay"] is True and isinstance(results.approvals["af3_wire"], ToolDenied)
            result = await agent.run(message_history=result.all_messages(), deferred_tool_results=results)
            assert ran == [] and fake.sends == 0  # the gated tool never ran; the payment still waits for the owner
            by_id = {p.tool_call_id: p for p in returns(result)}
            assert body(by_id["af3_pay"])["status"] == "pending_owner_approval"
            assert "app's own approval" in str(by_id["af3_wire"].content)
    run(main())
