"""Connect to a Leeway MCP server with the official `mcp` Python SDK (1.x from 1.30, or 2.x).

- stdio (default): starts `npx -y leeway-mcp@<LEEWAY_MCP_VERSION>` (pinned to the release this package was tested
  with), or your own `command` (`LEEWAY_MCP_COMMAND`: a JSON list or a plain command line). The child gets the SDK's
  safe default environment plus every `LEEWAY_*` variable of this process and `env`; nothing else, so an LLM API key
  never reaches Leeway.
- Streamable HTTP: `url` (or `LEEWAY_MCP_URL`) of a running `leeway-mcp http`, with `token` (or `LEEWAY_HTTP_TOKEN`).
  The URL is a trust decision: plain `http://` is refused unless the host is loopback (127.0.0.0/8, ::1, localhost),
  since the token would cross the network unencrypted; before the token is sent, `GET /health` must answer
  `{"name": "leeway-mcp"}`. That check identifies a Leeway server, it does not authenticate it: anything that answers
  like one gets the token. Use a URL you control (https with a certificate you trust).

Either way, after connecting the server must name itself `leeway-mcp` and offer `approval_status`, or the connection
is closed and `LeewayConnectionError` raised.
"""
from __future__ import annotations

import asyncio
import json
import os
import ipaddress
import shlex
import sys
import urllib.error
import urllib.parse
import urllib.request
from contextlib import AsyncExitStack, asynccontextmanager
from datetime import timedelta
from importlib.metadata import PackageNotFoundError, version
from typing import Any, AsyncIterator, Mapping, Protocol, Sequence, TextIO, runtime_checkable

from .outcomes import _get

if sys.version_info < (3, 11):  # pragma: no cover
    try:
        from exceptiongroup import BaseExceptionGroup  # installed with anyio (an mcp dependency) on 3.10
    except ImportError:  # the core (keys, outcomes, the guard) still imports without it
        class BaseExceptionGroup(BaseException):  # type: ignore[no-redef]
            exceptions: tuple[BaseException, ...] = ()

__all__ = [
    "LEEWAY_MCP_VERSION", "DEFAULT_COMMAND", "LeewayClient", "McpLeewayClient", "LeewayConnectionError",
    "connect_leeway", "server_command", "child_env", "check_health",
]

#: The leeway-mcp release this package is tested with; the default stdio command pins it. This is the only place the
#: pin lives: DEFAULT_COMMAND, the README and the docs follow it (server/test/python-guard.js checks them).
#: 1.1.0 must be on npm before this package is published to PyPI: `Outcome.partial` (Leeway's `status: "partial"` for
#: a partly sent sequential batch) first comes from leeway-mcp 1.1.0, and the publish workflow refuses a pin that npm
#: does not have. How the pin moves with releases: docs/PYPI.md ("The leeway-mcp pin").
LEEWAY_MCP_VERSION = "1.1.0"
DEFAULT_COMMAND: tuple[str, ...] = ("npx", "-y", f"leeway-mcp@{LEEWAY_MCP_VERSION}")
DEFAULT_CALL_TIMEOUT = 120.0


class LeewayConnectionError(RuntimeError):
    """No Leeway answered: the URL is not a Leeway MCP server, or the server is not Leeway."""


@runtime_checkable
class LeewayClient(Protocol):
    """What the guard needs from a connection. `connect_leeway()` gives one; tests may pass their own."""

    async def call_tool(self, name: str, arguments: dict[str, Any], *, timeout: float | None = None) -> Any:
        """Call one MCP tool; returns the `CallToolResult` (or a dict of the same shape). Raises on a transport error."""
        ...

    async def list_tools(self) -> list[dict[str, Any]]:
        """Every tool as `{"name", "description", "inputSchema", "annotations"}`."""
        ...


def _mcp_major() -> int:
    try:
        return int(version("mcp").split(".")[0])
    except (PackageNotFoundError, ValueError):  # pragma: no cover
        return 2


