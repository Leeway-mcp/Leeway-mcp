"""Reading Leeway's answers: the same rules as the JS adapters' classifyToolResult."""
from __future__ import annotations

import json

from leeway_guard import Outcome, approval_prompt, classify_tool_result


def text(obj: object, is_error: bool = False) -> dict:
    return {"content": [{"type": "text", "text": obj if isinstance(obj, str) else json.dumps(obj)}], "isError": is_error}


def test_done_with_tx_hash() -> None:
    o = classify_tool_result("send_transaction", text({"status": "sent", "hash": "0xabc"}))
    assert o.status == "done" and o.tx_hash == "0xabc"
    paid = classify_tool_result("x402_pay", text({"status": "paid", "receipt": {"transaction": "0xdef"}}))
    assert paid.done and paid.tx_hash == "0xdef"


def test_parked_with_approval_id() -> None:
    o = classify_tool_result("x402_pay", text({"status": "pending_approval", "approval_id": "abcdef0123456789", "reasons": ["over the limit"], "expires_at": "t"}))
    assert o.parked and o.approval_id == "ABCDEF0123456789" and o.reason == "over the limit" and o.expires_at == "t"
    model = json.loads(o.to_model())
    assert model["status"] == "pending_owner_approval" and "you cannot" in model["note"]
    assert "ABCDEF0123456789" in approval_prompt(o)


def test_parked_without_usable_id_is_refused() -> None:
    assert classify_tool_result("x402_pay", text({"status": "pending_approval", "approval_id": "nope"})).refused


def test_refused_with_reason() -> None:
    o = classify_tool_result("send_transaction", text({"status": "blocked", "reason": "above the hard cap", "policy": {"reasons": ["$300 > $50"]}}))
    assert o.refused and o.reason == "above the hard cap: $300 > $50"
    assert json.loads(o.to_model())["status"] == "refused_by_leeway"
    err = classify_tool_result("send_transaction", text("Error: execution is turned off (LEEWAY_EXECUTION=off)", is_error=True))
    assert err.refused and err.reason.startswith("execution is turned off")


def test_still_pending_answer_is_parked() -> None:
    o = classify_tool_result("send_transaction", text({"status": "blocked", "reason": "approval ABCDEF0123456789 is pending: the owner has not decided"}))
    assert o.parked and o.still_pending and o.approval_id == "ABCDEF0123456789"


def test_idempotency_refusals_are_outcome_unknown() -> None:
    for state in ("in_flight", "unknown", "conflict", "store_unreadable", "store_full"):
        o = classify_tool_result("send_transaction", text({"status": "blocked", "reason": "r", "idempotency": {"state": state}}))
        assert o.failed and o.unknown and o.idempotency == state
        assert "Nothing was signed or sent" not in o.to_model()
    replayed_error = classify_tool_result("x402_pay", text("Error: merchant gone (the recorded outcome, replayed; nothing was run again)", is_error=True))
    assert replayed_error.failed and replayed_error.unknown
    committed = classify_tool_result("send_transaction", text({"status": "failed", "reason": "x", "commit_failed": True}))
    assert committed.unknown and committed.idempotency == "commit_failed"


def test_unreadable_answers_fail_closed_for_signing_tools() -> None:
    assert classify_tool_result("send_transaction", text("not json")).refused
    assert classify_tool_result("send_transaction", None).refused
    assert classify_tool_result("send_transaction", {"nothing": 1}).refused
    read = classify_tool_result("policy_check", text("plain text"))
    assert read.done and read.data == "plain text"


def test_failed_after_decision() -> None:
    o = classify_tool_result("x402_pay", text({"status": "payment_failed", "reason": "merchant refused"}))
    assert o.failed and not o.unknown and o.reason == "merchant refused"


def test_sdk_model_attributes_are_read() -> None:
    class Text:
        type = "text"
        text = json.dumps({"status": "sent", "tx_hash": "0x1"})

    class Result:  # an mcp 2.x CallToolResult (snake_case attributes)
        content = [Text()]
        is_error = False

    assert classify_tool_result("send_transaction", Result()).tx_hash == "0x1"


def test_round_trip_through_dict() -> None:
    o = classify_tool_result("x402_pay", text({"status": "pending_approval", "approval_id": "ABCDEF0123456789", "reasons": ["a", "b"]}))
    assert Outcome.from_dict(json.loads(json.dumps(o.to_dict()))) == o


def test_partial_batch_is_failed_never_done() -> None:
    res = {"status": "partial", "reason": "policy_violation", "broadcast": "partial", "refused_step": 2,
           "steps": [{"hash": "0xaaa", "onchain_status": "confirmed"}, {"user_op_hash": "0xbbb"}],
           "note": "step 3 was refused before it was sent (policy_violation), but the earlier steps were sent and stay on chain: 0xaaa, 0xbbb."}
    o = classify_tool_result("execute_swap", text(res))
    assert o.failed and o.partial and not o.unknown and o.reason.startswith("partial: step 3 was refused")
    assert o.sent_hashes == ("0xaaa", "0xbbb") and o.data["refused_step"] == 2
    model = json.loads(o.to_model())
    assert model["status"] == "failed" and model["details"]["steps"][0]["hash"] == "0xaaa"
    bare = classify_tool_result("execute_swap", text({"status": "partial"}))
    assert bare.failed and bare.partial and bare.reason == "partial: an earlier step was sent, a later one was refused" and bare.sent_hashes == ()
    assert Outcome.from_dict(o.to_dict()).partial
