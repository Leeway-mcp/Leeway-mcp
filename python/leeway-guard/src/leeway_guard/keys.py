"""Canonical JSON and idempotency keys, byte for byte the same as the JS adapters (`leeway-mcp/adapters`).

A key derived here for one framework tool call equals the key `idempotencyKeyFor(tool, canonicalJson(args), callId)`
gives in JS, so Leeway records one outcome per tool call whichever language asked. The shared test vectors live in
`tests/vectors/idempotency-keys.json` and are checked by both test suites.
"""
from __future__ import annotations

import copy
import hashlib
import math
import re
from typing import Any, Mapping

__all__ = ["canonical_json", "idempotency_key_for", "model_args", "model_schema", "ATTACHED_BY_GUARD"]

#: Arguments only the guard attaches; removed from what the model sends and from the schemas it sees.
ATTACHED_BY_GUARD = ("approval_id", "idempotency_key")
_STRIPPED_ARGS = ("approval_id", "idempotency_key", "leeway")

_MAX_SAFE = 2**53
_LONE_SURROGATE = re.compile("[\ud800-\udfff]")
_ESCAPES = {'"': '\\"', "\\": "\\\\", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t"}


def _js_string(s: str) -> str:
    """`JSON.stringify(s)` (ES2019 well-formed): control characters and lone surrogates escaped, the rest raw."""
    out = ['"']
    for ch in s:
        o = ord(ch)
        if ch in _ESCAPES:
            out.append(_ESCAPES[ch])
        elif o < 0x20 or 0xD800 <= o <= 0xDFFF:
            out.append(f"\\u{o:04x}")
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def _js_number(x: int | float) -> str:
    """`JSON.stringify(n)` for a JS number: ECMAScript Number::toString on the shortest round-trip digits."""
    if isinstance(x, int):
        if -_MAX_SAFE <= x <= _MAX_SAFE:
            return str(x)
        try:
            x = float(x)  # what JSON.parse makes of it in JS
        except OverflowError:
            return "null"
    if math.isnan(x) or math.isinf(x):
        return "null"
    if x == 0:
        return "0"  # -0 too
    sign = "-" if x < 0 else ""
    mantissa, _, exp_text = repr(abs(x)).partition("e")
    int_part, _, frac_part = mantissa.partition(".")
    all_digits = int_part + frac_part
    stripped = all_digits.lstrip("0")
    lead = len(all_digits) - len(stripped)
    digits = stripped.rstrip("0") or "0"
    n = len(int_part) + (int(exp_text) if exp_text else 0) - lead  # value = 0.digits x 10^n
    k = len(digits)
    if k <= n <= 21:
        return sign + digits + "0" * (n - k)
    if 0 < n <= 21:
        return sign + digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return sign + "0." + "0" * (-n) + digits
    e = n - 1
    exp = ("+" if e >= 0 else "-") + str(abs(e))
    return sign + (digits if k == 1 else digits[0] + "." + digits[1:]) + "e" + exp


def _utf16_key(s: str) -> bytes:
    # Array.prototype.sort compares UTF-16 code units; big-endian UTF-16 bytes sort the same way
    return s.encode("utf-16-be", "surrogatepass")


def canonical_json(value: Any) -> str:
    """Deterministic JSON with sorted keys, identical to the JS adapters' `canonicalJson`.

    Numbers are written the way JavaScript writes them (`5.0` -> `5`, `1e21` -> `1e+21`, `1e-07` -> `1e-7`, an integer
    beyond 2^53 as the double JS would read), keys are sorted by UTF-16 code units and strings are escaped like
    `JSON.stringify`. Only JSON values are accepted (dict with str keys, list/tuple, str, int, float, bool, None).
    """
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return _js_string(value)
    if isinstance(value, (int, float)):
        return _js_number(value)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonical_json(v) for v in value) + "]"
    if isinstance(value, Mapping):
        for k in value:
            if not isinstance(k, str):
                raise TypeError(f"canonical_json: object keys must be strings, not {type(k).__name__}")
        keys = sorted(value.keys(), key=_utf16_key)
        return "{" + ",".join(_js_string(k) + ":" + canonical_json(value[k]) for k in keys) + "}"
    raise TypeError(f"canonical_json: {type(value).__name__} is not a JSON value")


def _utf8(s: str) -> bytes:
    # Node's hash.update(string) encodes a lone surrogate as U+FFFD
    return _LONE_SURROGATE.sub("�", s).encode("utf-8")


def idempotency_key_for(tool: str, canonical_args: str, call_id: str) -> str:
    """Leeway's idempotency key of one framework tool call (`lw1-` + 40 hex characters).

    The tool, its canonical arguments (`canonical_json(model_args(args))`) and the framework's tool call id, hashed with
    SHA-256: the same function as the JS adapters' `idempotencyKeyFor`, so the keys match across languages.
    """
    return "lw1-" + hashlib.sha256(_utf8(f"{tool}\n{canonical_args}\n{call_id}")).hexdigest()[:40]


def model_args(args: Any) -> dict[str, Any]:
    """The arguments as the model gave them, without `approval_id`, `idempotency_key` and `leeway`.

    Only the guard attaches an approval id (the one Leeway gave it for this exact call) and an idempotency key (derived
    from the framework's tool call id, never chosen by the model). Anything that is not an object becomes `{}`.
    """
    if not isinstance(args, Mapping):
        return {}
    return {k: v for k, v in args.items() if k not in _STRIPPED_ARGS}


def model_schema(schema: Any) -> dict[str, Any]:
    """A tool's JSON Schema as the model sees it: no `approval_id` / `idempotency_key`, no extra properties."""
    s: dict[str, Any] = copy.deepcopy(dict(schema)) if isinstance(schema, Mapping) else {"type": "object", "properties": {}}
    props = s.get("properties")
    if isinstance(props, dict):
        for k in ATTACHED_BY_GUARD:
            props.pop(k, None)
    if isinstance(s.get("required"), list):
        s["required"] = [r for r in s["required"] if r not in ATTACHED_BY_GUARD]
    s.pop("$schema", None)
    s.setdefault("type", "object")
    if not isinstance(s.get("properties"), dict):
        s["properties"] = {}
    s["additionalProperties"] = False
    return s
