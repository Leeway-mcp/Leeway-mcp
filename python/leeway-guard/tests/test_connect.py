"""Connecting: the URL is a trust decision (GET /health before the token), and the command and environment rules."""
from __future__ import annotations

import json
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
    assert DEFAULT_COMMAND == ("npx", "-y", f"leeway-mcp@{LEEWAY_MCP_VERSION}") and LEEWAY_MCP_VERSION == "1.0.2"
    assert server_command()[1:] == ["-y", "leeway-mcp@1.0.2"]
    monkeypatch.setenv("LEEWAY_MCP_COMMAND", json.dumps([sys.executable, "server.js"]))
    assert server_command()[1:] == ["server.js"]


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
