"""A fake Leeway MCP server for the offline tests: newline-delimited JSON-RPC over stdio, standard library only.

It answers like leeway-mcp 1.0.x for the shapes the guard reads (serverInfo.name "leeway-mcp", the signing tools with
`approval_id` and `idempotency_key` in their schemas, `approval_status`, `policy_check`) and keeps its state in a JSON
file (`FAKE_LEEWAY_STATE`) so a test can approve as the owner, count sends, and restart the server:

- send_transaction: `value` in ETH at $3000. Up to $5 it is sent (a deterministic tx hash); above $5 and up to $50 it is
  parked for the owner (16-hex approval id); above $50 it is blocked (hard cap).
- send_transaction with `data` "0xbatch": a sequential batch whose first step (an exact approve) is sent and whose second
  step is refused before it is sent: Leeway 1.1.0's `status: "partial"` (recorded under the key like any outcome).
- x402_pay: `url` ending in /report is $0.80 and parked; /dataset is $60 and blocked; anything else $0.10, paid.
- idempotency keys: the outcome is recorded under the key, bound to the arguments; the same key again replays it
  (`idempotency.state: "replayed"`), other arguments are a conflict; a parked call keeps its approval id; presenting the
  approval id runs the approved retry once (`approval X is pending` before the owner decided).
- `delay_next` in the state file: the next signing call is recorded, then answered only after that many seconds (the
  client times out first: "outcome unknown").
- `FAKE_LEEWAY_NO_KEYS=1`: a server before 1.0.1 (no idempotency_key in the schemas, keys ignored).
- `FAKE_LEEWAY_NAME`: another serverInfo name (not Leeway).
- simulate_tx (read-only): echoes `from` and `to` (a parameter named with a Python keyword).
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
import time
from typing import Any

STATE = os.environ["FAKE_LEEWAY_STATE"]
NO_KEYS = os.environ.get("FAKE_LEEWAY_NO_KEYS") == "1"
NAME = os.environ.get("FAKE_LEEWAY_NAME", "leeway-mcp")


def load() -> dict[str, Any]:
    try:
        with open(STATE, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save(s: dict[str, Any]) -> None:
    tmp = STATE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(s, f)
    os.replace(tmp, STATE)


def schema(props: dict[str, Any], required: list[str]) -> dict[str, Any]:
    p = dict(props)
    p["approval_id"] = {"type": "string", "description": "the owner's approval id (adapter only)"}
    if not NO_KEYS:
        p["idempotency_key"] = {"type": "string", "description": "1 to 128 characters"}
    return {"type": "object", "properties": p, "required": required, "$schema": "http://json-schema.org/draft-07/schema#"}


TOOLS = [
    {"name": "policy_check", "description": "Check a payment against the policy (read-only).",
     "inputSchema": {"type": "object", "properties": {"value_usd": {"type": "number"}, "merchant": {"type": "string"}}, "required": ["value_usd"]}},
    {"name": "simulate_tx", "description": "Simulate a transaction (read-only). Its `from` is a Python keyword.",
     "inputSchema": {"type": "object", "properties": {"from": {"type": "string"}, "to": {"type": "string"}, "value": {"type": "string"}}, "required": ["to"]}},
    {"name": "approval_status", "description": "The owner's decision on an approval (read-only).",
     "inputSchema": {"type": "object", "properties": {"approval_id": {"type": "string"}}, "required": ["approval_id"]}},
    {"name": "send_transaction", "description": "Send a transaction through Leeway's policy.",
     "inputSchema": schema({"chain": {"type": "string"}, "to": {"type": "string"}, "value": {"type": "string"}, "data": {"type": "string"}}, ["chain", "to", "value"])},
    {"name": "x402_pay", "description": "Pay an x402 URL through Leeway's policy.",
     "inputSchema": schema({"url": {"type": "string"}}, ["url"])},
]


def usd_of(tool: str, args: dict[str, Any]) -> float:
    if tool == "send_transaction":
        return float(args.get("value", "0")) * 3000
    url = str(args.get("url", ""))
    return 0.8 if url.endswith("/report") else 60.0 if url.endswith("/dataset") else 0.1


def canon(v: Any) -> str:
    return json.dumps(v, sort_keys=True, separators=(",", ":"))


def execute(s: dict[str, Any], tool: str, args: dict[str, Any], approval_id: str | None) -> dict[str, Any]:
    usd = usd_of(tool, args)
    if approval_id:
        a = s.setdefault("approvals", {}).get(approval_id)
        if not a or a["params"] != canon(args):
            return {"status": "blocked", "reason": f"approval {approval_id} was granted for different parameters"}
        if a["status"] == "pending":
            return {"status": "blocked", "reason": f"approval {approval_id} is pending: the owner has not decided"}
        if a["status"] != "approved":
            return {"status": "blocked", "reason": f"approval {approval_id} is {a['status']}"}
        if a.get("used"):
            return {"status": "blocked", "reason": f"approval {approval_id} was already used"}
        a["used"] = True
        return sent(s, tool, args, usd, approved_by=approval_id)
    if tool == "send_transaction" and args.get("data") == "0xbatch":
        s["sends"] = s.get("sends", 0) + 1
        h = "0x" + hashlib.sha256(f"approve-{s['sends']}-{canon(args)}".encode()).hexdigest()
        return {"status": "partial", "reason": "policy_violation: the signer's policy refused step 2", "broadcast": "partial",
                "steps": [{"hash": h, "onchain_status": "confirmed"}], "refused_step": 2,
                "note": f"step 2 was refused before it was sent (policy_violation), but the earlier step was sent and stays on chain: {h}. They are recorded in the ledger. Check the explorer before a new attempt; fix the cause, then retry."}
    if usd > 50:
        return {"status": "blocked", "reason": "above the hard cap", "policy": {"decision": "deny", "reasons": [f"${usd:g} is above the $50 hard cap"]}}
    if usd > 5 or (tool == "x402_pay" and usd > 0.5):
        n = len(s.setdefault("approvals", {})) + 1
        aid = hashlib.sha256(f"approval-{n}".encode()).hexdigest()[:16].upper()
        s["approvals"][aid] = {"status": "pending", "params": canon(args), "tool": tool, "used": False}
        return {"status": "pending_approval", "approval_id": aid, "reasons": [f"${usd:g} is above the per-transaction limit"], "expires_at": "2026-12-07T12:15:00Z"}
    return sent(s, tool, args, usd)


def sent(s: dict[str, Any], tool: str, args: dict[str, Any], usd: float, approved_by: str = "policy") -> dict[str, Any]:
    s["sends"] = s.get("sends", 0) + 1
    h = "0x" + hashlib.sha256(f"tx-{s['sends']}-{canon(args)}".encode()).hexdigest()
    if tool == "x402_pay":
        return {"status": "paid", "http_status": 200, "receipt": {"transaction": h}, "value_usd": usd, "approved_by": approved_by}
    return {"status": "sent", "hash": h, "tx_hash": h, "value_usd": usd, "approved_by": approved_by}


def call_tool(name: str, args: dict[str, Any]) -> dict[str, Any]:
    s = load()
    s.setdefault("calls", []).append({"tool": name, "args": dict(args)})
    if name == "policy_check":
        save(s)
        v = float(args.get("value_usd", 0))
        decision = "deny" if v > 50 else "needs_approval" if v > 5 else "allow"
        return text({"decision": decision, "value_usd": v})
    if name == "simulate_tx":
        save(s)
        return text({"simulated": True, "from": args.get("from"), "to": args.get("to")})
    if name == "approval_status":
        a = s.get("approvals", {}).get(str(args.get("approval_id", "")).upper())
        save(s)
        if not a:
            return {"content": [{"type": "text", "text": "Error: unknown approval id"}], "isError": True}
        return text({"approval_id": args["approval_id"], "status": a["status"], "used": a.get("used", False)})
    key = None if NO_KEYS else args.pop("idempotency_key", None)
    args.pop("idempotency_key", None)
    approval_id = args.pop("approval_id", None)
    s.setdefault("keys_seen", []).append(key)
    delay = s.pop("delay_next", 0)
    if key:
        rec = s.setdefault("idem", {}).get(key)
        if rec:
            if rec["tool"] != name or rec["params"] != canon(args):
                save(s)
                return text({"status": "blocked", "reason": f'idempotency key "{key}" was already used for a different call ({rec["tool"]})', "idempotency": {"key": key, "state": "conflict"}})
            parked = rec["outcome"].get("status") == "pending_approval"
            if not (parked and approval_id):
                save(s)
                return text({**rec["outcome"], "idempotency": {"key": key, "state": "replayed"}, "note": "Replayed: the recorded outcome of an earlier call with this key; nothing was signed again."})
            if approval_id != rec["outcome"].get("approval_id"):
                save(s)
                return text({"status": "blocked", "reason": f"idempotency key \"{key}\" is parked as approval {rec['outcome']['approval_id']}, not {approval_id}", "idempotency": {"key": key, "state": "conflict"}})
    out = execute(s, name, args, approval_id)
    if key:
        # a retry the owner has not approved yet leaves the key parked; anything else is the recorded outcome
        if not (approval_id and out.get("status") == "blocked"):
            s["idem"][key] = {"tool": name, "params": canon(args), "outcome": out}
    save(s)
    if delay:
        time.sleep(float(delay))
    return text(out)


def text(obj: dict[str, Any]) -> dict[str, Any]:
    return {"content": [{"type": "text", "text": json.dumps(obj)}], "isError": False}


def reply(msg_id: Any, result: Any = None, error: Any = None) -> None:
    m: dict[str, Any] = {"jsonrpc": "2.0", "id": msg_id}
    if error is not None:
        m["error"] = error
    else:
        m["result"] = result
    sys.stdout.write(json.dumps(m) + "\n")
    sys.stdout.flush()


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        msg = json.loads(line)
        method, msg_id = msg.get("method"), msg.get("id")
        if msg_id is None:
            continue  # a notification
        if method == "initialize":
            pv = (msg.get("params") or {}).get("protocolVersion") or "2025-06-18"
            reply(msg_id, {"protocolVersion": pv, "capabilities": {"tools": {"listChanged": False}}, "serverInfo": {"name": NAME, "version": "1.0.2"}})
        elif method == "tools/list":
            reply(msg_id, {"tools": TOOLS})
        elif method == "tools/call":
            p = msg.get("params") or {}
            reply(msg_id, call_tool(p.get("name"), dict(p.get("arguments") or {})))
        elif method == "ping":
            reply(msg_id, {})
        else:
            reply(msg_id, error={"code": -32601, "message": f"Method not found: {method}"})


if __name__ == "__main__":
    main()
