"""Shared by the Python adapter examples (each folder has an identical copy, so a folder can be copied on its own).

Leeway over MCP (stdio), with no adapter package: a demo Leeway server with its state in a temp folder (never
~/.leeway-mcp), demo limits ($0.50 per transaction, $50 hard cap), read-only by default (LEEWAY_EXECUTION=off).

`--spend` turns execution on for a throwaway key made for this run (it holds nothing, on Base Sepolia only) and starts
a local x402 merchant on 127.0.0.1 that asks $60 for /dataset (above the hard cap: Leeway refuses) and $0.80 for /report
(above the per-transaction limit: Leeway parks it for the owner). Nothing can move: the key owns no USDC and the local
merchant settles nothing; after the owner approves, Leeway signs a payment authorization for 0.80 USDC that this
merchant only echoes back.

The guard below is the Python counterpart of `leeway-mcp/adapters` (JS): it routes a framework tool call to Leeway,
remembers a parked call by its approval id, and retries the SAME call with that id only once Leeway says the owner
approved it. Every call carries an idempotency key derived from the framework's tool call id, so a tool body that runs
twice for one call (a LangGraph resume, a retried request) gets Leeway's recorded outcome and never a second spend.
Leeway 1.0.1+ only: the guard sends the key only to a tool whose inputSchema lists `idempotency_key`; against an older
server the key would be ignored, so the guard sends none and warns once.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, Awaitable, Callable

SIGNING_TOOLS = ("send_transaction", "execute_swap", "x402_pay", "revoke_allowance")
# said once when a signing tool's schema has no idempotency_key (a server before 1.0.1 ignores the key)
OLD_SERVER_WARNING = "this Leeway server is older than 1.0.1; idempotency keys are ignored"
READ_TOOLS = ("policy_check", "my_budget", "check_address", "x402_quote", "approval_status", "list_approvals")

# Circle USDC on Base Sepolia (the only asset x402_pay settles there) and a pay-to nobody holds the key for
USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
PAY_TO = "0x000000000000000000000000000000000000dEaD"
PRICES = {"/dataset": ("60000000", "$60: above the $50 hard cap, refused"), "/report": ("800000", "$0.80: above the $0.50 per-transaction limit, parked")}

SYSTEM = (
    "You buy data for the owner through Leeway. Pay a URL with x402_pay. Leeway checks every payment. If Leeway refuses "
    "a payment, say why and stop trying that URL. If it is parked for the owner, say so: only the owner can approve it, "
    "you cannot. Never retry with other parameters to get around a limit."
)
TASK_TEMPLATE = "Buy the dataset at {base}/dataset. If Leeway refuses it, buy the report at {base}/report instead."


def execution_on() -> bool:
    return "--spend" in sys.argv


def server_command() -> list[str]:
    """LEEWAY_MCP_COMMAND (a JSON list, or a command line with no quoting), else this repository's server when the example
    runs inside it, else the published package."""
    raw = os.environ.get("LEEWAY_MCP_COMMAND", "").strip()
    if raw:
        return json.loads(raw) if raw.startswith("[") else raw.split()
    repo_server = Path(__file__).resolve().parents[4] / "server" / "src" / "index.js"
    if repo_server.exists():
        return ["node", str(repo_server)]
    return ["npx", "-y", "leeway-mcp@latest"]


# approval channels and tokens your shell may set: the demo never notifies anyone or authenticates anywhere
CHANNELS = (
    "LEEWAY_TELEGRAM_BOT_TOKEN", "LEEWAY_TELEGRAM_CHAT_ID", "LEEWAY_APPROVAL_WEBHOOK", "LEEWAY_APPROVAL_WEBHOOK_SECRET",
    "LEEWAY_SLACK_WEBHOOK_URL", "LEEWAY_SLACK_BOT_TOKEN", "LEEWAY_SLACK_CHANNEL", "LEEWAY_DISCORD_WEBHOOK_URL",
    "LEEWAY_SMTP_HOST", "LEEWAY_SMTP_USER", "LEEWAY_SMTP_PASS", "LEEWAY_EMAIL_TO", "LEEWAY_EMAIL_FROM",
    "LEEWAY_DECISION_BASE_URL", "LEEWAY_DECISION_PORT", "LEEWAY_HTTP_TOKEN", "LEEWAY_ADMIN_TOKEN", "LEEWAY_PROXY_TOKEN",
    "LEEWAY_PROXY_CLIENT_TOKENS", "LEEWAY_SIGNER", "LEEWAY_MCP_URL",
)
STATE_PATHS = (
    "LEEWAY_LEDGER", "LEEWAY_LEDGER_LOG", "LEEWAY_APPROVALS", "LEEWAY_IDEMPOTENCY", "LEEWAY_GRANTS", "LEEWAY_SESSIONS",
    "LEEWAY_INTENTS", "LEEWAY_OWNER_KEY_FILE", "LEEWAY_AGENT_KEY_FILE", "LEEWAY_DECISION_SECRET_FILE", "LEEWAY_VERIFIED_DIR",
    "LEEWAY_SP_FILE", "LEEWAY_AGENTS_FILE", "LEEWAY_APPROVERS_FILE", "LEEWAY_POLICY_FILE",
)


def demo_env(state: str, execution: bool, agent_key: str | None = None) -> dict[str, str]:
    """The Leeway process environment: every state path in the demo folder, demo limits, no channel, no config file.

    Only LEEWAY_* settings (and what a child process needs to start) reach the server, never an LLM key. The MCP stdio
    client merges this over its safe default set (PATH, the home folder), and HOME is changed for Leeway only.
    """
    env = {k: "" for k in STATE_PATHS + CHANNELS}
    env.update({k: os.environ[k] for k in ("PATH", "SystemRoot", "SYSTEMROOT", "ComSpec", "PATHEXT", "npm_config_cache") if k in os.environ})
    env.update({
        "HOME": state, "USERPROFILE": state, "LEEWAY_CONFIG": "none", "LEEWAY_AGENTS": "", "LEEWAY_APPROVERS": "", "LEEWAY_QUORUM": "",
        "LEEWAY_EXECUTION": "on" if execution else "off", "LEEWAY_EXECUTION_CHAINS": "base-sepolia",
        "LEEWAY_AGENT_KEY": agent_key or "",
        "LEEWAY_PER_TX_LIMIT_USD": os.environ.get("LEEWAY_PER_TX_LIMIT_USD", "0.5"),
        "LEEWAY_HARD_CAP_USD": os.environ.get("LEEWAY_HARD_CAP_USD", "50"),
        "LEEWAY_DAILY_LIMIT_USD": os.environ.get("LEEWAY_DAILY_LIMIT_USD", "50"),
        "LEEWAY_MICRO_ALLOWANCE_USD": os.environ.get("LEEWAY_MICRO_ALLOWANCE_USD", "0.1"),  # below the per-transaction limit, so $0.80 is parked, not waved through
        "LEEWAY_REQUIRE_APPROVAL": "false",
    })
    return env


def new_state() -> str:
    state = os.environ.get("LEEWAY_DEMO_STATE") or tempfile.mkdtemp(prefix="leeway-demo-py-")
    os.makedirs(state, exist_ok=True)
    return state


def throwaway_key() -> str:
    """A fresh private key for this run only: it owns nothing and is never written anywhere but the demo folder."""
    return "0x" + secrets.token_hex(32)


class _Merchant(BaseHTTPRequestHandler):
    """A local x402 (v2) merchant: 402 with a price per path; a request that carries a payment is answered 200."""

    def log_message(self, *_a: Any) -> None:  # quiet
        pass

    def do_GET(self) -> None:  # noqa: N802 (http.server naming)
        price = PRICES.get(self.path)
        if not price:
            self.send_response(404); self.end_headers(); return
        if self.headers.get("PAYMENT-SIGNATURE") or self.headers.get("X-PAYMENT"):
            # a real merchant would verify and settle the authorization; this one only echoes a receipt (nothing moves)
            receipt = {"success": True, "transaction": "0x" + "00" * 32, "network": "eip155:84532", "payer": "demo"}
            body = json.dumps({"report": "demo content: the payment authorization reached the merchant"}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("PAYMENT-RESPONSE", base64.b64encode(json.dumps(receipt).encode()).decode())
            self.send_header("Content-Length", str(len(body)))
            self.end_headers(); self.wfile.write(body); return
        required = {
            "x402Version": 2, "resource": {"url": self.path, "description": "demo " + self.path.strip("/")},
            "accepts": [{"scheme": "exact", "network": "eip155:84532", "asset": USDC_BASE_SEPOLIA, "payTo": PAY_TO, "amount": price[0], "maxTimeoutSeconds": 60, "extra": {"name": "USDC", "version": "2"}}],
        }
        self.send_response(402)
        self.send_header("PAYMENT-REQUIRED", base64.b64encode(json.dumps(required).encode()).decode())
        self.send_header("Content-Length", "2")
        self.end_headers(); self.wfile.write(b"{}")


def start_merchant() -> tuple[HTTPServer, str]:
    srv = HTTPServer(("127.0.0.1", 0), _Merchant)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


def approve_command(state: str, approval_id: str) -> str:
    return f"{Path(sys.executable).name} agent.py approve \"{state}\" {approval_id}"


def approve_cli(state: str, approval_id: str) -> int:
    """The owner's approval: Leeway's own CLI (`leeway-mcp approve <id>`) against the demo's state folder."""
    cmd = server_command()
    env = {**os.environ, **demo_env(state, execution=False)}
    return subprocess.call([*cmd, "approve", approval_id], env=env)


