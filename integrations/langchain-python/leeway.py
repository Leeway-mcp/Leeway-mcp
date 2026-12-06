"""Shared helpers: Leeway MCP tools as LangChain tools via langchain.mcp (langchain[mcp])."""
import json
import os
import warnings

from langchain_core._api import LangChainBetaWarning

warnings.filterwarnings("ignore", category=LangChainBetaWarning)  # langchain.mcp is marked beta
from langchain.mcp import MCPAdapter  # noqa: E402

LEEWAY_PACKAGE = "leeway-mcp@latest"

# Tools that can sign or move funds: only handed to the agent when LEEWAY_EXECUTION=on.
# Even then the server simulates, checks policy and parks the action for the owner's approval.
SIGNING_TOOLS = {"send_transaction", "execute_swap", "x402_pay", "revoke_allowance"}


def execution_on() -> bool:
    return os.environ.get("LEEWAY_EXECUTION", "off").lower() in ("on", "true", "1", "yes")


def leeway_env() -> dict[str, str]:
    """Only LEEWAY_* settings (and the npm cache location) reach the server, never the LLM key."""
    env = {k: v for k, v in os.environ.items() if k.startswith("LEEWAY_") or k.lower() == "npm_config_cache"}
    env["LEEWAY_EXECUTION"] = "on" if execution_on() else "off"
    return env


def leeway_adapter() -> MCPAdapter:
    """stdio by default; Streamable HTTP when LEEWAY_MCP_URL is set (server: `npx leeway-mcp@latest http`)."""
    if os.environ.get("LEEWAY_MCP_URL"):
        server = {
            "transport": "http",
            "url": os.environ["LEEWAY_MCP_URL"],
            "headers": {"Authorization": f"Bearer {os.environ.get('LEEWAY_HTTP_TOKEN', '')}"},
        }
    else:
        server = {"command": "npx", "args": ["-y", LEEWAY_PACKAGE], "env": leeway_env()}
    return MCPAdapter({"mcpServers": {"leeway": server}})


def model_tools(tools):
    return [t for t in tools if execution_on() or t.name not in SIGNING_TOOLS]


GUARD_INSTRUCTIONS = """You act for a wallet owner through Leeway MCP. Rules:
1. Before any payment or transaction, call policy_check with the USD value and the merchant or recipient.
2. Before anything that involves a raw transaction or calldata, call simulate_tx and report its verdict.
3. Before paying any URL, call x402_quote; it never pays.
4. If a decision is "deny" or a verdict is DO_NOT_SIGN / WILL_REVERT / SIMULATION_UNAVAILABLE, stop and explain why.
5. If a decision is "needs_approval", say so: only the owner can approve, in Telegram or the Leeway CLI. You cannot approve, and must not ask the user to approve on your behalf in chat.
6. If a signing tool returns status "pending_approval" with an approval_id, stop and report the id. Retry with the same arguments plus approval_id only after approval_status says it was approved.
7. Never ask for, accept or print private keys or seed phrases."""


def parse_result(out):
    """Tool output (a string or content blocks) -> the JSON Leeway returned."""
    text = out
    if isinstance(out, list):
        text = next((b.get("text") for b in out if isinstance(b, dict) and b.get("type") == "text"), None)
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return text if text is not None else out
