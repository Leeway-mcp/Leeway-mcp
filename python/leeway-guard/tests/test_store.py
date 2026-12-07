from __future__ import annotations

import json
import os
import stat
import sys
from pathlib import Path

import pytest

from typing import Any

from leeway_guard import FileStore
from leeway_guard.store import RENAME_BACKOFF, StoreWriteError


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


def test_unreadable_file_is_moved_aside_never_overwritten(tmp_path: Path) -> None:
    p = tmp_path / "guard.json"
    p.write_text("{not json", encoding="utf-8")
    s = FileStore(p)
    assert len(s) == 0 and s.moved_aside is not None and s.moved_aside.name.startswith("guard.json.corrupt-")
    assert s.moved_aside.read_text(encoding="utf-8") == "{not json"  # kept for the owner to inspect
    s["k"] = 1
    assert FileStore(p)["k"] == 1 and s.moved_aside.exists()


def test_not_utf8_or_wrong_shape_is_moved_aside(tmp_path: Path) -> None:
    for i, content in enumerate((b"\xff\xfe\x00garbage", b'{"other": 1}', b"[1, 2]")):
        p = tmp_path / f"g{i}.json"
        p.write_bytes(content)
        s = FileStore(p)
        assert len(s) == 0 and s.moved_aside is not None and s.moved_aside.read_bytes() == content


def test_a_store_that_cannot_be_moved_aside_refuses_to_start(tmp_path: Path, monkeypatch: Any) -> None:
    import leeway_guard.store as store_mod

    p = tmp_path / "guard.json"
    p.write_text("{not json", encoding="utf-8")

    def no_replace(*a: Any) -> None:
        raise PermissionError(13, "denied")

    monkeypatch.setattr(store_mod.os, "replace", no_replace)
    with pytest.raises(StoreWriteError, match="cannot be moved aside"):
        FileStore(p)
    assert p.read_text(encoding="utf-8") == "{not json"


def test_replace_is_retried_with_backoff(tmp_path: Path, monkeypatch: Any) -> None:
    import leeway_guard.store as store_mod

    real = store_mod.os.replace
    fails = {"n": 2}

    def flaky(src: Any, dst: Any) -> None:
        if fails["n"] > 0:
            fails["n"] -= 1
            raise PermissionError(13, "sharing violation")
        real(src, dst)

    monkeypatch.setattr(store_mod.os, "replace", flaky)
    p = tmp_path / "guard.json"
    s = FileStore(p)
    s["k"] = {"v": 1}
    assert fails["n"] == 0 and not s.dirty and s.write_failures == 0 and FileStore(p)["k"] == {"v": 1}
    assert len(RENAME_BACKOFF) >= 3


def test_a_failed_write_is_kept_and_raised_as_store_write_error(tmp_path: Path, monkeypatch: Any) -> None:
    import leeway_guard.store as store_mod

    real = store_mod.os.replace
    monkeypatch.setattr(store_mod.os, "replace", lambda *a: (_ for _ in ()).throw(PermissionError(13, "locked")))
    p = tmp_path / "guard.json"
    s = FileStore(p)
    with pytest.raises(StoreWriteError):
        s["k"] = 1
    assert s["k"] == 1 and s.dirty and s.write_failures == 1 and not p.exists()
    assert not [f for f in tmp_path.iterdir() if f.name.endswith(".tmp")]
    monkeypatch.setattr(store_mod.os, "replace", real)
    assert s.flush() and FileStore(p)["k"] == 1
