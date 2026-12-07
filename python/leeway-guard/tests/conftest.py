from __future__ import annotations

import asyncio
import json
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "src"))

from leeway_guard import LeewayGuard, connect_leeway  # noqa: E402

FAKE = HERE / "fake_leeway.py"


def run(coro: Any) -> Any:
    return asyncio.run(coro)


class FakeLeeway:
    """The fake server's state file, and connections to new server processes that share it."""

    def __init__(self, state: Path, errlog: Path, **env: str):
        self.state = state
        self.errlog = errlog
        self.env = {"FAKE_LEEWAY_STATE": str(state), **env}

    def read(self) -> dict[str, Any]:
        try:
            return json.loads(self.state.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def write(self, **changes: Any) -> None:
        s = self.read()
        s.update(changes)
        self.state.write_text(json.dumps(s), encoding="utf-8")

    def decide(self, approval_id: str, status: str) -> None:
        """The owner's decision, as Leeway's own channels would record it."""
        s = self.read()
        s["approvals"][approval_id]["status"] = status
        self.state.write_text(json.dumps(s), encoding="utf-8")

    @property
    def sends(self) -> int:
        return int(self.read().get("sends", 0))

    @property
    def keys_seen(self) -> list[Any]:
        return list(self.read().get("keys_seen", []))

    def signing_calls(self) -> list[dict[str, Any]]:
        return [c for c in self.read().get("calls", []) if c["tool"] in ("send_transaction", "x402_pay")]

    @asynccontextmanager
    async def connect(self, **env: str) -> AsyncIterator[Any]:
        with open(self.errlog, "a", encoding="utf-8") as err:
            async with connect_leeway(command=[sys.executable, str(FAKE)], env={**self.env, **env}, errlog=err) as client:
                yield client

    @asynccontextmanager
    async def guard(self, **options: Any) -> AsyncIterator[LeewayGuard]:
        async with self.connect() as client:
            yield LeewayGuard(client, **options)


@pytest.fixture
def fake(tmp_path: Path) -> FakeLeeway:
    return FakeLeeway(tmp_path / "fake-state.json", tmp_path / "fake-stderr.log")


@pytest.fixture
def fake_old(tmp_path: Path) -> FakeLeeway:
    return FakeLeeway(tmp_path / "fake-state.json", tmp_path / "fake-stderr.log", FAKE_LEEWAY_NO_KEYS="1")
