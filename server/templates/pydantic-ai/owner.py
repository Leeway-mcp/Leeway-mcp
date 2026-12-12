"""The owner's commands against a demo run's state folder (Leeway's own CLI, `leeway-mcp approve`, run there):

    python owner.py approve <approval id> --state <folder>
    python owner.py deny <approval id> --state <folder>
    python owner.py sessions --state <folder>
    python owner.py verify --state <folder>

agent.py prints the approve command with its folder when it waits for you.
"""
from __future__ import annotations

import os
import re
import sys

from leeway_setup import STATE_MARKER, owner

USAGE = "usage: python owner.py approve|deny <approval id> --state <folder> | sessions --state <folder> | verify --state <folder>"


def fail(msg: str) -> None:
    sys.exit(f"{msg}\n{USAGE}")


def main(args: list[str]) -> int:
    if "--state" not in args or args.index("--state") + 1 >= len(args):
        fail("--state <folder> is missing")
    i = args.index("--state")
    state = os.path.abspath(args[i + 1])
    rest = args[:i] + args[i + 2:]
    if not os.path.exists(os.path.join(state, STATE_MARKER)) or not os.path.exists(os.path.join(state, ".leeway-mcp", "config.env")):
        fail(f"{state} is not a demo state folder")
    cmd, ident = (rest + ["", ""])[:2]
    commands = {"approve": ["approve", ident], "deny": ["deny", ident], "sessions": ["session", "list"], "verify": ["ledger", "verify"]}
    if cmd not in commands:
        fail(f"unknown command {cmd!r}")
    if cmd in ("approve", "deny") and not re.fullmatch(r"[0-9A-Fa-f]{16}", ident):
        fail("an approval id is 16 hex characters")
    code, out = owner(state, commands[cmd])
    print(out)
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
