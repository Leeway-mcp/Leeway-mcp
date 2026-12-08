"""leeway-guard: Leeway's framework guard for Python agents, over MCP.

    from leeway_guard import LeewayGuard, FileStore

    async with LeewayGuard.connect(store=FileStore("leeway-guard.json")) as guard:
        o = await guard.run("x402_pay", {"url": "https://..."}, key=tool_call_id)
        o.status          # "done" | "parked" | "refused" | "failed"
        o.approval_id     # when parked: only the owner approves it, in Leeway
        o.tx_hash         # when Leeway sent a transaction
        o.unknown         # "outcome unknown": the same tool call asked again is answered from Leeway's record

Integrations (optional extras): `leeway_guard.openai_agents` (`pip install leeway-guard[openai-agents]`),
`leeway_guard.langchain` (`[langchain]`), `leeway_guard.pydantic_ai` (`[pydantic-ai]`) and `leeway_guard.crewai`
(`[crewai]`).
"""
from __future__ import annotations

from .client import (
    DEFAULT_COMMAND,
    LEEWAY_MCP_VERSION,
    LeewayClient,
    LeewayConnectionError,
    McpLeewayClient,
    connect_leeway,
)
from .guard import OLD_SERVER_WARNING, UNKNOWN_PREFIX, LeewayGuard
from .keys import canonical_json, idempotency_key_for, model_args, model_schema
from .outcomes import (
    SIGNING_TOOLS,
    ApprovalStatus,
    Outcome,
    OutcomeStatus,
    approval_prompt,
    classify_tool_result,
    outcome_for_model,
)
from .store import FileStore, MemoryStore

__version__ = "0.2.0"

__all__ = [
    "__version__", "LeewayGuard", "Outcome", "OutcomeStatus", "ApprovalStatus", "FileStore", "MemoryStore",
    "LeewayClient", "McpLeewayClient", "LeewayConnectionError", "connect_leeway", "LEEWAY_MCP_VERSION", "DEFAULT_COMMAND",
    "SIGNING_TOOLS", "UNKNOWN_PREFIX", "OLD_SERVER_WARNING", "canonical_json", "idempotency_key_for", "model_args",
    "model_schema", "classify_tool_result", "outcome_for_model", "approval_prompt",
]
