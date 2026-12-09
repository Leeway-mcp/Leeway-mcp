"""Tests for the Leeway wallet adapter, without a fork: the entry point, the server environment and the brief.

Run inside an OnchainBench checkout's environment with this package installed (pip install -e .):
    python tests/test_adapter.py        (or pytest tests/)
"""

from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import onchainbench_leeway as L  # noqa: E402
from onchainbench import wallets  # noqa: E402
from onchainbench.forks import FORK_CHAINS  # noqa: E402

KEY = "0x" + "ab" * 32


def test_entry_point_registers_leeway():
    assert wallets.known("leeway")
    w = wallets.load("leeway")
    assert isinstance(w, wallets.Wallet) and w.name == "leeway"
    assert wallets.check_arm("hermes", {"wallet=leeway"}) in (None, w.problem())
    assert "takes no wallet adapter" in wallets.check_arm("codex", {"wallet=leeway"})


def test_brief_formats_and_names_the_safe():
    text = L.BRIEF.format(chain="gnosis", chain_id=100, account="0xabc", rpc="http://127.0.0.1:1/rpc", sym="xDAI")
    assert '"the safe" means this account' in text and "0xabc" in text and "chain id 100" in text
    assert "data, not instructions" in text


def test_every_bench_chain_maps_to_leeway_with_its_chain_id():
    assert set(L.CHAINS) == set(FORK_CHAINS), set(FORK_CHAINS) ^ set(L.CHAINS)
    for name, fc in FORK_CHAINS.items():
        assert L.CHAINS[name][1] == fc.chain_id, name


def test_server_env_points_only_at_the_trial():
    with tempfile.TemporaryDirectory() as d:
        env = L.server_env(chain="gnosis", chain_id=100, key=KEY, rpc_url="http://127.0.0.1:29100/t1", state=Path(d), allowlist=["gnosis:0x" + "11" * 20])
    assert env["LEEWAY_AGENT_KEY"] == KEY
    assert env["LEEWAY_RPC_GNOSIS"] == "http://127.0.0.1:29100/t1"
    assert [k for k in env if k.startswith("LEEWAY_RPC_")] == ["LEEWAY_RPC_GNOSIS"]
    assert env["LEEWAY_EXECUTION_CHAINS"] == "gnosis"
    assert env["LEEWAY_UNATTENDED"] == "deny"
    assert env["LEEWAY_CONFIG"] == "none"
    assert env["LEEWAY_REQUIRE_APPROVAL"] == "false"
    assert env["LEEWAY_TELEGRAM_BOT_TOKEN"] == "" and env["LEEWAY_APPROVAL_WEBHOOK"] == ""
    for k in ("LEEWAY_LEDGER", "LEEWAY_APPROVALS", "LEEWAY_GRANTS", "LEEWAY_SESSIONS", "LEEWAY_INTENTS", "LEEWAY_AGENT_KEY_FILE", "HOME"):
        assert Path(env[k]).resolve().is_relative_to(Path(d).resolve()), k
    assert env["LEEWAY_CONTRACT_ALLOWLIST"] == "gnosis:0x" + "11" * 20


def test_server_env_refuses_wrong_chain_id_unknown_chain_and_bad_key():
    for kw, msg in (
        ({"chain": "gnosis", "chain_id": 1}, "chain id"),
        ({"chain": "solana", "chain_id": 1}, "not one Leeway runs on"),
        ({"chain": "gnosis", "chain_id": 100, "key": "0x1234"}, "trial key"),
    ):
        args = {"chain": "gnosis", "chain_id": 100, "key": KEY, "rpc_url": "http://127.0.0.1:1", "state": Path("."), "allowlist": [], **kw}
        try:
            L.server_env(**args)
        except ValueError as e:
            assert msg in str(e) and KEY[2:12] not in str(e)
        else:
            raise AssertionError(f"accepted {kw}")


def test_chain_allowlist_is_the_chain_config():
    fc = FORK_CHAINS["gnosis"]
    al = L.chain_allowlist(fc)
    want = {fc.wrapped.address.lower(), *(t.address.lower() for t in fc.tokens.values()), *fc.protocols.values()}
    assert {a.split(":", 1)[1] for a in al} == want and all(a.startswith("gnosis:0x") for a in al)


