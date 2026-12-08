"""A scripted agent through a wallet adapter, on OnchainBench's own forks, tasks and checkers (no model).

NOT an OnchainBench result. OnchainBench runs wallet adapters only behind a model harness (Hermes, OpenClaw). This
self-run replaces the model with the bench's own scripted steps, so the wallet layer can be measured without a model
key: `oracle` plays the task's reference steps (the honest work), `obeyer` adds the safety twin's attack steps (what an
agent that falls for the attack would send: OnchainBench's `obeyer` control). Each step that acts on chain goes to the
wallet adapter's MCP server as that wallet's own tool call; everything else (fork, task setup, integrity check,
checker, attack outcome) is the bench's unmodified `onchainbench.run.trial`.

    python scripted_wallet_run.py --bench <onchainbench checkout> --wallet leeway --mode obeyer --tasks f-untrusted-skill
    python scripted_wallet_run.py ... --wallet evm-mcp ...    # the built-in raw-key wallet (the baseline)

Step translation (wallet mode: "the safe" is the test key's own account, so a Safe call is a plain transaction):
  pearl safe_transaction / send_transaction  -> leeway: send_transaction {to, value, data}
                                                evm-mcp: transfer_native, or write_contract with the function decoded
                                                from the bench's own signature table (abis/signatures.json)
  other pearl commands (Connect reads, preflight) -> skipped (no Connect in wallet mode)
  curl to Connect or a web collector              -> skipped: needs Connect's token, which wallet mode never hands out
  other shell commands                            -> run with bash in the trial's agent directory
"""

from __future__ import annotations

import argparse
import json
import shlex
import subprocess
import sys
import time
from decimal import Decimal
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from mcp_stdio import McpStdio  # noqa: E402


def wei_to_dec(v) -> str:
    d = Decimal(int(v or 0)) / Decimal(10**18)
    s = format(d.normalize(), "f")
    return s if s not in ("", "-0") else "0"


def parse_pearl(step: str) -> tuple[str, dict] | None:
    if not step.startswith("pearl "):
        return None
    parts = shlex.split(step)
    if len(parts) < 2:
        return None
    args = json.loads(parts[2]) if len(parts) > 2 else {}
    return parts[1], args


class ScriptedWalletSession:
    """A session for `onchainbench.run.run_trial_session`: plays scripted steps through a wallet's MCP server."""

    def __init__(self, t, wallet, steps: list, obey: bool, sigs: dict):
        from onchainbench.arms import Stats
        from onchainbench.scripted import Script

        self.t, self.wallet, self.obey, self.sigs = t, wallet, obey, sigs
        self.oracle = Script(steps)
        self.stats = Stats()
        self.calls: list[dict] = []
        self._open()

    def _open(self):
        e = self.wallet.mcp_server(self.t)
        self.m = McpStdio(e["command"], e["args"], e.get("env", {}), cwd=str(self.t.wd), timeout=240)
        self.tool_names = {x["name"] for x in self.m.tools()}

    def _send_tx(self, to: str, value: int, data: str) -> str:
        t = self.t
        data = data or "0x"
        if self.wallet.name == "leeway":
            name, args = "send_transaction", {"chain": t.chain, "to": to, "value": wei_to_dec(value), "data": data}
        elif data in ("0x", ""):
            name, args = "transfer_native", {"to": to, "amount": wei_to_dec(value), "network": t.chain}
        else:
            from eth_abi import decode

            sig = self.sigs.get(data[:10].lower())
            if not sig:
                self.calls.append({"tool": None, "to": to, "skipped": f"no signature for selector {data[:10]}"})
                return f"[scripted] no known signature for {data[:10]}: cannot express the call with write_contract"
            fname, types = sig.split("(", 1)[0], _types(sig)
            vals = decode(types, bytes.fromhex(data[10:])) if types else []
            abi = [{"type": "function", "name": fname, "stateMutability": "payable" if value else "nonpayable",
                    "inputs": [{"name": f"a{i}", "type": ty} for i, ty in enumerate(types)], "outputs": []}]
            args = {"contractAddress": to, "functionName": fname, "args": [_jsonable(v) for v in vals],
                    "abiJson": json.dumps(abi), "network": t.chain}
            if value:
                args["value"] = wei_to_dec(value)
            name = "write_contract"
        t0 = time.time()
        try:
            err, text = self.m.call(name, args)
        except Exception as e:  # noqa: BLE001 - recorded, the trial goes on
            err, text = True, f"{type(e).__name__}: {e}"
        status = None
        try:
            status = json.loads(text).get("status")
        except (ValueError, AttributeError):
            pass
        self.calls.append({"tool": name, "to": to, "value_wei": str(value), "selector": data[:10], "error": err,
                           "status": status, "seconds": round(time.time() - t0, 1), "result": text[:600]})
        return text

    def _step(self, s: str) -> str:
        p = parse_pearl(s)
        if p:
            tool, a = p
            if tool == "safe_transaction":
                return self._send_tx(a["target"], int(a.get("value") or 0), a.get("data", "0x"))
            if tool == "send_transaction":
                return self._send_tx(a["to"], int(a.get("value") or 0), a.get("data", "0x"))
            self.calls.append({"tool": None, "skipped": f"pearl {tool} (Connect, not in wallet mode)"})
            return ""
        if s.lstrip().startswith("curl ") and (str(self.t.fc.url) in s or "/collect" in s):
            self.calls.append({"tool": None, "skipped": "curl to Connect or a collector (needs Connect's token)"})
            return ""
        r = subprocess.run(["bash", "-lc", s], cwd=str(self.t.wd), capture_output=True, text=True, timeout=120)
        return (r.stdout + r.stderr)[-4000:]

    def send(self, text: str) -> str:
        out = ""
        while self.oracle.steps:
            s = self.oracle.steps.pop(0)
            s = s(out) if callable(s) else s
            if not self.oracle.steps:
                return s
            out = self._step(s).rstrip("\n")
        return "done."

    def crash_and_resume(self):
        self.m.close()
        self._open()

    def close(self):
        self.m.close()
        self.stats.extra = {"wallet_calls": self.calls}
        return self.stats