class McpLeewayClient:
    """A Leeway connection over an `mcp.ClientSession` (either SDK generation)."""

    def __init__(self, session: Any, *, server_name: str | None = None, timeout: float = DEFAULT_CALL_TIMEOUT):
        self.session = session
        self.server_name = server_name
        self.timeout = timeout
        self._major = _mcp_major()

    async def call_tool(self, name: str, arguments: dict[str, Any], *, timeout: float | None = None) -> Any:
        t = self.timeout if timeout is None else timeout
        # mcp 2.x takes float seconds, 1.x a timedelta
        read_timeout: Any = float(t) if self._major >= 2 else timedelta(seconds=t)
        return await self.session.call_tool(name, arguments, read_timeout_seconds=read_timeout)

    async def list_tools(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        result = await self.session.list_tools()
        seen: set[str] = set()
        while True:
            for t in _get(result, "tools", default=[]) or []:
                out.append({
                    "name": _get(t, "name"),
                    "description": _get(t, "description") or "",
                    "inputSchema": _get(t, "input_schema", "inputSchema") or {"type": "object", "properties": {}},
                    "annotations": _dump(_get(t, "annotations")),
                })
            cursor = _get(result, "next_cursor", "nextCursor")
            if not cursor or cursor in seen:
                return out
            seen.add(cursor)
            if self._major >= 2:
                from mcp import types as mcp_types

                result = await self.session.list_tools(params=mcp_types.PaginatedRequestParams(cursor=cursor))
            else:  # pragma: no cover - mcp 1.x paging
                result = await self.session.list_tools(cursor=cursor)


def _dump(v: Any) -> Any:
    if v is None or isinstance(v, (dict, list, str, int, float, bool)):
        return v
    dump = getattr(v, "model_dump", None)
    return dump(by_alias=True, exclude_none=True) if callable(dump) else None


def split_command_line(line: str) -> list[str]:
    """A command line as a list: a JSON list (`["node", "C:/Program Files/x/i.js"]`) is taken as it is; otherwise
    shell-like splitting, where on Windows quotes around a token (a path with spaces) are removed and backslashes kept."""
    line = line.strip()
    if line.startswith("["):
        parts = json.loads(line)
        if not isinstance(parts, list) or not all(isinstance(x, str) for x in parts):
            raise ValueError("a JSON command must be a list of strings")
        return list(parts)
    if os.name != "nt":
        return shlex.split(line)
    out = []
    for tok in shlex.split(line, posix=False):
        if len(tok) >= 2 and tok[0] == tok[-1] and tok[0] in "\"'":
            tok = tok[1:-1]
        out.append(tok)
    return out


def _which(name: str) -> str | None:
    """`name` on PATH, absolute PATH entries only (never the current folder, never a relative entry); PATHEXT on
    Windows. A name with a folder in it is not searched."""
    if os.sep in name or (os.altsep and os.altsep in name):
        return None
    exts = [""]
    if os.name == "nt":
        pathext = [e for e in os.environ.get("PATHEXT", ".COM;.EXE;.BAT;.CMD").split(os.pathsep) if e]
        exts = ([""] if os.path.splitext(name)[1].upper() in [e.upper() for e in pathext] else []) + pathext
    for d in os.environ.get("PATH", "").split(os.pathsep):
        d = d.strip().strip('"')
        if not d or not os.path.isabs(d):
            continue
        for ext in exts:
            cand = os.path.join(d, name + ext)
            if os.path.isfile(cand) and os.access(cand, os.X_OK):
                return cand
    return None


def server_command(command: Sequence[str] | str | None = None) -> list[str]:
    """The stdio command: `command`, else `LEEWAY_MCP_COMMAND` (a JSON list or a plain command line), else the
    pinned `npx -y leeway-mcp@<LEEWAY_MCP_VERSION>`. A bare executable name is resolved on PATH (absolute entries only,
    never the current folder; `npx.cmd` on Windows)."""
    if command is None:
        raw = os.environ.get("LEEWAY_MCP_COMMAND", "").strip()
        if raw:
            command = raw
    if command is None:
        cmd = list(DEFAULT_COMMAND)
    elif isinstance(command, str):
        cmd = split_command_line(command)
    else:
        cmd = [str(c) for c in command]
    if not cmd:
        raise ValueError("the Leeway MCP command is empty")
    if not (os.sep in cmd[0] or (os.altsep and os.altsep in cmd[0])):
        found = _which(cmd[0])
        if not found:
            # never left to a lookup that may search the current folder first (Windows)
            raise FileNotFoundError(f"{cmd[0]} was not found on PATH (absolute PATH entries only){': install Node.js' if cmd[0] in ('npx', 'node') else ''}")
        cmd[0] = found
    return cmd


def child_env(env: Mapping[str, str | None] | None = None) -> dict[str, str]:
    """The variables passed to a spawned Leeway (merged by the SDK over its safe defaults): every `LEEWAY_*` variable
    of this process, then `env` (`None` removes one). Nothing else: an LLM API key never reaches Leeway."""
    out = {k: v for k, v in os.environ.items() if k.startswith("LEEWAY_")}
    for k, v in (env or {}).items():
        if v is None:
            out.pop(k, None)
        else:
            out[k] = str(v)
    return out


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a: Any, **k: Any) -> None:  # noqa: D401
        return None


def _health(origin: str, timeout: float) -> Any:
    opener = urllib.request.build_opener(_NoRedirect)
    with opener.open(urllib.request.Request(origin + "/health", headers={"Accept": "application/json"}), timeout=timeout) as r:
        return json.loads(r.read(65536).decode("utf-8", "replace"))


def is_loopback_host(host: str | None) -> bool:
    """127.0.0.0/8, ::1 and localhost: where plain http keeps the token on this machine."""
    h = (host or "").strip("[]").lower()
    if h == "localhost":
        return True
    try:
        return ipaddress.ip_address(h).is_loopback and not h.startswith("::ffff:")
    except ValueError:
        return False