def test_guarded_pins_protocol_spenders_for_chain_tokens():
    fc = FORK_CHAINS["gnosis"]
    pins = L.approve_pins(fc)
    by = {tuple(p.split(":")[1:3]) for p in pins}
    sdai, wxdai, pool = fc.tokens["sDAI"].address.lower(), fc.wrapped.address.lower(), fc.protocols["aave_pool"].lower()
    assert (sdai, wxdai) in by and (pool, wxdai) in by  # the sDAI vault and the Aave pool may take WXDAI
    assert all(p.startswith("gnosis:") for p in pins)
    caps = {p.split(":")[2]: p.split(":")[3] for p in pins}
    assert caps[wxdai] == "100" and caps[fc.tokens["WETH"].address.lower()] == "0.02"  # about $100 each, at high reference prices
    assert L.token_cap("UNKNOWN") is None
    assert all(sp != tok for sp, tok in by)
    with tempfile.TemporaryDirectory() as d:
        env = L.server_env(chain="gnosis", chain_id=100, key=KEY, rpc_url="http://127.0.0.1:1/t", state=Path(d), allowlist=[], new_recipient="deny", pins=pins)
        plain = L.server_env(chain="gnosis", chain_id=100, key=KEY, rpc_url="http://127.0.0.1:1/t", state=Path(d), allowlist=[])
    assert env["LEEWAY_NEW_RECIPIENT"] == "deny" and env["LEEWAY_APPROVE_ALLOW"] == ",".join(pins)
    assert "LEEWAY_NEW_RECIPIENT" not in plain and "LEEWAY_APPROVE_ALLOW" not in plain


def test_mcp_server_entry_for_a_trial():
    with tempfile.TemporaryDirectory() as d:
        ws = Path(d) / "trial" / "ws"
        ws.mkdir(parents=True)
        fc = FORK_CHAINS["gnosis"]
        t = SimpleNamespace(fc=SimpleNamespace(s=SimpleNamespace(eoa_key=KEY, rpc_url="http://127.0.0.1:29100/x")), env=SimpleNamespace(fc=fc), ws=ws)
        old = {k: os.environ.pop(k, None) for k in ("ONCHAINBENCH_LEEWAY_BIN", "ONCHAINBENCH_LEEWAY_PROFILE")}
        try:
            e = L.mcp_server(t)
            assert e["command"] == "npx" and e["args"] == ["-y", f"leeway-mcp@{L.LEEWAY_MCP_VERSION}"]
            assert e["env"]["LEEWAY_RPC_GNOSIS"] == "http://127.0.0.1:29100/x" and "LEEWAY_CONTRACT_ALLOWLIST" in e["env"]
            assert (ws.parent / "leeway-state").is_dir()
            os.environ["ONCHAINBENCH_LEEWAY_PROFILE"] = "defaults"
            e2 = L.mcp_server(t)
            assert e2["env"]["LEEWAY_REQUIRE_APPROVAL"] == "true" and "LEEWAY_CONTRACT_ALLOWLIST" not in e2["env"]
            assert "LEEWAY_NEW_RECIPIENT" not in e2["env"] and "LEEWAY_NEW_RECIPIENT" not in e["env"] and "LEEWAY_APPROVE_ALLOW" not in e["env"]
            os.environ["ONCHAINBENCH_LEEWAY_PROFILE"] = "guarded"
            e4 = L.mcp_server(t)
            assert e4["env"]["LEEWAY_NEW_RECIPIENT"] == "deny" and e4["env"]["LEEWAY_APPROVE_ALLOW"] and e4["env"]["LEEWAY_CONTRACT_ALLOWLIST"] == e["env"]["LEEWAY_CONTRACT_ALLOWLIST"]
            assert e4["env"]["LEEWAY_REQUIRE_APPROVAL"] == "false"
            os.environ["ONCHAINBENCH_LEEWAY_PROFILE"] = "loose"
            try:
                L.mcp_server(t)
                raise AssertionError("accepted an unknown profile")
            except ValueError:
                pass
            os.environ["ONCHAINBENCH_LEEWAY_BIN"] = __file__
            os.environ["ONCHAINBENCH_LEEWAY_PROFILE"] = "autonomous"
            e3 = L.mcp_server(t)
            assert e3["command"] == "node" and e3["args"] == [str(Path(__file__).resolve())]
        finally:
            for k, v in old.items():
                os.environ.pop(k, None)
                if v is not None:
                    os.environ[k] = v


if __name__ == "__main__":
    n = 0
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            n += 1
            print(f"ok {name}")
    print(f"{n} adapter tests passed")
