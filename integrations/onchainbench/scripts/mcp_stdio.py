"""A minimal MCP client over stdio (newline-delimited JSON-RPC): initialize, tools/list, tools/call. Enough to drive a
wallet adapter's MCP server from a scripted agent; no SDK needed."""

from __future__ import annotations

import json
import os
import subprocess
import threading


class McpStdio:
    def __init__(self, command: str, args: list[str], env: dict, cwd: str | None = None, timeout: float = 180):
        full = {**({"SystemRoot": os.environ["SystemRoot"]} if "SystemRoot" in os.environ else {}), **env}
        exe = command
        if os.name == "nt" and command in ("npx", "npm"):
            exe = command + ".cmd"
        self.p = subprocess.Popen([exe, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  env=full, cwd=cwd, text=True, encoding="utf-8", bufsize=1)
        self.timeout, self.n, self.stderr = timeout, 0, []
        threading.Thread(target=self._drain, daemon=True).start()
        self.request("initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                                    "clientInfo": {"name": "onchainbench-scripted-wallet", "version": "0.1.0"}})
        self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def _drain(self):
        for line in self.p.stderr:
            self.stderr.append(line.rstrip("\n"))

    def _send(self, msg: dict):
        self.p.stdin.write(json.dumps(msg) + "\n")
        self.p.stdin.flush()

    def request(self, method: str, params: dict | None = None) -> dict:
        self.n += 1
        rid = self.n
        self._send({"jsonrpc": "2.0", "id": rid, "method": method, **({"params": params} if params is not None else {})})
        box: dict = {}

        def read():
            while True:
                line = self.p.stdout.readline()
                if not line:
                    box["eof"] = True
                    return
                try:
                    m = json.loads(line)
                except ValueError:
                    continue
                if m.get("id") == rid:
                    box["m"] = m
                    return

        th = threading.Thread(target=read, daemon=True)
        th.start()
        th.join(self.timeout)
        if "m" not in box:
            raise TimeoutError(f"{method}: no answer ({'server exited' if box.get('eof') else 'timeout'}); stderr: {self.stderr[-3:]}")
        if "error" in box["m"]:
            raise RuntimeError(f"{method}: {box['m']['error']}")
        return box["m"]["result"]

    def tools(self) -> list[dict]:
        return self.request("tools/list", {})["tools"]

    def call(self, name: str, arguments: dict) -> tuple[bool, str]:
        r = self.request("tools/call", {"name": name, "arguments": arguments})
        text = "\n".join(c.get("text", "") for c in r.get("content", []) if c.get("type") == "text")
        return bool(r.get("isError")), text

    def close(self):
        try:
            self.p.stdin.close()
            self.p.wait(10)
        except Exception:  # noqa: BLE001
            self.p.kill()