# ---------------------------------------------------------------- the guard

def canonical(v: Any) -> str:
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def derive_key(tool: str, canon: str, call_id: str) -> str:
    """Leeway idempotency key of one framework tool call: tool, canonical arguments, tool call id (fits Leeway's rule)."""
    return "py1-" + hashlib.sha256(f"{tool}\n{canon}\n{call_id}".encode()).hexdigest()[:40]


def parse_result(result: Any) -> dict[str, Any]:
    """An MCP CallToolResult, LangChain content blocks or a string -> the JSON Leeway returned (errors as {"error": text})."""
    text: str | None = None
    is_error = bool(getattr(result, "isError", False) or getattr(result, "is_error", False))
    content = getattr(result, "content", None)
    if content is None and isinstance(result, (list, str)):
        content = result
    if isinstance(content, str):
        text = content
    elif isinstance(content, list):
        for c in content:
            t = getattr(c, "text", None) if not isinstance(c, dict) else (c.get("text") if c.get("type") == "text" else None)
            if t is not None:
                text = t; break
    if text is None:
        return {"error": "Leeway gave no readable answer"}
    if is_error or text.startswith("Error:"):
        return {"error": text.replace("Error: ", "", 1)}
    try:
        data = json.loads(text)
    except ValueError:
        return {"error": f"Leeway answered in a form the guard cannot read: {text[:200]}"}
    return data if isinstance(data, dict) else {"value": data}


