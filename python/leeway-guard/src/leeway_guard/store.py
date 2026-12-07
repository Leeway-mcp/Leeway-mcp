"""Where the guard keeps parked calls and its "outcome unknown" memory: a dict by default, or a JSON file.

`FileStore(path)` keeps them across a restart of the agent process: a parked call can be resumed (asked again, retried
with its approval id once the owner approved), and a call whose outcome is unknown is asked again under the same
idempotency key instead of running as a new call. Leeway keeps its own record under the key either way; the file store
keeps the guard's side (which call id parked, which approval id) so the framework's interruption can be restored.
"""
from __future__ import annotations

import json
import logging
import os
import tempfile
import threading
import time
from collections.abc import Iterator, MutableMapping
from pathlib import Path
from typing import Any

__all__ = ["FileStore", "MemoryStore", "StoreWriteError", "RENAME_BACKOFF"]

log = logging.getLogger("leeway_guard")

MemoryStore = dict
"""The default store: a plain dict (one process, gone on restart)."""

#: Delays (seconds) between attempts to replace the file: on Windows a reader that opened it without FILE_SHARE_DELETE
#: (an editor, a virus scanner, a backup agent, another process) blocks the replace for a moment.
RENAME_BACKOFF: tuple[float, ...] = (0.01, 0.03, 0.06, 0.12, 0.25)


class StoreWriteError(OSError):
    """The store file could not be written; the change is kept in memory and written with the next change or `flush()`."""


class FileStore(MutableMapping[str, Any]):
    """A dict kept in a JSON file (`{"items": {...}}`), written whole on every change.

    - Written atomically: a temp file in the same folder, then `os.replace`, retried with a short backoff
      (`RENAME_BACKOFF`). If the file still cannot be replaced, the change stays in memory (this process still knows the
      call), `dirty` is set, the error is logged and `StoreWriteError` raised; the guard catches it and returns the real
      outcome flagged `store_write_failed` (never an exception after Leeway answered). `flush()` writes it later.
    - A file that exists but cannot be read or parsed is moved aside to `<name>.corrupt-<time>-<pid>` (never
      overwritten) and the store starts empty: Leeway's record under each idempotency key still answers. If it cannot be
      moved aside, the constructor raises (before any call is routed).
    - Permissions: mode 0600 in a 0700 folder on POSIX. On Windows `chmod` only sets the read-only flag; the file
      inherits the folder's ACL, so keep it in a folder only the agent's user can read (the default per-user
      `%LOCALAPPDATA%` is; a shared folder is not). The file holds call records and approval ids, no keys.

    One agent process per file. Values must be JSON (the guard's records are).
    """

    def __init__(self, path: str | os.PathLike[str]):
        self.path = Path(path)
        self._lock = threading.Lock()
        self._items: dict[str, Any] = {}
        self.dirty = False
        self.write_failures = 0
        self.last_write_error: BaseException | None = None
        self.moved_aside: Path | None = None
        try:
            raw = self.path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return
        except (OSError, ValueError) as e:  # unreadable, or not UTF-8
            self._move_aside(e)
            return
        try:
            data = json.loads(raw)
            items = data.get("items") if isinstance(data, dict) else None
            if not isinstance(items, dict):
                raise ValueError("no items object")
            self._items = dict(items)
        except ValueError as e:
            self._move_aside(e)

    def _move_aside(self, why: BaseException) -> None:
        aside = self.path.with_name(f"{self.path.name}.corrupt-{time.strftime('%Y%m%dT%H%M%S')}-{os.getpid()}")
        try:
            os.replace(self.path, aside)
        except OSError as e:
            raise StoreWriteError(f"the guard store {self.path} cannot be read ({why}) and cannot be moved aside ({e}); fix or move it before starting") from e
        self.moved_aside = aside
        log.warning("leeway_guard: the guard store %s could not be read (%s); moved aside to %s and started empty", self.path, why, aside.name)

    def _save(self) -> None:
        tmp: str | None = None
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            text = json.dumps({"items": self._items}, ensure_ascii=False, separators=(",", ":"))
            fd, tmp = tempfile.mkstemp(prefix=self.path.name + ".", suffix=".tmp", dir=str(self.path.parent))
            try:
                os.chmod(tmp, 0o600)
            except OSError:  # pragma: no cover - platforms without modes
                pass
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(text)
                f.flush()
                os.fsync(f.fileno())
            for delay in (*RENAME_BACKOFF, None):
                try:
                    os.replace(tmp, self.path)
                    break
                except OSError:
                    if delay is None:
                        raise
                    time.sleep(delay)
            tmp = None
            self.dirty = False
            self.last_write_error = None
        except OSError as e:
            self.dirty = True
            self.write_failures += 1
            self.last_write_error = e
            log.error("leeway_guard: could not write the guard store %s (%s); the change is kept in memory and written with the next change", self.path, e)
            raise StoreWriteError(f"could not write the guard store {self.path}: {e}") from e
        finally:
            if tmp is not None:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass

    def flush(self) -> bool:
        """Write the file now (after a failed write). True when it was written."""
        with self._lock:
            try:
                self._save()
                return True
            except StoreWriteError:
                return False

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
