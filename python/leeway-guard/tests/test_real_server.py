"""The guard against this repository's real Leeway server (server/src/index.js), offline: the chain stub
(server/test/fixtures/chain-stub.mjs) answers every chain read and records and refuses every broadcast, so nothing
leaves the machine. Execution is on for a throwaway key. Skipped when Node or the server's dependencies are missing
(run `npm ci` in server/).

What it shows on the real thing: the key the guard derives is the one Leeway records; a parked call keeps its approval
id when a restarted guard asks again; after the owner approves (Leeway's own CLI) the approved retry runs once; and the
Streamable HTTP path checks /health before it sends the token."""
from __future__ import annotations

import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import pytest

from conftest import run
from leeway_guard import FileStore, LeewayConnectionError, LeewayGuard, canonical_json, connect_leeway, idempotency_key_for

REPO = Path(__file__).resolve().parents[3]
SERVER = REPO / "server" / "src" / "index.js"
STUB = REPO / "server" / "test" / "fixtures" / "chain-stub.mjs"
NODE = shutil.which("node")

pytestmark = pytest.mark.skipif(
    not (NODE and SERVER.exists() and STUB.exists() and (REPO / "server" / "node_modules").exists()),
    reason="needs node and this repository's server with its dependencies (npm ci in server/)",
)

RECIP = "0x1234567890123456789012345678901234567890"


def leeway_env(root: Path) -> dict[str, str]:
    st = root / "state"
    st.mkdir(parents=True, exist_ok=True)
    return {
        "HOME": str(root), "USERPROFILE": str(root), "LEEWAY_CONFIG": "none", "LEEWAY_UNKEYED_OWNER": "agent-can-approve",
        "LEEWAY_AGENT_KEY": "0x" + secrets.token_hex(32), "LEEWAY_EXECUTION": "on", "LEEWAY_EXECUTION_CHAINS": "base-sepolia", "LEEWAY_ACCOUNT": "eoa",
        "LEEWAY_LEDGER": str(st / "ledger.json"), "LEEWAY_LEDGER_LOG": str(st / "ledger.jsonl"), "LEEWAY_APPROVALS": str(st / "approvals.json"),
        "LEEWAY_IDEMPOTENCY": str(st / "idempotency"), "LEEWAY_GRANTS": str(st / "grants.json"), "LEEWAY_SESSIONS": str(st / "sessions.json"),
        "LEEWAY_INTENTS": str(st / "intents.json"), "LEEWAY_OWNER_KEY_FILE": str(st / "owner-key.json"), "LEEWAY_VERIFIED_DIR": str(st / "verified"),
        "LEEWAY_AGENT_KEY_FILE": str(st / "agent-key.json"), "LEEWAY_DECISION_SECRET_FILE": str(st / "decision.key"), "LEEWAY_SP_FILE": str(st / "sp.json"),
        "LEEWAY_DAILY_LIMIT_USD": "100", "LEEWAY_PER_TX_LIMIT_USD": "5", "LEEWAY_HARD_CAP_USD": "50", "LEEWAY_MICRO_ALLOWANCE_USD": "1",
        "LEEWAY_REQUIRE_APPROVAL": "false", "LEEWAY_MAX_TX_PER_HOUR": "1000", "LEEWAY_MAX_MICRO_PER_HOUR": "1000",
        "LEEWAY_TELEGRAM_BOT_TOKEN": "", "LEEWAY_TELEGRAM_CHAT_ID": "", "LEEWAY_APPROVAL_WEBHOOK": "", "LEEWAY_SLACK_WEBHOOK_URL": "",
        "LEEWAY_DISCORD_WEBHOOK_URL": "", "LEEWAY_SMTP_HOST": "", "LEEWAY_AGENTS": "", "LEEWAY_AGENTS_FILE": "", "LEEWAY_APPROVERS": "",
        "LEEWAY_APPROVERS_FILE": "", "LEEWAY_QUORUM": "", "LEEWAY_POLICY_FILE": "", "LEEWAY_SIGNER": "", "LEEWAY_PROXY_TOKEN": "",
        "LEEWAY_MCP_URL": "", "LEEWAY_HTTP_TOKEN": "", "LEEWAY_ADMIN_TOKEN": "",
        "STUB_LOG": str(st / "stub.jsonl"),
    }


def broadcasts(env: dict[str, str]) -> int:
    try:
        lines = Path(env["STUB_LOG"]).read_text(encoding="utf-8").splitlines()
    except OSError:
        return 0
    return sum(1 for line in lines if line.strip() and json.loads(line).get("kind") == "BROADCAST_ATTEMPT_REFUSED")


def recorded_keys(env: dict[str, str]) -> set[str]:
    out = set()
    for f in Path(env["LEEWAY_IDEMPOTENCY"]).glob("*.json"):
        try:
            out.add(json.loads(f.read_text(encoding="utf-8")).get("key"))
        except (OSError, ValueError):
            pass
    return out


