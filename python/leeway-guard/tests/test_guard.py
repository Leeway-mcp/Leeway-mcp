"""The guard against a fake Leeway MCP server process (stdio, the official mcp SDK client): allowed, refused, parked ->
approved -> done once, timeout -> asked again under the same key -> the recorded outcome, new tool call = new key."""
from __future__ import annotations

import asyncio
import json
import logging
import sys
from typing import Any

import pytest

from conftest import FakeLeeway, run
from leeway_guard import FileStore, LeewayConnectionError, LeewayGuard, OLD_SERVER_WARNING, canonical_json, idempotency_key_for

RECIP = "0x1234567890123456789012345678901234567890"


def tx(value: str) -> dict[str, str]:
    return {"chain": "base-sepolia", "to": RECIP, "value": value}


def key_of(tool: str, args: dict[str, Any], call_id: str) -> str:
    return idempotency_key_for(tool, canonical_json(args), call_id)


def test_connect_lists_leeway_tools(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            tools = {t["name"]: t for t in await g.tools()}
            assert {"policy_check", "approval_status", "send_transaction", "x402_pay"} <= set(tools)
            assert tools["x402_pay"]["signing"] and not tools["policy_check"]["signing"]
            assert g.client.server_name == "leeway-mcp"
    run(main())


def test_a_server_that_is_not_leeway_is_refused(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.connect(FAKE_LEEWAY_NAME="something-else"):
            pass
    with pytest.raises(LeewayConnectionError, match="not Leeway"):
        run(main())


def test_allowed_spend_is_done_once_with_tx_hash(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            read = await g.run("policy_check", {"value_usd": 3})
            assert read.done and read.data["decision"] == "allow"
            o = await g.run("send_transaction", tx("0.001"), key="call_1")
            assert o.done and o.tx_hash and o.tx_hash.startswith("0x")
            assert fake.keys_seen == [key_of("send_transaction", tx("0.001"), "call_1")]
            again = await g.run("send_transaction", tx("0.001"), key="call_1")
            assert again == o.but(replayed=True) and fake.sends == 1 and len(fake.signing_calls()) == 1  # the same tool call: no second call
            assert not o.replayed and again.replayed  # served from the guard's record, and marked so
            seen = json.loads(again.to_model())
            assert seen["replayed"] is True and "nothing new was sent" in seen["replay_note"] and seen["tx_hash"] == o.tx_hash
    run(main())


def test_refused_spend(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            o = await g.run("send_transaction", tx("0.1"), key="call_cap")  # $300
            assert o.refused and "hard cap" in o.reason and fake.sends == 0
            assert '"refused_by_leeway"' in o.to_model()
    run(main())


def test_parked_then_owner_approves_then_done_once(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            p = await g.run("x402_pay", {"url": "https://m.example/report"}, key="call_p")
            assert p.parked and len(p.approval_id) == 16 and fake.sends == 0
            assert await g.status(p.approval_id) == "pending"
            still = await g.run("x402_pay", {"url": "https://m.example/report"}, key="call_p")
            assert still.parked and still.still_pending and still.approval_id == p.approval_id and fake.sends == 0
            fake.decide(p.approval_id, "approved")
            done = await g.run("x402_pay", {"url": "https://m.example/report"}, key="call_p")
            assert done.done and done.tx_hash and done.data["approved_by"] == p.approval_id and fake.sends == 1
            again = await g.run("x402_pay", {"url": "https://m.example/report"}, key="call_p")
            assert again.done and again.tx_hash == done.tx_hash and fake.sends == 1
            assert len(fake.read()["approvals"]) == 1  # one owner request
            k = key_of("x402_pay", {"url": "https://m.example/report"}, "call_p")
            assert set(fake.keys_seen) == {k}  # the approved retry carried the first call's key
    run(main())


def test_parked_then_denied_is_refused(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            p = await g.run("send_transaction", tx("0.003"), key="call_d")
            fake.decide(p.approval_id, "denied")
            o = await g.run("send_transaction", tx("0.003"), key="call_d")
            assert o.refused and "denied" in o.reason and fake.sends == 0
    run(main())


def test_wait_for_owner_polls_until_decided(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard(wait_for_owner=5, poll_interval=0.05) as g:
            p = await g.run("send_transaction", tx("0.003"), key="call_w")

            async def owner() -> None:
                await asyncio.sleep(0.3)
                fake.decide(p.approval_id, "approved")

            asyncio.ensure_future(owner())
            o = await g.run("send_transaction", tx("0.003"), key="call_w")
            assert o.done and fake.sends == 1
    run(main())


def test_new_identical_call_waits_on_the_same_approval(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            p = await g.run("send_transaction", tx("0.003"), key="call_a")
            twin = await g.run("send_transaction", tx("0.003"), key="call_b")
            assert twin.parked and twin.approval_id == p.approval_id and len(fake.read()["approvals"]) == 1
    run(main())


def test_timeout_then_reask_under_the_same_key_gets_the_recorded_outcome(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard(signing_timeout=0.5) as g:
            fake.write(delay_next=1.5)  # Leeway runs and records it, the answer comes after the client gave up
            o1 = await g.run("send_transaction", tx("0.001"), key="call_t")
            assert o1.failed and o1.unknown and "outcome unknown" in o1.reason
            assert "Nothing was signed or sent" not in o1.to_model()
            await asyncio.sleep(1.5)
            o2 = await g.run("send_transaction", tx("0.001"), key="call_t")
            assert o2.done and o2.tx_hash and o2.data["idempotency"]["state"] == "replayed"
            assert fake.sends == 1
            k = key_of("send_transaction", tx("0.001"), "call_t")
            assert fake.keys_seen == [k, k]
            o3 = await g.run("send_transaction", tx("0.001"), key="call_t")
            assert o3.tx_hash == o2.tx_hash and len(fake.signing_calls()) == 2  # remembered now: not asked a third time
    run(main())


def test_unknown_outcome_reasked_after_a_restart_with_a_file_store(fake: FakeLeeway, tmp_path: Any) -> None:
    store = tmp_path / "guard.json"

    async def first() -> None:
        async with fake.guard(signing_timeout=0.5, store=FileStore(store)) as g:
            fake.write(delay_next=1.5)
            o = await g.run("x402_pay", {"url": "https://m.example/item"}, key="call_r")
            assert o.unknown
            await asyncio.sleep(1.6)

    async def restarted() -> None:
        async with fake.guard(store=FileStore(store)) as g:  # a new process: new server connection, the store from disk
            o = await g.run("x402_pay", {"url": "https://m.example/item"}, key="call_r")
            assert o.done and o.tx_hash and fake.sends == 1

    run(first())
    run(restarted())


def test_new_tool_call_is_a_new_key(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            a = await g.run("send_transaction", tx("0.001"), key="call_x")
            b = await g.run("send_transaction", tx("0.001"), key="call_y")
            assert a.done and b.done and a.tx_hash != b.tx_hash and fake.sends == 2
            assert fake.keys_seen == [key_of("send_transaction", tx("0.001"), "call_x"), key_of("send_transaction", tx("0.001"), "call_y")]
            assert g.idempotency_key("send_transaction", tx("0.001"), "call_y") == fake.keys_seen[1]
    run(main())


def test_the_model_cannot_attach_an_approval_id_or_key(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            p = await g.run("send_transaction", tx("0.003"), key="call_m1")
            fake.decide(p.approval_id, "approved")
            sneaky = {**tx("0.003"), "approval_id": p.approval_id, "idempotency_key": "chosen-by-model"}
            o = await g.run("send_transaction", sneaky, key="call_m2")
            # a new tool call: the guard files nothing new and resumes the parked twin with the key it derived itself
            assert "chosen-by-model" not in fake.keys_seen
            assert o.done and fake.sends == 1
    run(main())


def test_parallel_identical_calls_reach_leeway_once(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            a, b = await asyncio.gather(g.run("send_transaction", tx("0.001"), key="call_par"), g.run("send_transaction", tx("0.001"), key="call_par"))
            assert sorted([a.replayed, b.replayed]) == [False, True]  # one sent, the other joined it (nothing new sent)
            assert a.but(replayed=False) == b.but(replayed=False) and fake.sends == 1 and len(fake.signing_calls()) == 1
    run(main())


def test_old_server_gets_no_key_and_one_warning(fake_old: FakeLeeway, caplog: Any) -> None:
    async def main() -> None:
        async with fake_old.guard() as g:
            await g.run("send_transaction", tx("0.001"), key="c1")
            await g.run("send_transaction", tx("0.0011"), key="c2")
    with caplog.at_level(logging.WARNING, logger="leeway_guard"):
        run(main())
    assert fake_old.keys_seen == [None, None]
    assert [r.getMessage() for r in caplog.records].count(next(r.getMessage() for r in caplog.records if OLD_SERVER_WARNING in r.getMessage())) == 1


class Broken:
    def __init__(self, exc: BaseException):
        self.exc = exc

    async def list_tools(self) -> list:
        return [{"name": "send_transaction", "inputSchema": {"type": "object", "properties": {"idempotency_key": {}}}}]

    async def call_tool(self, name: str, arguments: dict, *, timeout: float | None = None) -> Any:
        raise self.exc


def test_fail_closed_on_transport_errors() -> None:
    async def main() -> None:
        unreachable = await LeewayGuard(Broken(ConnectionRefusedError("[Errno 111] Connection refused"))).run("send_transaction", tx("1"), key="c")
        assert unreachable.refused and unreachable.unreachable and "nothing was sent" in unreachable.reason
        lost = await LeewayGuard(Broken(RuntimeError("Connection closed"))).run("send_transaction", tx("1"), key="c")
        assert lost.failed and lost.unknown and "idempotency key" in lost.reason
        read = await LeewayGuard(Broken(RuntimeError("boom"))).run("policy_check", {"value_usd": 1})
        assert read.refused
        assert await LeewayGuard(Broken(RuntimeError("x"))).status("ABCDEF0123456789") == "unknown"
    run(main())


# ---------------------------------------------------------------- red team AC-P1: a reused tool call id (port of the JS tests)

def test_reused_call_id_with_other_arguments_is_refused(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            first = await g.run("send_transaction", tx("0.001"), key="call-1")
            o = await g.run("send_transaction", tx("0.0015"), key="call-1")
            assert first.done and o.refused and "reused with other arguments; nothing was sent" in o.reason
            assert o.data is None and first.tx_hash not in o.to_model() and fake.sends == 1 and len(fake.signing_calls()) == 1
    run(main())


def test_another_tool_under_a_used_call_id_is_refused_without_the_outcome(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            first = await g.run("send_transaction", tx("0.001"), key="call-1")
            o = await g.run("policy_check", {"value_usd": 1}, key="call-1")
            assert o.refused and first.tx_hash not in o.to_model() and first.tx_hash not in json.dumps(o.to_dict())
    run(main())


def test_another_agents_call_under_the_same_call_id_gets_a_refusal(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:  # two agents sharing a guard whose frameworks both produce "call_0"
            ya = await g.run("send_transaction", tx("0.001"), key="call_0")
            other = {"chain": "base-sepolia", "to": "0x2222222222222222222222222222222222222222", "value": "0.0012"}
            yb = await g.run("send_transaction", other, key="call_0")
            assert ya.done and yb.refused and ya.tx_hash not in yb.to_model()
            assert not any(c["args"].get("to") == other["to"] for c in fake.signing_calls())
    run(main())


def test_reused_call_id_does_not_replace_a_parked_call(fake: FakeLeeway) -> None:
    async def main() -> None:
        async with fake.guard() as g:
            yp = await g.run("send_transaction", tx("0.003"), key="call_p")
            yq = await g.run("send_transaction", tx("0.004"), key="call_p")
            rec = g.recall("call_p")
            assert yp.parked and yq.refused and rec["parked"].approval_id == yp.approval_id and rec["canon"] == canonical_json(tx("0.003"))
            assert not any(c["args"].get("value") == "0.004" for c in fake.signing_calls()) and len(fake.read()["approvals"]) == 1
            fake.decide(yp.approval_id, "approved")
            yr = await g.run("send_transaction", tx("0.003"), key="call_p")
            assert yr.done and yr.data["approved_by"] == yp.approval_id and fake.sends == 1
    run(main())


# ---------------------------------------------------------------- red team AC-P2: a store that cannot be written after Leeway sent

def test_store_write_failure_after_send_returns_the_flagged_outcome(fake: FakeLeeway, tmp_path: Any, monkeypatch: Any, caplog: Any) -> None:
    import leeway_guard.store as store_mod

    real_replace = store_mod.os.replace
    blocked = {"on": False}

    def replace(src: Any, dst: Any) -> None:
        if blocked["on"]:
            raise PermissionError(13, "The process cannot access the file because it is being used by another process")
        real_replace(src, dst)

    monkeypatch.setattr(store_mod.os, "replace", replace)
    path = tmp_path / "guard.json"
    st = FileStore(path)

    async def main() -> None:
        async with fake.guard(store=st) as g:
            blocked["on"] = True
            o = await g.run("send_transaction", tx("0.001"), key="call_w1")  # must not raise after Leeway sent
            assert o.done and o.tx_hash and o.store_write_failed and fake.sends == 1
            again = await g.run("send_transaction", tx("0.001"), key="call_w1")
            assert again.done and again.tx_hash == o.tx_hash and fake.sends == 1 and len(fake.signing_calls()) == 1  # kept in memory
            assert "call_w1" not in FileStore(path) and st.dirty
            blocked["on"] = False
            assert st.flush() and "call_w1" in FileStore(path) and not st.dirty

    with caplog.at_level(logging.ERROR, logger="leeway_guard"):
        run(main())
    assert any("could not write the guard store" in r.getMessage() for r in caplog.records)


def test_a_custom_store_that_raises_never_raises_from_run(fake: FakeLeeway) -> None:
    class Broken(dict):
        def __setitem__(self, k: str, v: Any) -> None:
            raise OSError("disk full")

    async def main() -> None:
        async with fake.guard(store=Broken()) as g:
            o = await g.run("send_transaction", tx("0.001"), key="call_w2")
            assert o.done and o.store_write_failed and fake.sends == 1
    run(main())


@pytest.mark.skipif(sys.platform != "win32", reason="a reader without FILE_SHARE_DELETE blocks os.replace on Windows only")
def test_an_open_reader_on_windows_does_not_turn_a_spend_into_an_exception(fake: FakeLeeway, tmp_path: Any) -> None:
    path = tmp_path / "guard.json"
    st = FileStore(path)
    st["warm"] = {"at": 0}

    async def main() -> None:
        async with fake.guard(store=st) as g:
            with open(path, encoding="utf-8"):  # an editor, a scanner or a backup agent holding the file
                o = await g.run("send_transaction", tx("0.001"), key="call_w3")
            assert o.done and o.store_write_failed and fake.sends == 1
            await g.run("send_transaction", tx("0.0011"), key="call_w4")  # the next write carries both records
            assert {"call_w3", "call_w4"} <= set(FileStore(path))
    run(main())


def test_partial_batch_is_failed_with_the_sent_hashes_and_never_sent_again(fake: FakeLeeway) -> None:
    """Leeway 1.1.0 "partial": an earlier step of a sequential batch was sent and a later one refused. Failed with
    partial=True (as the JS adapters), the sent hashes kept, and the same tool call is answered from the record: the
    batch is never sent again, under its own key or as a new key behind the model's back."""
    batch = {**tx("0"), "data": "0xbatch"}

    async def main() -> None:
        async with fake.guard() as g:
            o = await g.run("send_transaction", batch, key="call_partial")
            assert o.failed and o.partial and not o.done and not o.unknown
            assert o.reason.startswith("partial: step 2 was refused") and "stays on chain" in o.reason
            assert len(o.sent_hashes) == 1 and o.sent_hashes[0].startswith("0x") and o.sent_hashes[0] in o.to_model()
            assert "nothing was sent" not in o.to_model().lower()
            again = await g.run("send_transaction", batch, key="call_partial")
            assert again.partial and again.sent_hashes == o.sent_hashes
            assert fake.sends == 1 and len(fake.signing_calls()) == 1  # the same tool call: no second call to Leeway
            assert fake.keys_seen == [key_of("send_transaction", batch, "call_partial")]
    run(main())
