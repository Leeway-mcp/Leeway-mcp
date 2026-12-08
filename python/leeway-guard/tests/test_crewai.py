"""The CrewAI binding inside a real CrewAI `Crew` (kickoff_async, native tool calls and the text ReAct loop, ToolFailure,
the tool cache) with a scripted LLM and the fake Leeway server: no API key, no network, no telemetry or trace upload.
Skipped when `crewai` is not installed."""
from __future__ import annotations

import asyncio
import json
import os
import tempfile
import threading
import time
import uuid
from typing import Any

import pytest

for _k, _v in {"CREWAI_TRACING_ENABLED": "false", "CREWAI_DISABLE_TELEMETRY": "true", "CREWAI_DISABLE_TRACKING": "true",
               "OTEL_SDK_DISABLED": "true", "CREWAI_TESTING": "true"}.items():
    os.environ.setdefault(_k, _v)
pytest.importorskip("crewai")

import appdirs  # noqa: E402  (a CrewAI dependency: its storage folder, kept out of the user's profile here)

_STORAGE = tempfile.mkdtemp(prefix="leeway-crewai-test-")
appdirs.user_data_dir = lambda *a, **k: _STORAGE  # type: ignore[assignment]

from crewai import Agent, Crew, Task  # noqa: E402
from crewai.llms.base_llm import BaseLLM  # noqa: E402

from conftest import FakeLeeway, run  # noqa: E402
from leeway_guard.crewai import crewai_call_id, leeway_crewai_parked, leeway_crewai_tools  # noqa: E402

pytestmark = pytest.mark.filterwarnings("ignore::DeprecationWarning")  # CrewAI's own deprecations, not ours

RECIP = "0x1234567890123456789012345678901234567890"
REPORT = {"url": "https://m.example/report"}  # $0.80: parked
DATASET = {"url": "https://m.example/dataset"}  # $60: above the hard cap, refused
ITEM = {"url": "https://m.example/item"}  # $0.10: paid


