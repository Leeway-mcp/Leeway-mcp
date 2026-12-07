"""Connecting: the URL is a trust decision (GET /health before the token), and the command and environment rules."""
from __future__ import annotations

import json
import os
import re
import shutil
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

import pytest

from conftest import run
from leeway_guard import DEFAULT_COMMAND, LEEWAY_MCP_VERSION, LeewayConnectionError, connect_leeway
from leeway_guard.client import child_env, server_command


def test_default_command_pins_the_tested_release(monkeypatch: Any) -> None:
    monkeypatch.delenv("LEEWAY_MCP_COMMAND", raising=False)
    # one pin (client.LEEWAY_MCP_VERSION), an exact release: never a range, a dist-tag or @latest
    assert re.fullmatch(r"\d+\.\d+\.\d+", LEEWAY_MCP_VERSION)
    # Outcome.partial maps Leeway's status "partial", which leeway-mcp sends from 1.1.0 on
    assert tuple(int(p) for p in LEEWAY_MCP_VERSION.split(".")) >= (1, 1, 0)
    assert DEFAULT_COMMAND == ("npx", "-y", f"leeway-mcp@{LEEWAY_MCP_VERSION}")
    if shutil.which("npx"):
        assert server_command()[1:] == ["-y", f"leeway-mcp@{LEEWAY_MCP_VERSION}"]
    monkeypatch.setenv("LEEWAY_MCP_COMMAND", json.dumps([sys.executable, "server.js"]))
    assert server_command()[1:] == ["server.js"]


def test_the_readme_names_the_pin() -> None:
    readme = (Path(__file__).resolve().parents[1] / "README.md").read_text(encoding="utf-8")
    assert f"npx -y leeway-mcp@{LEEWAY_MCP_VERSION}" in readme
    assert not re.search(r"leeway-mcp@(?!" + re.escape(LEEWAY_MCP_VERSION) + r"\b|latest\b|<)", readme)


def test_child_env_passes_only_leeway_settings(monkeypatch: Any) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "sk-never")
    monkeypatch.setenv("LEEWAY_PER_TX_LIMIT_USD", "5")
    monkeypatch.setenv("LEEWAY_TELEGRAM_BOT_TOKEN", "x")
    env = child_env({"LEEWAY_TELEGRAM_BOT_TOKEN": None, "EXTRA": "1"})
    assert "OPENAI_API_KEY" not in env and env["LEEWAY_PER_TX_LIMIT_USD"] == "5" and "LEEWAY_TELEGRAM_BOT_TOKEN" not in env and env["EXTRA"] == "1"


def test_only_http_urls() -> None:
    async def main() -> None:
        async with connect_leeway(url="file:///etc/passwd"):
            pass
    with pytest.raises(LeewayConnectionError, match="must be http"):
        run(main())


def test_not_leeway_health_is_refused(tmp_path: Path) -> None:
    seen: list[Any] = []

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a: Any) -> None:
            pass

        def do_GET(self) -> None:  # noqa: N802
            seen.append(self.headers.get("Authorization"))
            body = json.dumps({"name": "something-else"}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    async def main() -> None:
        async with connect_leeway(url=f"http://127.0.0.1:{srv.server_address[1]}/mcp", token="secret-token"):
            pass

    try:
        with pytest.raises(LeewayConnectionError, match="not a Leeway MCP server"):
            run(main())
        assert seen == [None]  # the token never left
    finally:
        srv.shutdown()


# ---------------------------------------------------------------- red team AC-P3: plain http only to loopback

def test_plain_http_to_another_host_is_refused_before_any_request() -> None:
    import time

    async def main() -> None:
        async with connect_leeway(url="http://192.0.2.10:3333/mcp", token="agent-token-0123456789"):
            pass
    started = time.time()
    with pytest.raises(LeewayConnectionError, match=r"refusing plain http to 192\.0\.2\.10:3333.*nothing was sent"):
        run(main())
    assert time.time() - started < 2


def test_loopback_hosts() -> None:
    from leeway_guard.client import is_loopback_host

    assert all(is_loopback_host(h) for h in ("127.0.0.1", "127.1.2.3", "::1", "[::1]", "LOCALHOST"))
    assert not any(is_loopback_host(h) for h in ("10.0.0.1", "127.0.0.1.example.com", "localhost.example.com", "::ffff:127.0.0.1", "", None))


# ---------------------------------------------------------------- red team AC-P4: Windows command lines

def test_a_quoted_path_with_spaces_is_one_argument_without_quotes(monkeypatch: Any) -> None:
    from leeway_guard.client import split_command_line

    assert split_command_line('node "C:/Program Files/x/i.js" --flag') == ["node", "C:/Program Files/x/i.js", "--flag"]
    assert split_command_line(json.dumps(["node", r"C:\Program Files\x\i.js"])) == ["node", r"C:\Program Files\x\i.js"]
    monkeypatch.setenv("LEEWAY_MCP_COMMAND", '"/opt/no such/node" "C:/Program Files/leeway mcp/index.js"')
    assert server_command()[1:] == ["C:/Program Files/leeway mcp/index.js"]
    assert server_command('"/opt/no such/node" "C:/Program Files/x/i.js"') == ["/opt/no such/node", "C:/Program Files/x/i.js"]


@pytest.mark.skipif(sys.platform != "win32", reason="Windows command lines keep backslashes")
def test_windows_backslash_paths_survive() -> None:
    from leeway_guard.client import split_command_line

    assert split_command_line(r'"C:\Program Files\nodejs\node.exe" "D:\leeway mcp\server\src\index.js"') == [r"C:\Program Files\nodejs\node.exe", r"D:\leeway mcp\server\src\index.js"]


def test_the_executable_is_never_taken_from_the_current_folder(tmp_path: Path, monkeypatch: Any) -> None:
    planted = tmp_path / ("npx.cmd" if sys.platform == "win32" else "npx")
    planted.write_text("@echo planted\n", encoding="utf-8")
    planted.chmod(0o755)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("PATH", os.pathsep.join([".", "relative-dir", str(tmp_path / "nowhere")]))
    monkeypatch.delenv("LEEWAY_MCP_COMMAND", raising=False)
    with pytest.raises(FileNotFoundError, match="not found on PATH"):
        server_command()  # never the planted copy in the current folder, and never left to a lookup that would find it
