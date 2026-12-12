"""`npm test`: offline checks of this project. The guards (testnet only, loopback stub, state folder) need only Python;
the end-to-end run also needs `npm install` (this project's leeway-mcp) and requirements.txt, and is skipped without
them. Nothing here reads or writes your ~/.leeway-mcp: every Leeway process gets its own temp home."""
from __future__ import annotations

import base64
import os
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))

import leeway_setup  # noqa: E402
from leeway_setup import TESTNETS, assert_chain, prepare_state  # noqa: E402
from merchant import start_merchant  # noqa: E402


@pytest.mark.parametrize("chain", TESTNETS)
def test_testnets_pass(chain: str) -> None:
    assert assert_chain(chain, False) == chain


@pytest.mark.parametrize("chain", ["base", "ethereum", "polygon", "arbitrum", "robinhood", "Base-Sepolia", "base-sepolia ", "", None, 8453])
def test_mainnet_or_junk_refused(chain: object) -> None:
    with pytest.raises(ValueError):
        assert_chain(chain, False)


@pytest.mark.parametrize("flag", [1, "true", "True", "yes", [True]])
def test_only_true_itself_allows_mainnet(flag: object) -> None:
    with pytest.raises(ValueError):
        assert_chain("base", flag)
    assert assert_chain("base", True) == "base"


def test_shipped_settings_are_testnet() -> None:
    import settings

    assert settings.CHAIN in TESTNETS and settings.ALLOW_MAINNET is False


@pytest.mark.parametrize("chain", ["base", "ethereum", "robinhood"])
@pytest.mark.parametrize("key", ["", None, "not-a-key", base64.b64encode(b"\x07" * 44).decode(), "MCowBQYDK2VwAyEA"])
def test_owner_key_opt_out_on_testnets_only(chain: str, key: object) -> None:
    assert all(leeway_setup.owner_key_settings(c, key) == {"LEEWAY_UNKEYED_OWNER": "agent-can-approve"} for c in TESTNETS)
    with pytest.raises(ValueError, match="Before mainnet"):
        leeway_setup.owner_key_settings(chain, key)


def test_mainnet_with_owner_key_never_gets_the_opt_out(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    key = base64.b64encode(bytes.fromhex("302a300506032b6570032100") + os.urandom(32)).decode()
    assert leeway_setup.owner_key_settings("base", key, str(tmp_path)) == {"LEEWAY_OWNER_PUBKEY": key, "LEEWAY_OWNER_KEY_FILE": str(tmp_path / ".leeway-mcp" / "owner-key.json")}
    assert leeway_setup.valid_owner_pubkey(key.rstrip("=")) is None
    monkeypatch.setattr(leeway_setup, "assert_chain", lambda: "base")  # CHAIN "base", ALLOW_MAINNET True, shipped OWNER_PUBKEY
    with pytest.raises(ValueError, match="OWNER_PUBKEY is empty: nothing was started"):
        leeway_setup.cli_env(str(tmp_path))
    import settings

    assert settings.OWNER_PUBKEY == ""


def test_leeway_env_drops_the_shell(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("LEEWAY_EXECUTION_CHAINS", "base")
    monkeypatch.setenv("LEEWAY_MCP_URL", "http://127.0.0.1:9/mcp")
    monkeypatch.setenv("leeway_profile", "full")
    env = leeway_setup.server_env(str(tmp_path))
    profile = [k for k in env if k.upper() == "LEEWAY_PROFILE"]  # Windows keeps environment names upper case
    assert env["LEEWAY_EXECUTION_CHAINS"] == "base-sepolia" and env["LEEWAY_MCP_URL"] is None and profile and all(env[k] is None for k in profile)
    assert env["LEEWAY_UNKEYED_OWNER"] == "agent-can-approve"  # the demo's opt-out: set by the project, not taken from the shell
    cli = leeway_setup.cli_env(str(tmp_path))
    assert not any(k.upper().startswith("LEEWAY_") and k not in ("LEEWAY_EXECUTION", "LEEWAY_EXECUTION_CHAINS", "LEEWAY_SESSION_HTTP_LOOPBACK", "LEEWAY_UNKEYED_OWNER") for k in cli)


def test_state_folder_refuses_home_and_leeway_state(tmp_path: Path) -> None:
    home = tmp_path / "home"
    (home / ".leeway-mcp").mkdir(parents=True)
    for bad in (home, tmp_path, home / ".leeway-mcp", home / ".leeway-mcp" / "x"):
        with pytest.raises(ValueError):
            prepare_state({"LEEWAY_DEMO_STATE": str(bad)}, home=str(home))
    used = tmp_path / "used"
    used.mkdir()
    (used / "notes.txt").write_text("mine")
    with pytest.raises(ValueError):
        prepare_state({"LEEWAY_DEMO_STATE": str(used)}, home=str(home))
    ok = prepare_state({"LEEWAY_DEMO_STATE": str(tmp_path / "new")}, home=str(home))
    assert (Path(ok) / ".leeway-mcp" / "config.env").read_bytes() == (HERE / "leeway.config.env").read_bytes()
    assert prepare_state({"LEEWAY_DEMO_STATE": ok}, home=str(home)) == ok  # a folder an earlier run made


def test_merchant_is_loopback_only() -> None:
    m = start_merchant()
    try:
        assert m.host.startswith("127.0.0.1:")
        with pytest.raises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(f"{m.url}/forecast", timeout=5)
        assert e.value.code == 402 and e.value.headers.get("PAYMENT-REQUIRED")
        req = urllib.request.Request(f"{m.url}/forecast", headers={"Host": "evil.example"})
        with pytest.raises(urllib.error.HTTPError) as e2:
            urllib.request.urlopen(req, timeout=5)
        assert e2.value.code == 421
    finally:
        m.close()


def _ready() -> str | None:
    if not leeway_setup.ENTRY.is_file():
        return "node_modules/leeway-mcp is missing (run npm install)"
    try:
        import leeway_guard.pydantic_ai  # noqa: F401
        import pydantic_ai  # noqa: F401
    except ImportError as e:
        return f"{e.name} is not installed (requirements.txt)"
    return None


@pytest.mark.skipif(_ready() is not None, reason=_ready() or "")
def test_offline_run_end_to_end(tmp_path: Path) -> None:
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("LEEWAY_")}
    for k in ("TEMP", "TMP", "TMPDIR"):
        env[k] = str(tmp_path)
    env["LEEWAY_DEMO_STATE"] = str(tmp_path / "state")
    env["LEEWAY_MCP_URL"] = "http://127.0.0.1:9/mcp"  # must be ignored: the demo always starts its own server
    r = subprocess.run([sys.executable, str(HERE / "agent.py"), "--offline", "--approve", "--no-prompt"], cwd=HERE, env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)
    out = r.stdout + r.stderr
    assert r.returncode == 0, out
    assert "started: x402 payments to 127.0.0.1:" in out, out
    assert "$0.40 of $0.50 left (2 of 5 payments left)" in out, out  # forecast, tides, air: covered by the session, no prompt
    assert "deferred x402_pay (call-4)" in out, out  # the report: above the session's cap, parked, deferred
    assert "leeway-mcp approve " in out, out
    assert "ledger OK:" in out, out
    assert "the merchant stub received 4 paid request(s): /forecast $0.02, /tides $0.03, /air $0.05, /report $0.4" in out, out
    assert (tmp_path / "state" / ".leeway-mcp" / "config.env").is_file()  # Leeway's files went to the demo state folder