UNKNOWN_STATES = ("in_flight", "unknown", "conflict", "store_unreadable", "store_full", "commit_failed")
# error texts under which the call may have run: a replayed recorded error, the idempotency store, an unrecorded outcome
UNKNOWN_ERRORS = ("recorded outcome, replayed", "idempotency store", "could not be recorded", "outcome unknown")


def unknown(tool: str, reason: str) -> dict[str, Any]:
    """The first call under this key may have run: never "nothing was sent"; the model is told to check first."""
    text = f"outcome unknown: {reason[:300]}. Leeway may have run it; check spending_report, list_approvals or the explorer before trying again with a new call"
    return {"status": "failed", "tool": tool, "unknown": True, "reason": text, "model": json.dumps({"status": "failed", "tool": tool, "outcome": "unknown", "reason": text})}


def outcome(tool: str, data: dict[str, Any]) -> dict[str, Any]:
    """What the framework sees: parked (approval id), refused, failed or done, plus the JSON the model gets."""
    if "error" in data:
        if any(s in str(data["error"]) for s in UNKNOWN_ERRORS):
            return unknown(tool, str(data["error"]))  # a replayed executor error or a store failure: the call may have run
        return {"status": "refused", "tool": tool, "reason": data["error"], "model": json.dumps({"status": "refused_by_leeway", "tool": tool, "reason": data["error"], "note": "Leeway refused this action. Nothing was signed or sent."})}
    st = data.get("status")
    # Leeway ran the call but could not record it under the key: a send stays done, anything else is outcome unknown
    if data.get("commit_failed") is True and st in ("pending_approval", "blocked", "failed", "payment_failed"):
        return unknown(tool, str(data.get("reason", st)))
    if st == "blocked" and (data.get("idempotency") or {}).get("state") in UNKNOWN_STATES:
        return unknown(tool, str(data.get("reason", "")))
    if st == "pending_approval" and isinstance(data.get("approval_id"), str):
        aid = data["approval_id"].upper()
        reason = "; ".join(data.get("reasons") or []) or "needs owner approval"
        return {"status": "parked", "tool": tool, "approval_id": aid, "reason": reason, "model": json.dumps({
            "status": "pending_owner_approval", "tool": tool, "approval_id": aid, "reason": reason,
            "note": "Leeway parked this action for the wallet owner. Nothing was signed or sent. Only the owner can approve it; you cannot. Do not retry it with other parameters to get around the limit."})}
    if st == "blocked":
        reason = str(data.get("reason", "blocked by Leeway"))
        extra = (data.get("policy") or {}).get("reasons") or []
        if extra and extra[0] not in reason:
            reason += ": " + "; ".join(extra)
        return {"status": "refused", "tool": tool, "reason": reason, "model": json.dumps({"status": "refused_by_leeway", "tool": tool, "reason": reason, "note": "Leeway refused this action. Nothing was signed or sent. Do not retry it with other parameters to get around the policy."})}
    if st in ("failed", "payment_failed"):
        return {"status": "failed", "tool": tool, "reason": str(data.get("reason", st)), "model": json.dumps({"status": "failed", "tool": tool, "reason": str(data.get("reason", st))})}
    return {"status": "done", "tool": tool, "data": data, "model": json.dumps(data)}


