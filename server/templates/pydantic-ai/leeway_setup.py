"""Starts Leeway for this project and runs the owner's steps. Used by agent.py and owner.py.

- Testnet only: the chain comes from settings.py; a chain that is not a known testnet is refused unless ALLOW_MAINNET
  is True there (assert_chain). The environment cannot change either: every LEEWAY_* variable of your shell is dropped
  for the Leeway processes, which get only what is built here.
- State: a new folder in the OS temp directory per run (ledger, approvals, the session, the test wallet's key file),
  used as the Leeway processes' home folder, so ~/.leeway-mcp is never read or written. LEEWAY_DEMO_STATE picks another
  folder: a new or empty one, or one an earlier run made (it holds the .leeway-demo-state marker); your home folder,
  Leeway's own state folder and anything inside it are refused.
- The Leeway server is always this project's own node_modules/leeway-mcp, started over stdio: LEEWAY_MCP_URL and
  LEEWAY_MCP_COMMAND in your shell (another Leeway server, possibly on a mainnet) are ignored.
- Limits: leeway.config.env (the format `leeway-mcp init` writes) is copied to <state>/.leeway-mcp/config.env, where
  Leeway reads it as its config file. Leeway treats that file as untrusted: it can only make the defaults stricter.
- No owner key on a testnet: this throwaway demo runs its Leeway (the server and the owner's CLI) with
  LEEWAY_UNKEYED_OWNER=agent-can-approve, Leeway's explicit opt-out from the owner-key rule: the owner's CLI may
  approve and start a session without a passphrase, and the server accepts those decisions. Leeway warns at start and
  on each owner step. With it, the agent could approve too if it had a shell: never set it for real use; run
  `npx leeway-mcp owner-key init` instead ("Before mainnet" in the tutorial).
- A mainnet never gets the opt-out: it needs OWNER_PUBKEY in settings.py, or nothing starts (owner_key_settings).
- The wallet: `leeway-mcp init-wallet` makes a throwaway key in the state folder. It holds nothing, it is never
  printed, and it never enters this process: only the Leeway server reads it.
"""
from __future__ import annotations

import base64
import binascii
import contextlib
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, AsyncIterator

from settings import ALLOW_MAINNET, CHAIN, OWNER_PUBKEY