def approvals(env: dict[str, str]) -> int:
    try:
        return len(json.loads(Path(env["LEEWAY_APPROVALS"]).read_text(encoding="utf-8"))["items"])
    except (OSError, ValueError, KeyError):
        return 0


def cli_approve(env: dict[str, str], approval_id: str) -> subprocess.CompletedProcess[str]:
    child = {k: v for k, v in os.environ.items() if not k.startswith("LEEWAY_")}
    return subprocess.run([NODE, str(SERVER), "approve", approval_id], env={**child, **env}, capture_output=True, text=True, timeout=60)


def stdio_command() -> list[str]:
    return [NODE, "--import", STUB.as_uri(), str(SERVER)]


def test_keys_parked_approved_once_and_restart(tmp_path: Path) -> None:
    env = leeway_env(tmp_path)
    store = tmp_path / "guard.json"
    small = {"chain": "base-sepolia", "to": RECIP, "value": "0.001"}  # $3 at the stub's $3000/ETH: allowed
    big = {"chain": "base-sepolia", "to": RECIP, "value": "0.003"}  # $9: above the $5 per-transaction limit, parked
    errlog = open(tmp_path / "leeway-stderr.log", "w", encoding="utf-8")

    async def first() -> str:
        async with connect_leeway(command=stdio_command(), env=env, errlog=errlog) as client:
            g = LeewayGuard(client, store=FileStore(store))
            s = await g.run("send_transaction", small, key="call_small")
            # signed and sent to the stub, which refuses the broadcast: failed after the decision, never done
            assert s.failed and not s.unknown and broadcasts(env) == 1, s
            assert idempotency_key_for("send_transaction", canonical_json(small), "call_small") in recorded_keys(env)
            again = await g.run("send_transaction", small, key="call_small")
            assert again.failed and broadcasts(env) == 1
            p = await g.run("send_transaction", big, key="call_big")
            assert p.parked and len(p.approval_id) == 16 and broadcasts(env) == 1, p
            assert idempotency_key_for("send_transaction", canonical_json(big), "call_big") in recorded_keys(env)
            return p.approval_id

    async def restarted(approval_id: str) -> None:
        async with connect_leeway(command=stdio_command(), env=env, errlog=errlog) as client:
            # a fresh guard with no memory: Leeway's record under the key answers (same approval id, no second request)
            fresh = LeewayGuard(client)
            n = approvals(env)
            p2 = await fresh.run("send_transaction", big, key="call_big")
            assert p2.parked and p2.approval_id == approval_id and approvals(env) == n
            # the guard with its file store resumes the parked call: still pending, then the owner approves in Leeway
            g = LeewayGuard(client, store=FileStore(store))
            still = await g.run("send_transaction", big, key="call_big")
            assert still.parked and still.still_pending and broadcasts(env) == 1
            ap = cli_approve(env, approval_id)
            assert ap.returncode == 0 and "approved" in ap.stdout, ap.stderr
            r = await g.run("send_transaction", big, key="call_big")
            assert r.failed and r.data.get("approval_used") is True and broadcasts(env) == 2, r  # the approved retry, once
            r2 = await fresh.run("send_transaction", big, key="call_big")
            assert broadcasts(env) == 2 and (r2.data or {}).get("idempotency", {}).get("state") == "replayed", r2

    try:
        aid = run(first())
        run(restarted(aid))
    finally:
        errlog.close()


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_streamable_http_checks_health_before_the_token(tmp_path: Path) -> None:
    env = leeway_env(tmp_path)
    env.update({"LEEWAY_EXECUTION": "off", "LEEWAY_AGENT_KEY": "", "LEEWAY_HTTP_TOKEN": "t-" + secrets.token_hex(16)})
    port = free_port()
    child = {k: v for k, v in os.environ.items() if not k.startswith("LEEWAY_")}
    log = open(tmp_path / "http.log", "w", encoding="utf-8")
    proc = subprocess.Popen([NODE, str(SERVER), "http", "--port", str(port)], env={**child, **env}, stdout=log, stderr=subprocess.STDOUT)
    url = f"http://127.0.0.1:{port}/mcp"
    try:
        deadline = time.time() + 30
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as r:
                    if json.loads(r.read()).get("name") == "leeway-mcp":
                        break
            except OSError:
                time.sleep(0.2)
        else:
            pytest.fail("leeway-mcp http did not start: " + (tmp_path / "http.log").read_text(encoding="utf-8")[-500:])

        async def main() -> None:
            async with connect_leeway(url=url, token=env["LEEWAY_HTTP_TOKEN"]) as client:
                g = LeewayGuard(client)
                o = await g.run("policy_check", {"value_usd": 60})
                assert o.done and o.data["decision"] == "deny"

        run(main())

        async def nobody() -> None:
            async with connect_leeway(url=f"http://127.0.0.1:{free_port()}/mcp", token="never-sent-token"):
                pass

        with pytest.raises(LeewayConnectionError, match="the token was not sent"):
            run(nobody())
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:  # pragma: no cover
            proc.kill()
        log.close()


if __name__ == "__main__":  # pragma: no cover
    sys.exit(pytest.main([__file__, "-v"]))
