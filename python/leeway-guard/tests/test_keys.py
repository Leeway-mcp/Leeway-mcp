"""Idempotency keys: the cross-language vectors (generated from the JS adapters) and the argument/schema rules."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from leeway_guard import canonical_json, idempotency_key_for, model_args, model_schema

VECTORS = json.loads((Path(__file__).parent / "vectors" / "idempotency-keys.json").read_text(encoding="utf-8"))["cases"]


def test_there_are_vectors() -> None:
    assert len(VECTORS) >= 12


@pytest.mark.parametrize("case", VECTORS, ids=[c["name"] for c in VECTORS])
def test_keys_equal_the_js_adapters(case: dict) -> None:
    canon = canonical_json(model_args(json.loads(case["args_json"])))
    assert canon == case["canonical"]
    assert idempotency_key_for(case["tool"], canon, case["call_id"]) == case["key"]


def test_key_shape_fits_leeway_rule() -> None:
    k = idempotency_key_for("x402_pay", "{}", "call_1")
    assert k.startswith("lw1-") and len(k) == 44 and all(c in "0123456789abcdef" for c in k[4:])


def test_new_call_id_new_key_same_call_id_same_key() -> None:
    c = canonical_json({"url": "u"})
    assert idempotency_key_for("x402_pay", c, "a") == idempotency_key_for("x402_pay", c, "a")
    assert idempotency_key_for("x402_pay", c, "a") != idempotency_key_for("x402_pay", c, "b")
    assert idempotency_key_for("x402_pay", c, "a") != idempotency_key_for("send_transaction", c, "a")


def test_canonical_json_rejects_what_is_not_json() -> None:
    with pytest.raises(TypeError):
        canonical_json({1: "x"})
    with pytest.raises(TypeError):
        canonical_json({"x": object()})
    assert canonical_json((1, 2)) == "[1,2]"
    assert canonical_json(float("nan")) == "null"


def test_model_args_strips_what_only_the_guard_attaches() -> None:
    assert model_args({"url": "u", "approval_id": "A", "idempotency_key": "k", "leeway": {}}) == {"url": "u"}
    assert model_args(None) == {} and model_args([1]) == {}


def test_model_schema_hides_approval_id_and_key() -> None:
    s = model_schema({"$schema": "x", "type": "object", "properties": {"url": {"type": "string"}, "approval_id": {}, "idempotency_key": {}},
                      "required": ["url", "approval_id"]})
    assert s == {"type": "object", "properties": {"url": {"type": "string"}}, "required": ["url"], "additionalProperties": False}
    assert model_schema(None) == {"type": "object", "properties": {}, "additionalProperties": False}