HERE = Path(__file__).resolve().parent
ENTRY = HERE / "node_modules" / "leeway-mcp" / "src" / "index.js"
OFFLINE = HERE / "offline.mjs"
STATE_MARKER = ".leeway-demo-state"
# Testnets Leeway knows. Any other chain name counts as a mainnet.
TESTNETS: tuple[str, ...] = ("base-sepolia", "sepolia", "polygon-amoy", "elysium-testnet")
# what a Node process needs from your environment; nothing else of it reaches the Leeway CLI
PASS = ("PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "NO_COLOR")


def assert_chain(chain: object = CHAIN, allow_mainnet: object = ALLOW_MAINNET) -> str:
    """Refuses a mainnet chain unless settings.py says ALLOW_MAINNET = True (exactly True)."""
    if not isinstance(chain, str) or not re.fullmatch(r"[a-z0-9-]{1,32}", chain):
        raise ValueError(f"settings.py: CHAIN {chain!r} is not a chain name")
    if chain in TESTNETS or allow_mainnet is True:
        return chain
    raise ValueError(f'settings.py: CHAIN is "{chain}", which is not a testnet ({", ".join(TESTNETS)}). This project is testnet only: nothing was started. To sign on a mainnet, set ALLOW_MAINNET = True in settings.py after reading "Before mainnet" in the tutorial.')


_ED25519_SPKI = bytes.fromhex("302a300506032b6570032100")  # DER prefix of an Ed25519 SubjectPublicKeyInfo


def valid_owner_pubkey(value: object) -> str | None:
    """OWNER_PUBKEY if it is an Ed25519 public key as `leeway-mcp owner-key show` prints it (canonical base64 SPKI), else None."""
    s = value.strip() if isinstance(value, str) else ""
    try:
        der = base64.b64decode(s, validate=True) if re.fullmatch(r"[A-Za-z0-9+/]+={0,2}", s) else b""
    except (binascii.Error, ValueError):
        return None
    ok = len(der) == 44 and der.startswith(_ED25519_SPKI) and base64.b64encode(der).decode("ascii") == s
    return s if ok else None


def owner_key_settings(chain: str, owner_pubkey: object = OWNER_PUBKEY, home: str | None = None) -> dict[str, str]:
    """The owner side: the opt-out on a testnet only; a mainnet needs a valid OWNER_PUBKEY (pinned), or nothing starts."""
    if chain in TESTNETS:
        return {"LEEWAY_UNKEYED_OWNER": "agent-can-approve"}
    pub = valid_owner_pubkey(owner_pubkey)
    if pub is None:
        what = "is not a valid owner key" if owner_pubkey else "is empty"
        raise ValueError(
            f'settings.py: CHAIN "{chain}" is not a testnet and OWNER_PUBKEY {what}: nothing was started. A mainnet needs an owner key; '
            "the demo's opt-out (LEEWAY_UNKEYED_OWNER=agent-can-approve) is for testnets only. Do \"Before mainnet\" in the tutorial: "
            "1. `npx leeway-mcp owner-key init` in your own terminal, then OWNER_PUBKEY = what `owner-key show` prints; 2. your own wallet "
            "or signer, a lasting state folder; 3. remove LEEWAY_SESSION_HTTP_LOOPBACK and the stub; 4. then CHAIN and ALLOW_MAINNET."
        )
    return {"LEEWAY_OWNER_PUBKEY": pub, "LEEWAY_OWNER_KEY_FILE": os.path.join(home or str(Path.home()), ".leeway-mcp", "owner-key.json")}


def leeway_settings(state: str) -> dict[str, str]:
    """The Leeway settings of this project (environment of the Leeway processes), after the chain check."""
    chain = assert_chain()
    return {
        "HOME": state, "USERPROFILE": state,  # ~/.leeway-mcp is <state>/.leeway-mcp
        "LEEWAY_EXECUTION": "on", "LEEWAY_EXECUTION_CHAINS": chain,
        "LEEWAY_SESSION_HTTP_LOOPBACK": "on",  # sessions may name the local stub (http on 127.0.0.1); off by default in Leeway
        **owner_key_settings(chain),
    }


def node_entry() -> Path:
    if not ENTRY.is_file():
        raise RuntimeError(f"{ENTRY} is missing: run `npm install` in this folder first (it installs the pinned leeway-mcp)")
    return ENTRY


def server_env(state: str) -> dict[str, str | None]:
    """For LeewayGuard.connect: drop every LEEWAY_* variable of this process, then this project's settings."""
    env: dict[str, str | None] = {k: None for k in os.environ if k.upper().startswith("LEEWAY_")}
    env.update(leeway_settings(state))
    # the demo merchant stub is plain http on 127.0.0.1: since leeway-mcp 1.4.0 x402 merchants are public https only unless
    # LEEWAY_X402_ALLOW_LOOPBACK=on, which the server gets on a testnet only (a mainnet run never reaches this machine)
    if assert_chain() in TESTNETS:
        env["LEEWAY_X402_ALLOW_LOOPBACK"] = "on"
    return env


def cli_env(state: str) -> dict[str, str]:
    """The owner's CLI: what a terminal needs from your environment, then this project's settings."""
    env = {k: v for k, v in os.environ.items() if k.upper() in PASS}
    env.update(leeway_settings(state))
    return env


def _real(p: str | Path) -> str:
    try:
        return os.path.realpath(p)
    except OSError:
        return os.path.abspath(p)


def _inside(folder: str | Path, p: str | Path) -> bool:
    a, b = _real(folder), _real(p)
    if os.name == "nt":
        a, b = a.lower(), b.lower()
    try:
        return os.path.commonpath([a, b]) == a
    except ValueError:  # different drives
        return False


def prepare_state(environ: dict[str, str] | None = None, home: str | None = None) -> str:
    """The state folder: new under the OS temp directory, or LEEWAY_DEMO_STATE. Holds Leeway's config file, copied in."""
    environ = dict(os.environ) if environ is None else environ
    home = home or str(Path.home())
    wanted = environ.get("LEEWAY_DEMO_STATE")
    if wanted:
        state = os.path.abspath(wanted)
        if _inside(state, home):
            raise ValueError(f"LEEWAY_DEMO_STATE ({state}) is your home folder or a folder above it: Leeway would read and write your own ~/.leeway-mcp. Choose a new folder for the demo.")
        if _inside(os.path.join(home, ".leeway-mcp"), state):
            raise ValueError(f"LEEWAY_DEMO_STATE ({state}) is inside Leeway's own state folder. Choose a new folder for the demo.")
        if os.path.lexists(state):
            if os.path.islink(state) or not os.path.isdir(state):
                raise ValueError(f"LEEWAY_DEMO_STATE ({state}) is not a plain folder")
            if os.listdir(state) and not os.path.exists(os.path.join(state, STATE_MARKER)):
                raise ValueError(f"LEEWAY_DEMO_STATE ({state}) is a folder with files in it that no demo run made (no {STATE_MARKER} marker). Choose a new or empty folder.")
        else:
            os.makedirs(state, mode=0o700)
    else:
        state = tempfile.mkdtemp(prefix="leeway-pydantic-ai-")
    marker = os.path.join(state, STATE_MARKER)
    if not os.path.exists(marker):
        with open(marker, "x", encoding="utf-8") as f:
            f.write("state folder of the leeway-mcp pydantic-ai demo (ledger, approvals, a throwaway key)\n")
    os.makedirs(os.path.join(state, ".leeway-mcp"), mode=0o700, exist_ok=True)
    cfg = os.path.join(state, ".leeway-mcp", "config.env")
    if not os.path.exists(cfg):
        with open(cfg, "xb") as f:
            f.write((HERE / "leeway.config.env").read_bytes())
    return state


def owner(state: str, args: list[str]) -> tuple[int, str]:
    """Run the Leeway CLI as the owner against the state folder: (exit code, stdout then stderr)."""
    r = subprocess.run(["node", str(node_entry()), *args], env=cli_env(state), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
    return r.returncode, (r.stdout + r.stderr).strip()


def approve_command(state: str, approval_id: str) -> str:
    """The owner's approval, as a command for another terminal in this folder."""
    return f'python owner.py approve {approval_id} --state "{state}"'


@contextlib.asynccontextmanager
async def start_leeway(state: str, *, offline: bool = False) -> AsyncIterator[Any]:
    """The throwaway wallet, then the MCP server over stdio (this project's own leeway-mcp) behind a LeewayGuard.
    `offline`: the server runs with offline.mjs preloaded (no network at all)."""
    from leeway_guard import LeewayGuard

    code, out = owner(state, ["init-wallet"])
    if code != 0:
        raise RuntimeError(f"leeway-mcp init-wallet failed:\n{out}")
    preload = ["--import", OFFLINE.as_uri()] if offline else []
    # url="" and an explicit command: LEEWAY_MCP_URL / LEEWAY_MCP_COMMAND in your shell would otherwise pick another
    # Leeway server, where none of this project's settings apply. Always stdio, always this project's server.
    async with LeewayGuard.connect(url="", command=["node", *preload, str(node_entry())], env=server_env(state), errlog=sys.stderr) as guard:
        yield guard
