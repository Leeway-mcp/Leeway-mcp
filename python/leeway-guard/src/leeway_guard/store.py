"""Where the guard keeps parked calls and its "outcome unknown" memory: a dict by default, or a JSON file.

`FileStore(path)` keeps them across a restart of the agent process: a parked call can be resumed (asked again, retried
with its approval id once the owner approved), and a call whose outcome is unknown is asked again under the same
idempotency key instead of running as a new call. Leeway keeps its own record under the key either way; the file store
keeps the guard's side (which call id parked, which approval id) so the framework's interruption can be restored.
"""
from __future__ import annotations

import json
import os
import tempfile
import threading
from collections.abc import Iterator, MutableMapping
from pathlib import Path
from typing import Any

__all__ = ["FileStore", "MemoryStore"]

MemoryStore = dict
"""The default store: a plain dict (one process, gone on restart)."""


class FileStore(MutableMapping[str, Any]):
    """A dict kept in a JSON file (`{"items": {...}}`), written whole on every change.

    Written atomically (a temp file in the same folder, then `os.replace`) with mode 0600 in a 0700 folder where the
    platform supports modes. One agent process per file. Values must be JSON (the guard's records are). A file that
    cannot be read starts empty (the guard then asks Leeway, whose record under the idempotency key still answers).
    """

    def __init__(self, path: str | os.PathLike[str]):
        self.path = Path(path)
        self._lock = threading.Lock()
        self._items: dict[str, Any] = {}
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            items = data.get("items") if isinstance(data, dict) else None
            self._items = dict(items) if isinstance(items, dict) else {}
        except (OSError, ValueError):
            self._items = {}

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        text = json.dumps({"items": self._items}, ensure_ascii=False, separators=(",", ":"))
        fd, tmp = tempfile.mkstemp(prefix=self.path.name + ".", suffix=".tmp", dir=str(self.path.parent))
        try:
            try:
                os.chmod(tmp, 0o600)
            except OSError:  # pragma: no cover - platforms without modes
                pass
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(text)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def __getitem__(self, key: str) -> Any:
        return self._items[key]

    def __setitem__(self, key: str, value: Any) -> None:
        with self._lock:
            self._items[key] = json.loads(json.dumps(value, default=str))
            self._save()

    def __delitem__(self, key: str) -> None:
        with self._lock:
            del self._items[key]
            self._save()

    def __iter__(self) -> Iterator[str]:
        return iter(list(self._items))

    def __len__(self) -> int:
        return len(self._items)

    def clear(self) -> None:
        with self._lock:
            self._items.clear()
            self._save()