class ScriptedLLM(BaseLLM):
    """Asks for `calls` one per turn, as native tool calls (or ReAct text with `native=False`), then answers. Keeps
    every tool result it was shown in `results`. `think`: seconds before each call after the first."""

    def __init__(self, calls: list[tuple[str, dict[str, Any]]], *, native: bool = True, think: float = 0.0):
        super().__init__(model="scripted")
        self._calls, self._native, self._think, self._step = calls, native, think, 0
        self._rid = uuid.uuid4().hex[:8]
        self.results: list[str] = []

    def call(self, messages: Any, tools: Any = None, callbacks: Any = None, available_functions: Any = None,
             from_task: Any = None, from_agent: Any = None, response_model: Any = None) -> Any:
        msgs = messages if isinstance(messages, list) else []
        if self._native:
            self.results = [str(m.get("content")) for m in msgs if isinstance(m, dict) and m.get("role") == "tool"]
            n = len(self.results)
        else:
            n = self._step
            self.results = [str(m.get("content")).split("Observation:", 1)[1].strip() for m in msgs
                            if isinstance(m, dict) and "Observation:" in str(m.get("content"))]
        self._step += 1
        if n and self._think and n < len(self._calls):
            time.sleep(self._think)
        if n < len(self._calls):
            name, args = self._calls[n]
            if self._native:
                return [{"id": f"call_{self._rid}_{n}", "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]
            return f"Thought: I use {name}\nAction: {name}\nAction Input: {json.dumps(args)}"
        return "done" if self._native else "Thought: I have Leeway's answers\nFinal Answer: done"

    def supports_function_calling(self) -> bool:
        return self._native

    def supports_stop_words(self) -> bool:
        return False


async def kickoff(tools: list[Any], calls: list[tuple[str, dict[str, Any]]], *, native_async: bool = False, **llm: Any) -> tuple[ScriptedLLM, Any]:
    model = ScriptedLLM(calls, **llm)
    agent = Agent(role="buyer", goal="buy what the task asks", backstory="A careful buyer.", llm=model, tools=tools,
                  allow_delegation=False, verbose=False, max_iter=10)
    task = Task(description="Buy what you are asked to buy, then report Leeway's answers.", expected_output="Leeway's answers", agent=agent)
    crew = Crew(agents=[agent], tasks=[task], verbose=False)
    out = await (crew.akickoff() if native_async else crew.kickoff_async())
    return model, out


def as_json(s: str) -> dict[str, Any]:
    return json.loads(s[: s.rindex("}") + 1])


def failures(out: Any) -> list[Any]:
    return [f for t in out.tasks_output for f in (getattr(t, "tool_failures", None) or [])]


def test_tools_mirror_leeway_schemas_and_never_cache(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            tools = {t.name: t for t in await leeway_crewai_tools(g)}
            schema = tools["send_transaction"].args_schema.model_json_schema()
            assert set(schema["properties"]) == {"chain", "to", "value", "data"} and set(schema["required"]) == {"chain", "to", "value"}
            assert "approval_id" not in json.dumps(schema) and "idempotency_key" not in json.dumps(schema)
            assert tools["x402_pay"].cache_function({"url": "x"}, "paid") is False
    run(main())


def test_allowed_returns_and_refused_is_a_tool_failure(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            model, out = await kickoff(await leeway_crewai_tools(g), [("x402_pay", ITEM), ("x402_pay", DATASET)])
            paid, refused = (as_json(r) for r in model.results)
            assert paid["status"] == "paid" and refused["status"] == "refused_by_leeway" and "hard cap" in refused["reason"]
            [f] = failures(out)
            assert f.tool_name == "x402_pay" and f.failure.code == "refused_by_leeway" and not f.failure.retryable
            assert fake.sends == 1
    run(main())


def test_parked_returns_pending_then_a_new_kickoff_after_the_owner_approves_pays_once(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            tools = await leeway_crewai_tools(g)
            model, _ = await kickoff(tools, [("x402_pay", REPORT)])
            pending = as_json(model.results[-1])
            assert pending["status"] == "pending_owner_approval" and len(pending["approval_id"]) == 16 and "CrewAI cannot pause" in pending["next"]
            [p] = leeway_crewai_parked(g)
            assert p.tool == "x402_pay" and p.args == REPORT and p.approval_id == pending["approval_id"] and p.approval_id in p.prompt
            assert fake.sends == 0
            assert await g.wait_for_approval(p.approval_id, timeout=0) == "pending"
            fake.decide(p.approval_id, "approved")
            assert await g.wait_for_approval(p.approval_id, timeout=1) == "approved"
            # the crew again: the same call waits on the same approval and is sent once with it
            model, _ = await kickoff(tools, [("x402_pay", REPORT)])
            paid = as_json(model.results[-1])
            assert paid["status"] == "paid" and paid["approved_by"] == p.approval_id
            assert fake.sends == 1 and len(fake.read()["approvals"]) == 1 and leeway_crewai_parked(g) == []
    run(main())


def test_parked_waits_inside_the_tool_call_and_pays_when_the_owner_approves(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard(poll_interval=0.2) as g:
            def owner() -> None:  # the owner approves in Leeway while the tool call waits
                for _ in range(100):
                    aps = fake.read().get("approvals") or {}
                    if aps:
                        time.sleep(0.5)
                        fake.decide(next(iter(aps)), "approved")
                        return
                    time.sleep(0.1)
            t = threading.Thread(target=owner)
            t.start()
            model, _ = await kickoff(await leeway_crewai_tools(g, wait_for_owner=10), [("x402_pay", REPORT)])
            t.join()
            paid = as_json(model.results[-1])
            assert paid["status"] == "paid" and len(paid["approved_by"]) == 16 and fake.sends == 1
    run(main())


def test_parked_then_the_owner_denies_is_a_tool_failure(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            tools = await leeway_crewai_tools(g)
            model, _ = await kickoff(tools, [("x402_pay", REPORT)])
            aid = as_json(model.results[-1])["approval_id"]
            fake.decide(aid, "denied")
            model, out = await kickoff(tools, [("x402_pay", REPORT)])
            denied = as_json(model.results[-1])
            assert denied["status"] == "refused_by_leeway" and f"the owner denied approval {aid}" in denied["reason"]
            assert failures(out)[0].failure.code == "refused_by_leeway" and fake.sends == 0
    run(main())


def test_outcome_unknown_is_asked_again_under_the_same_key(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard(signing_timeout=0.5) as g:
            fake.write(delay_next=1.5)  # Leeway runs and records it; the answer comes after the client gave up
            model, out = await kickoff(await leeway_crewai_tools(g), [("x402_pay", ITEM), ("x402_pay", ITEM)], think=1.6)
            first, second = (as_json(r) for r in model.results)
            assert first["status"] == "failed" and first["reason"].startswith("outcome unknown") and not failures(out)
            assert second["status"] == "paid" and fake.sends == 1
            keys = fake.keys_seen
            assert len(keys) == 2 and keys[0] == keys[1] and keys[0].startswith("lw1-")
    run(main())


def test_reused_call_id_with_other_arguments_is_refused(fake: FakeLeeway) -> None:
    """Red team Z (the JS adapters' rule), through `call_id=`: an id the app's function gives again with other
    arguments is refused, nothing is sent. The default derivation puts the arguments in the id."""
    async def main() -> None:
        async with fake.guard() as g:
            tools = await leeway_crewai_tools(g, call_id=lambda name, args: "job-42:step-1")
            model, out = await kickoff(tools, [("x402_pay", ITEM), ("x402_pay", REPORT)])
            paid, reused = (as_json(r) for r in model.results)
            assert paid["status"] == "paid" and reused["status"] == "refused_by_leeway"
            assert "tool call id reused with other arguments; nothing was sent" in reused["reason"]
            assert fake.sends == 1 and len(fake.signing_calls()) == 1 and not fake.read().get("approvals")
            assert failures(out)[0].failure.code == "refused_by_leeway"
            assert crewai_call_id("x402_pay", ITEM) is None  # outside a crew run: no key, nothing remembered
    run(main())


def test_partial_batch_is_a_tool_failure_with_the_sent_hashes_and_never_sent_again(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            batch = {"chain": "base-sepolia", "to": RECIP, "value": "0", "data": "0xbatch"}
            model, out = await kickoff(await leeway_crewai_tools(g), [("send_transaction", batch), ("send_transaction", batch)])
            first, again = (as_json(r) for r in model.results)
            assert first["status"] == "failed" and first["reason"].startswith("partial: step 2 was refused")
            sent = first["details"]["steps"][0]["hash"]
            f = failures(out)[0].failure
            assert f.code == "partial" and f.details["sent_hashes"] == [sent]
            assert again["reason"] == first["reason"] and fake.sends == 1 and len(fake.signing_calls()) == 1
            assert "replayed" not in first and again["replayed"] is True and "nothing new was sent" in again["replay_note"]
    run(main())


def test_text_react_loop_without_native_tool_calls(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            model, out = await kickoff(await leeway_crewai_tools(g), [("x402_pay", ITEM)], native=False)
            assert out.raw == "done" and fake.sends == 1 and fake.keys_seen[0].startswith("lw1-")
            assert '"status": "paid"' in model.results[-1]
    run(main())


def test_a_parameter_named_with_a_python_keyword_reaches_leeway(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            tools = await leeway_crewai_tools(g)
            sim = {t.name: t for t in tools}["simulate_tx"]
            assert "from" in sim.args_schema.model_json_schema()["properties"]  # what the model sees
            model, _ = await kickoff(tools, [("simulate_tx", {"from": RECIP, "to": RECIP})])
            assert as_json(model.results[-1]) == {"simulated": True, "from": RECIP, "to": RECIP}
            assert fake.read()["calls"][-1]["args"] == {"from": RECIP, "to": RECIP}
    run(main())


def test_native_async_akickoff(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            model, _ = await kickoff(await leeway_crewai_tools(g), [("x402_pay", ITEM), ("x402_pay", DATASET)], native_async=True)
            assert [as_json(r)["status"] for r in model.results] == ["paid", "refused_by_leeway"] and fake.sends == 1
    run(main())


def test_a_tool_called_on_the_guards_own_loop_is_refused(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            tools = {t.name: t for t in await leeway_crewai_tools(g)}
            o = tools["x402_pay"].run(**ITEM)  # blocking on the loop that would answer it: refused, nothing sent
            assert "kickoff_async" in o.message and json.loads(o.message)["status"] == "refused_by_leeway"
            assert fake.sends == 0 and not fake.signing_calls()
    run(main())


def _crew(tools: list[Any], label: str, calls: list[tuple[str, dict[str, Any]]], role: str = "payer") -> tuple[Any, ScriptedLLM]:
    model = ScriptedLLM(calls)
    agent = Agent(role=role, goal=f"pay {label}", backstory="Pays invoices.", llm=model, tools=tools, allow_delegation=False,
                  verbose=False, max_iter=5)
    task = Task(description=f"Pay {label}, then report Leeway's answer.", expected_output="Leeway's answer", agent=agent)
    return Crew(agents=[agent], tasks=[task], verbose=False), model


def test_two_crews_in_one_flow_paying_the_same_arguments_both_send(fake: FakeLeeway) -> None:
    """Red team AF-2: crews kicked off inside a Flow share the Flow's execution id. The task id and the agent are part of
    the derived key, so two invoices of the same amount to the same supplier are two payments, each with its own hash."""
    from crewai.flow.flow import Flow, listen, start

    pay = ("send_transaction", {"chain": "base", "to": RECIP, "value": "0.001"})  # $3: allowed

    async def main() -> None:
        async with fake.guard() as g:
            tools = await leeway_crewai_tools(g)
            models: dict[str, ScriptedLLM] = {}

            class Invoices(Flow):  # type: ignore[type-arg]
                @start()
                def first(self) -> str:
                    c, models["1"] = _crew(tools, "invoice 1", [pay])
                    return c.kickoff().raw

                @listen(first)
                def second(self, _: Any) -> str:
                    c, models["2"] = _crew(tools, "invoice 2", [pay])
                    return c.kickoff().raw

            await asyncio.to_thread(Invoices().kickoff)
            r1, r2 = as_json(models["1"].results[-1]), as_json(models["2"].results[-1])
            assert fake.sends == 2 and len(fake.signing_calls()) == 2
            assert r1["status"] == r2["status"] == "sent" and r1["tx_hash"] != r2["tx_hash"]
            assert "replayed" not in r1 and "replayed" not in r2
            assert len(set(fake.keys_seen)) == 2  # two calls, two idempotency keys
    run(main())


def test_two_agents_in_one_crew_paying_the_same_arguments_both_send(fake: FakeLeeway) -> None:
    pay = ("send_transaction", {"chain": "base", "to": RECIP, "value": "0.001"})

    async def main() -> None:
        async with fake.guard() as g:
            tools = await leeway_crewai_tools(g)
            m1, m2 = ScriptedLLM([pay]), ScriptedLLM([pay])
            a1 = Agent(role="payer A", goal="pay", backstory="Pays.", llm=m1, tools=tools, allow_delegation=False, verbose=False, max_iter=5)
            a2 = Agent(role="payer B", goal="pay", backstory="Pays.", llm=m2, tools=tools, allow_delegation=False, verbose=False, max_iter=5)
            t1 = Task(description="Pay invoice 1.", expected_output="Leeway's answer", agent=a1)
            t2 = Task(description="Pay invoice 2.", expected_output="Leeway's answer", agent=a2)
            await Crew(agents=[a1, a2], tasks=[t1, t2], verbose=False).kickoff_async()
            assert fake.sends == 2 and as_json(m1.results[-1])["tx_hash"] != as_json(m2.results[-1])["tx_hash"]
    run(main())


def test_the_same_call_asked_again_in_one_task_is_answered_from_the_record_marked_replayed(fake: FakeLeeway) -> None:
    pay = ("send_transaction", {"chain": "base", "to": RECIP, "value": "0.001"})

    async def main() -> None:
        async with fake.guard() as g:
            model, _ = await kickoff(await leeway_crewai_tools(g), [pay, pay])
            first, again = (as_json(r) for r in model.results)
            assert fake.sends == 1 and first["status"] == "sent" and "replayed" not in first
            assert again["replayed"] is True and again["tx_hash"] == first["tx_hash"] and "nothing new was sent" in again["replay_note"]
    run(main())


def test_bridge_timeout_before_the_guard_starts_sends_nothing(fake: FakeLeeway) -> None:
    """Red team AF-8: the worker thread's wait for the guard is bounded. The guard's loop is blocked longer than the
    bridge timeout: the tool answers "nothing was sent", and the call is never started afterwards."""
    async def main() -> None:
        async with fake.guard() as g:
            tools = {t.name: t for t in await leeway_crewai_tools(g, bridge_timeout=0.5)}
            asyncio.get_running_loop().call_soon(time.sleep, 1.5)  # the guard's loop is busy
            def call() -> tuple[Any, float]:
                t0 = time.monotonic()
                return tools["x402_pay"].run(**ITEM), time.monotonic() - t0
            o, took = await asyncio.to_thread(call)
            assert took < 1.4  # the worker thread did not wait for the loop
            d = json.loads(o.message)
            assert d["status"] == "refused_by_leeway" and "nothing was sent" in d["reason"]
            await asyncio.sleep(0.3)
            assert fake.sends == 0 and not fake.signing_calls()
    run(main())


def test_bridge_timeout_after_the_call_was_sent_is_outcome_unknown_then_the_record(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            fake.write(delay_next=1.5)  # Leeway runs it; its answer comes after the bridge gave up
            model, out = await kickoff(await leeway_crewai_tools(g, bridge_timeout=0.5), [("x402_pay", ITEM), ("x402_pay", ITEM)], think=1.6)
            first, second = (as_json(r) for r in model.results)
            assert first["status"] == "failed" and first["reason"].startswith("outcome unknown: the guard did not answer within 0.5 s")
            assert "never a second spend" in first["reason"]
            assert second["status"] == "paid" and second["replayed"] is True and fake.sends == 1
    run(main())


def test_the_derived_key_names_the_kickoff_the_task_and_the_calling_agent() -> None:
    import contextvars
    from types import SimpleNamespace

    from crewai.context import reset_current_task_id, set_current_task_id
    from crewai.execution import set_execution_uuid

    from leeway_guard.crewai import _note_crew_call

    def key(task: str, role: str, agent_id: str, tool: str = "x402_pay", noted_tool: str | None = None) -> str | None:
        def inner() -> str | None:
            set_execution_uuid("flow-run-1")
            tok = set_current_task_id(task)
            try:
                _note_crew_call(SimpleNamespace(tool_name=noted_tool or tool, agent=SimpleNamespace(role=role, id=agent_id), task=SimpleNamespace(id=task)))
                return crewai_call_id(tool, ITEM)
            finally:
                reset_current_task_id(tok)
        return contextvars.copy_context().run(inner)

    base = key("t1", "buyer", "a1")
    assert base and base.startswith("crewai:flow-run-1:") and base == key("t1", "buyer", "a1")
    assert key("t2", "buyer", "a1") != base  # another task in the same Flow run
    assert key("t1", "buyer", "a2") != base and key("t1", "seller", "a1") != base  # another agent in the same task
    # a note left for another tool is not used (the hook notes each call just before its tool runs)
    assert key("t1", "buyer", "a1", noted_tool="send_transaction") == key("t1", "seller", "a9", noted_tool="send_transaction")
