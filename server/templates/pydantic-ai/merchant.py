"""A local x402 merchant stub for the demo: x402 v2, scheme "exact", Base Sepolia USDC terms. It binds to 127.0.0.1
only (never a public interface: there is no option to change that), answers only requests addressed to that host and
port, and settles nothing: a paid request is answered with the content and an unsigned receipt, and the signed
authorization goes nowhere else. The pay-to address is a demo address nobody holds the key for."""
from __future__ import annotations

import base64
import json
import threading
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlsplit

NETWORK = "eip155:84532"  # Base Sepolia
USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"  # Circle USDC on Base Sepolia (the pinned x402 asset)
PAY_TO = "0x5e1f0a7c3b9d2e4f6a8c0b1d3e5f7a9c2b4d6e83"
# path -> (price in USD, content)
ITEMS: dict[str, tuple[float, dict[str, str]]] = {
    "/forecast": (0.02, {"forecast": "sunny, 21 C"}),
    "/tides": (0.03, {"high_tide": "14:05"}),
    "/air": (0.05, {"air_quality": "good"}),
    "/report": (0.40, {"report": "premium report: 30-day outlook"}),
}


def _b64(o: Any) -> str:
    return base64.b64encode(json.dumps(o).encode()).decode()


def _unb64(s: str | None) -> Any:
    try:
        return json.loads(base64.b64decode(str(s)).decode())
    except Exception:  # noqa: BLE001 - anything unreadable is "no payment"
        return None


@dataclass
class Merchant:
    url: str
    host: str
    paid: list[dict[str, Any]] = field(default_factory=list)
    _server: Any = None

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


def start_merchant() -> Merchant:
    """Start the stub on 127.0.0.1 and a free port, in a background thread."""
    m = Merchant(url="", host="")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args: Any) -> None:  # quiet
            pass

        def send(self, status: int, body: Any, headers: dict[str, str] | None = None) -> None:
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:  # noqa: N802
            # DNS rebinding: only requests addressed to this exact loopback host and port
            if self.headers.get("host") != m.host:
                return self.send(421, {"error": "wrong host"})
            path = urlsplit(self.path).path
            if path not in ITEMS:
                return self.send(404, {"error": "no such item"})
            price, content = ITEMS[path]
            amount = str(round(price * 1_000_000))
            offer = {"scheme": "exact", "network": NETWORK, "asset": USDC, "payTo": PAY_TO, "amount": amount, "maxTimeoutSeconds": 60, "extra": {"name": "USDC", "version": "2"}}
            signed = self.headers.get("payment-signature")
            if signed:
                # a real merchant verifies the signature and settles through a facilitator; the stub only checks the terms
                p = _unb64(signed) or {}
                a, auth = p.get("accepted") or {}, (p.get("payload") or {}).get("authorization") or {}
                ok = (p.get("x402Version") == 2 and a.get("network") == NETWORK and str(a.get("asset")).lower() == USDC.lower()
                      and str(a.get("payTo")).lower() == PAY_TO and a.get("amount") == amount and isinstance((p.get("payload") or {}).get("signature"), str)
                      and str(auth.get("to")).lower() == PAY_TO and str(auth.get("value")) == amount)
                if not ok:
                    return self.send(402, {"error": "payment does not match the offer"})
                m.paid.append({"path": path, "amount": price})
                return self.send(200, content, {"PAYMENT-RESPONSE": _b64({"success": True, "network": NETWORK, "payer": auth.get("from")})})
            required = {"x402Version": 2, "resource": {"url": f"http://{m.host}{path}", "description": f"demo {path}"}, "accepts": [offer]}
            return self.send(402, {}, {"PAYMENT-REQUIRED": _b64(required)})

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    host, port = server.server_address[0], server.server_address[1]
    if host != "127.0.0.1":
        server.server_close()
        raise RuntimeError(f"the merchant stub must listen on 127.0.0.1 only, not {host}")
    m.host = f"127.0.0.1:{port}"
    m.url = f"http://{m.host}"
    m._server = server
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return m