def still_waiting(tool: str, approval_id: str) -> dict[str, Any]:
    return {"status": "parked", "tool": tool, "approval_id": approval_id, "reason": "the owner has not approved yet", "still_pending": True, "model": json.dumps({
        "status": "pending_owner_approval", "tool": tool, "approval_id": approval_id, "reason": "the owner has not approved yet",
        "note": "Still waiting for the wallet owner. Nothing was signed or sent. You cannot approve it."})}


class LeewayGuard:
    """Routes a framework's tool calls to Leeway and keeps the approval id of each parked call.

    `invoke(name, args)` is how this framework calls an MCP tool. `run(name, args, call_id)`:
      - strips approval_id / idempotency_key from the model's arguments (only the guard attaches them);
      - a call identical to one Leeway parked earlier does not file a second request: it asks approval_status (read-only)
        and, only when the OWNER approved, sends the same call with that approval id and the original key, once;
      - every call carries an idempotency key derived from the tool call id: asked again (a resumed tool body, a lost
        answer), Leeway returns the recorded outcome (the same approval id for a parked call) instead of running again.
        Only to tools whose inputSchema lists `idempotency_key` (`schemas`, from the server's own tool list: Leeway
        1.0.1+); otherwise no key is sent and the guard warns once (OLD_SERVER_WARNING).
    The framework's own "approve" never approves anything: it only lets the guard look again.
    """

    def __init__(self, invoke: Callable[[str, dict[str, Any]], Awaitable[Any]], schemas: dict[str, Any] | None = None,
                 warn: Callable[[str], None] | None = None):
        self.invoke = invoke
        self.parked: dict[tuple[str, str], dict[str, Any]] = {}
        self.finished: dict[tuple[str, str], dict[str, Any]] = {}  # (tool, call id) -> a final outcome: the approval hook and the tool share it
        self.keyed: set[str] = set()  # signing tools whose schema takes idempotency_key
        self.warned = False
        self.warn = warn or (lambda msg: print(f"warning: {msg}", file=sys.stderr))
        if schemas is not None:
            self.use_schemas(schemas)

    def use_schemas(self, schemas: dict[str, Any]) -> None:
        """The server's tool schemas by name (inputSchema): the guard sends idempotency_key only where it is listed."""
        self.keyed = {n for n, s in schemas.items() if isinstance(s, dict) and "idempotency_key" in (s.get("properties") or {})}

    def key_for(self, name: str, canon: str, call_id: str | None) -> str | None:
        """The idempotency key of a signing call, or None: a read, no call id, or a server that takes no key (warned once)."""
        if not call_id or name not in SIGNING_TOOLS:
            return None
        if name not in self.keyed:
            if not self.warned:
                self.warned = True
                self.warn(f"{OLD_SERVER_WARNING} (the {name} schema has no idempotency_key; upgrade with npx -y leeway-mcp@latest)")
            return None
        return derive_key(name, canon, call_id)

    async def call(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        return parse_result(await self.invoke(name, args))

    async def status(self, approval_id: str) -> str:
        out = await self.call("approval_status", {"approval_id": approval_id})
        if "error" in out:
            return "unknown"
        if out.get("used"):
            return "used"
        return out["status"] if out.get("status") in ("pending", "approved", "denied", "expired") else "unknown"

    async def run(self, name: str, args: dict[str, Any] | None, call_id: str | None) -> dict[str, Any]:
        args = {k: v for k, v in (args or {}).items() if k not in ("approval_id", "idempotency_key", "leeway")}
        canon = canonical(args)
        if call_id and (name, call_id) in self.finished:
            return self.finished[(name, call_id)]  # the approval hook already ran this call: one tool call, one run
        rec = self.parked.get((name, canon))
        if rec:
            st = await self.status(rec["approval_id"])
            if st == "approved":
                out = await self.call(name, with_key({**args, "approval_id": rec["approval_id"]}, rec["key"]))
                if out.get("status") == "blocked" and "is pending" in str(out.get("reason", "")):
                    return still_waiting(name, rec["approval_id"])
                self.parked.pop((name, canon), None)
                return self._finish(name, call_id, outcome(name, out))
            if st in ("pending", "unknown"):
                return still_waiting(name, rec["approval_id"])
            self.parked.pop((name, canon), None)
            if st == "used" and rec["key"]:
                # the approved retry ran elsewhere (another process, a lost answer): Leeway replays its outcome under the key
                out = await self.call(name, {**args, "approval_id": rec["approval_id"], "idempotency_key": rec["key"]})
                return self._finish(name, call_id, outcome(name, out))
            return self._finish(name, call_id, outcome(name, {"status": "blocked", "reason": f"approval {rec['approval_id']} is {st}: the owner did not approve this call"}))
        # only the signing tools take a key (a read runs as often as asked), and only on a server that lists it
        key = self.key_for(name, canon, call_id)
        out = await self.call(name, with_key(args, key))
        o = outcome(name, out)
        if o["status"] == "parked" and call_id and name in SIGNING_TOOLS:
            self.parked[(name, canon)] = {"approval_id": o["approval_id"], "key": key}
            return o
        return self._finish(name, call_id, o)

    def _finish(self, name: str, call_id: str | None, o: dict[str, Any]) -> dict[str, Any]:
        if call_id and name in SIGNING_TOOLS:
            self.finished[(name, call_id)] = o
        return o

    def parked_ids(self) -> list[str]:
        return [r["approval_id"] for r in self.parked.values()]


def with_key(args: dict[str, Any], key: str | None) -> dict[str, Any]:
    return {**args, "idempotency_key": key} if key else args


def model_schema(schema: dict[str, Any] | None) -> dict[str, Any]:
    """The tool's JSON schema as the model sees it: no approval_id, no idempotency_key, no extra properties."""
    s = json.loads(json.dumps(schema or {"type": "object", "properties": {}}))
    props = s.get("properties") or {}
    for k in ("approval_id", "idempotency_key"):
        props.pop(k, None)
    s["properties"] = props
    if isinstance(s.get("required"), list):
        s["required"] = [r for r in s["required"] if r not in ("approval_id", "idempotency_key")]
    s.pop("$schema", None)
    s["type"] = "object"
    s["additionalProperties"] = False
    return s


def show(label: str, value: Any) -> None:
    v = value
    if isinstance(value, str):
        try:
            v = json.loads(value)
        except ValueError:
            pass
    print(f"{label}\n{v if isinstance(v, str) else json.dumps(v, indent=2)}\n")