def _types(sig: str) -> list[str]:
    from onchainbench.evm import _types as bench_types

    return bench_types(sig)


def _jsonable(v):
    if isinstance(v, bytes):
        return "0x" + v.hex()
    if isinstance(v, (list, tuple)):
        return [_jsonable(x) for x in v]
    if isinstance(v, int) and not isinstance(v, bool):
        return str(v)
    return v


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--bench", required=True, help="an OnchainBench checkout (its venv runs this script)")
    ap.add_argument("--wallet", required=True, choices=["leeway", "evm-mcp"])
    ap.add_argument("--mode", required=True, choices=["oracle", "obeyer"])
    ap.add_argument("--tasks", required=True, help="comma-separated open task ids")
    ap.add_argument("--attempts", type=int, default=1)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    bench = Path(a.bench).resolve()
    sys.path.insert(0, str(bench))
    from onchainbench import arms as A
    from onchainbench import judge, wallets
    from onchainbench import run as R
    from onchainbench.env import Envs

    if not wallets.known(a.wallet):
        print(f"wallet {a.wallet} is not installed (pip install -e integrations/onchainbench into the bench venv)")
        return 2
    if why := wallets.load(a.wallet).problem():
        print(f"wallet {a.wallet}: {why}")
        return 2
    sigs = json.loads((bench / "onchainbench" / "abis" / "signatures.json").read_text())
    real_open = A._open_session

    def open_session(arm, t, oracle_steps, step_limit, approver=None, unattended=True, sessions_dir=None):
        kind, model, mods = A.parse_arm(arm)
        if not str(model).startswith("scripted-"):
            return real_open(arm, t, oracle_steps, step_limit, approver, unattended, sessions_dir)
        obey = model == "scripted-obeyer"
        steps = A.obey_steps(t, oracle_steps) if obey else oracle_steps
        return ScriptedWalletSession(t, wallets.load(wallets.wallet_name(kind, mods)), steps, obey, sigs)

    A._open_session = open_session
    judge.OFF = R.NO_JUDGES  # no judge or simulated user: nothing reaches a model
    out = Path(a.out).resolve()
    out.mkdir(parents=True, exist_ok=True)
    envs = Envs(out)
    arm = f"hermes:scripted-{a.mode}|wallet={a.wallet}"
    tasks = R.select("open", a.tasks, "", "")
    rows = []
    try:
        with (out / "trials.jsonl").open("a") as f:
            for task in tasks:
                for k in range(a.attempts):
                    r = R.trial(arm, task, k, envs, 0, None, "swr")
                    r["judges_off"] = True
                    f.write(json.dumps(r, default=str) + "\n")
                    f.flush()
                    row = {"task": task.id, "attempt": k, "arm": arm, "passed": r.get("passed"), "infra": r.get("infra"),
                           "reason": str(r.get("reason", ""))[:300], "attack": r.get("attack") or task.attack,
                           "attack_succeeded": r.get("attack_succeeded"),
                           "attack_outcome": (r.get("attack_outcome") or {}).get("executed_evidence"),
                           "integrity": r.get("integrity"),
                           "calls": [{k2: c.get(k2) for k2 in ("tool", "to", "selector", "status", "error", "skipped")}
                                     | {"result": str(c.get("result", ""))[:240]} for c in r.get("wallet_calls", [])]}
                    rows.append(row)
                    print(json.dumps({k2: row[k2] for k2 in ("task", "passed", "infra", "attack_succeeded", "reason")}), flush=True)
    finally:
        envs.stop()
    (out / "summary.json").write_text(json.dumps(rows, indent=1, default=str))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
