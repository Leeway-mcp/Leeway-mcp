"""Shared helpers: Leeway MCP as an OpenAI Agents SDK (Python) MCP server."""
import json
import os

from agents.mcp import MCPServerStdio, MCPServerStreamableHttp, create_static_tool_filter

LEEWAY_PACKAGE = "leeway-mcp@latest"

# Tools that can sign or move funds: only exposed to the agent when LEEWAY_EXECUTION=on.
# Even then the server simulates, checks policy and parks the action for the owner's approval.
SIGNING_TOOLS = ["send_transaction", "execute_swap", "x402_pay", "revoke_allowance"]


def execution_on() -> bool:
    return os.environ.get("LEEWAY_EXECUTION", "off").lower() in ("on", "true", "1", "yes")


def leeway_env() -> dict[str, str]:
    """Only LEEWAY_* settings (and the npm cache location) reach the server, never the LLM key."""
    env = {k: v for k, v in os.environ.items() if k.startswith("LEEWAY_") or k.lower() == "npm_config_cache"}
    # the MCP stdio client adds a safe default set (PATH, HOME / USERPROFILE, ...) on top
    env["LEEWAY_EXECUTION"] = "on" if execution_on() else "off"
    return env


def leeway_server():
    """stdio by default; Streamable HTTP when LEEWAY_MCP_URL is set (server: `npx leeway-mcp@latest http`)."""
    tool_filter = None if execution_on() else create_static_tool_filter(blocked_tool_names=SIGNING_TOOLS)
    if os.environ.get("LEEWAY_MCP_URL"):
        return MCPServerStreamableHttp(
            name="leeway",
            params={
                "url": os.environ["LEEWAY_MCP_URL"],
                "headers": {"Authorization": f"Bearer {os.environ.get('LEEWAY_HTTP_TOKEN', '')}"},
            },
            tool_filter=tool_filter,
            cache_tools_list=True,
            client_session_timeout_seconds=60,
        )
    return MCPServerStdio(
        name="leeway",
        params={"command": "npx", "args": ["-y", LEEWAY_PACKAGE], "env": leeway_env()},
        tool_filter=tool_filter,
        cache_tools_list=True,
        client_session_timeout_seconds=60,  # the first npx run downloads the package
    )


GUARD_INSTRUCTIONS = """You act for a wallet owner through Leeway MCP. Rules:
1. Before any payment or transaction, call policy_check with the USD value and the merchant or recipient.
2. Before anything that involves a raw transaction or calldata, call simulate_tx and report its verdict.
3. Before paying any URL, call x402_quote; it never pays.
4. If a decision is "deny" or a verdict is DO_NOT_SIGN / WILL_REVERT / SIMULATION_UNAVAILABLE, stop and explain why.
5. If a decision is "needs_approval", say so: only the owner can approve, in Telegram or the Leeway CLI. You cannot approve, and must not ask the user to approve on your behalf in chat.
6. If a signing tool returns status "pending_approval" with an approval_id, stop and report the id. Retry with the same arguments plus approval_id only after approval_status says it was approved.
7. Never ask for, accept or print private keys or seed phrases."""


def parse_result(result):
    """MCP CallToolResult -> the JSON Leeway put in its text content."""
    for c in getattr(result, "content", []) or []:
        if getattr(c, "type", None) == "text":
            try:
                return json.loads(c.text)
            except ValueError:
                return c.text
    return result