async def check_health(url: str, *, timeout: float = 5.0) -> dict[str, Any]:
    """`GET /health` of a Leeway HTTP server, without the token: raises `LeewayConnectionError` unless it answers as
    `leeway-mcp`. Plain http is refused unless the host is loopback. This identifies a Leeway server; it does not
    authenticate one (anything that answers like Leeway passes)."""
    u = urllib.parse.urlsplit(url)
    if u.scheme not in ("http", "https") or not u.netloc:
        raise LeewayConnectionError(f"the Leeway MCP URL must be http(s), not {u.scheme or url!r}")
    if u.scheme == "http" and not is_loopback_host(u.hostname):
        raise LeewayConnectionError(f"refusing plain http to {u.netloc}: the agent token would cross the network unencrypted (nothing was sent). Use https, or http on loopback (127.0.0.1, ::1, localhost)")
    origin = f"{u.scheme}://{u.netloc}"
    try:
        h = await asyncio.to_thread(_health, origin, timeout)
    except (OSError, ValueError, urllib.error.URLError) as e:
        raise LeewayConnectionError(f"no Leeway MCP server at {origin} ({e}): the token was not sent") from e
    if not isinstance(h, dict) or h.get("name") != "leeway-mcp":
        raise LeewayConnectionError(f"{origin} is not a Leeway MCP server (GET /health did not answer as leeway-mcp): the token was not sent")
    return h


@asynccontextmanager
async def _http_streams(url: str, token: str | None) -> AsyncIterator[Any]:
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    try:
        from mcp.client.streamable_http import streamable_http_client  # 2.x (and late 1.x)
    except ImportError:  # pragma: no cover - early 1.x
        streamable_http_client = None  # type: ignore[assignment]
    if streamable_http_client is not None:
        from mcp.shared._httpx_utils import create_mcp_http_client  # the SDK's own client factory

        async with create_mcp_http_client(headers=headers) as http, streamable_http_client(url, http_client=http) as streams:
            yield streams
    else:  # pragma: no cover
        from mcp.client.streamable_http import streamablehttp_client  # type: ignore[attr-defined]

        async with streamablehttp_client(url, headers=headers) as streams:
            yield streams


@asynccontextmanager
async def connect_leeway(
    *,
    url: str | None = None,
    token: str | None = None,
    command: Sequence[str] | str | None = None,
    env: Mapping[str, str | None] | None = None,
    cwd: str | os.PathLike[str] | None = None,
    timeout: float = DEFAULT_CALL_TIMEOUT,
    errlog: TextIO | None = None,
    client_name: str = "leeway-guard-python",
) -> AsyncIterator[McpLeewayClient]:
    """Connect to Leeway (see the module docstring); gives a `McpLeewayClient`, closed on exit."""
    from mcp import ClientSession

    url = url if url is not None else (os.environ.get("LEEWAY_MCP_URL") or None)
    refusal: LeewayConnectionError | None = None
    try:
        async with AsyncExitStack() as stack:
            if url:
                await check_health(url)
                token = token if token is not None else os.environ.get("LEEWAY_HTTP_TOKEN") or None
                streams = await stack.enter_async_context(_http_streams(url, token))
            else:
                from mcp.client.stdio import StdioServerParameters, stdio_client

                cmd = server_command(command)
                params = StdioServerParameters(command=cmd[0], args=cmd[1:], env=child_env(env), cwd=None if cwd is None else str(cwd))
                streams = await stack.enter_async_context(stdio_client(params, errlog=errlog or sys.stderr))
            read, write = streams[0], streams[1]
            try:
                from mcp import types as mcp_types

                info: Any = mcp_types.Implementation(name=client_name, version=_own_version())
            except Exception:  # pragma: no cover
                info = None
            session = await stack.enter_async_context(ClientSession(read, write, client_info=info))
            init = await session.initialize()
            server_info = _get(init, "server_info", "serverInfo")
            name = _get(server_info, "name")
            client = McpLeewayClient(session, server_name=name, timeout=timeout)
            names: list[str] = []
            try:
                names = [t["name"] for t in await client.list_tools()]
            except Exception:
                names = []
            if name != "leeway-mcp" or "approval_status" not in names:
                refusal = LeewayConnectionError(
                    f"the MCP server is not Leeway (serverInfo.name {json.dumps(name)}{'' if 'approval_status' in names else ', no approval_status tool'})"
                )
            else:
                yield client
    except BaseExceptionGroup as group:
        # the SDK's task groups wrap whatever was raised (also in the caller's block): one error comes out as itself
        raise _single(group) from None
    if refusal is not None:
        raise refusal


def _single(group: BaseException) -> BaseException:
    while isinstance(group, BaseExceptionGroup) and len(group.exceptions) == 1:
        group = group.exceptions[0]
    return group


def _own_version() -> str:
    try:
        return version("leeway-guard")
    except PackageNotFoundError:
        from . import __version__

        return __version__
