from __future__ import annotations

import json
import os
import stat
import sys
from pathlib import Path

import pytest

from leeway_guard import FileStore


def test_file_store_survives_a_restart(tmp_path: Path) -> None:
    p = tmp_path / "sub" / "guard.json"
    s = FileStore(p)
    s["call_1"] = {"name": "x402_pay", "outcome": {"status": "parked", "tool": "x402_pay", "approval_id": "ABCDEF0123456789"}}
    s["unknown\nx"] = {"unknown": True}
    del s["unknown\nx"]
    again = FileStore(p)
    assert dict(again) == {"call_1": s["call_1"]}
    assert json.loads(p.read_text(encoding="utf-8"))["items"]["call_1"]["outcome"]["approval_id"] == "ABCDEF0123456789"
    assert not [f for f in p.parent.iterdir() if f.name.endswith(".tmp")]


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX file modes")
def test_file_store_is_private(tmp_path: Path) -> None:
    p = tmp_path / "guard.json"
    FileStore(p)["k"] = {"v": 1}
    assert stat.S_IMODE(os.stat(p).st_mode) == 0o600


def test_unreadable_file_starts_empty(tmp_path: Path) -> None:
    p = tmp_path / "guard.json"
    p.write_text("{not json", encoding="utf-8")
    s = FileStore(p)
    assert len(s) == 0
    s["k"] = 1
    assert FileStore(p)["k"] == 1
