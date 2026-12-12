"""Shared by the Python adapter examples (each folder has an identical copy, so a folder can be copied on its own).

The demo around the guard: a demo Leeway server with its state in a temp folder (never ~/.leeway-mcp), demo limits
($0.50 per transaction, $50 hard cap), read-only by default (LEEWAY_EXECUTION=off).

`--spend` turns execution on for a throwaway key made for this run (it holds nothing, on Base Sepolia only) and starts
a local x402 merchant on 127.0.0.1 that asks $60 for /dataset (above the hard cap: Leeway refuses) and $0.80 for /report
(above the per-transaction limit: Leeway parks it for the owner). Nothing can move: the key owns no USDC and the local
merchant settles nothing; after the owner approves, Leeway signs a payment authorization for 0.80 USDC that this
merchant only echoes back.

The guard itself is the `leeway-guard` package (python/leeway-guard in this repository): `LeewayGuard` routes the
framework's tool calls to Leeway, keeps the approval id of a parked call, retries the SAME call with it only once
Leeway says the owner approved, and sends every signing call with an idempotency key derived from the tool call id
exactly like the JS adapters.
"""
from __future__ import annotations

import base64
import json
import os
import secrets
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

from leeway_guard import DEFAULT_COMMAND

# the tools the agent gets: these reads always, and leeway_guard.SIGNING_TOOLS with --spend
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
    runs inside it, else the leeway-mcp release the leeway-guard package pins (npx -y leeway-mcp@<version>)."""
    raw = os.environ.get("LEEWAY_MCP_COMMAND", "").strip()
    if raw:
        return json.loads(raw) if raw.startswith("[") else raw.split()
    repo_server = Path(__file__).resolve().parents[4] / "server" / "src" / "index.js"
    if repo_server.exists():
        return ["node", str(repo_server)]
    return list(DEFAULT_COMMAND)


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
        # throwaway demo state with no owner key: the owner's `approve` needs this opt-out (1.3.0); never in a real setup
        "LEEWAY_UNKEYED_OWNER": "agent-can-approve",
        "HOME": state, "USERPROFILE": state, "LEEWAY_CONFIG": "none", "LEEWAY_AGENTS": "", "LEEWAY_APPROVERS": "", "LEEWAY_QUORUM": "",
        "LEEWAY_EXECUTION": "on" if execution else "off", "LEEWAY_EXECUTION_CHAINS": "base-sepolia",
        # --spend: the local x402 merchant is plain http on 127.0.0.1, which leeway-mcp (1.4.0+) reaches only with this
        # local-testing flag (otherwise x402 merchants are public https only); never in a real setup
        "LEEWAY_X402_ALLOW_LOOPBACK": "on" if execution else "",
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


def show(label: str, value: Any) -> None:
    v = value
    if isinstance(value, str):
        try:
            v = json.loads(value)
        except ValueError:
            pass
    print(f"{label}\n{v if isinstance(v, str) else json.dumps(v, indent=2)}\n")
