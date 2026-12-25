"""The four outcomes of a call routed through Leeway, read from an MCP tool result (same rules as the JS adapters).

    done     Leeway ran it (a read, or a spend the policy allowed): `data` is Leeway's answer, `tx_hash` when it sent one
    parked   Leeway parked it for the owner's approval (`approval_id`). Nothing was signed
    refused  Leeway refused it, or could not be reached, or gave an answer the guard cannot read (fail closed)
    failed   let through, then failed (the node refused it, a payment failed), or sent and then no answer:
             `unknown=True` ("outcome unknown": Leeway may have run it; the guard asks again under the same key);
             `partial=True`: a sequential batch whose earlier steps were sent and a later one refused (`sent_hashes`)

`replayed=True` on any of them: the guard answered from its own record of an identical earlier call under the same key
(same tool, arguments and call key) and sent nothing new to Leeway. The model sees `"replayed": true` and a note.
"""
from __future__ import annotations

import json
import re
from dataclasses import asdict, dataclass, field, replace
from typing import Any, Literal, Mapping

__all__ = [
    "Outcome", "OutcomeStatus", "ApprovalStatus", "classify_tool_result", "refused", "unknown_idempotency", "unknown_bridge",
    "outcome_for_model", "approval_prompt", "SIGNING_TOOLS", "UNKNOWN_STATES", "REPLAY_NOTE",
]

OutcomeStatus = Literal["done", "parked", "refused", "failed"]
#: The owner's decision as Leeway's `approval_status` reports it; `unknown` (unreadable) is never an approval.
ApprovalStatus = Literal["pending", "approved", "denied", "expired", "used", "unknown"]

# x402_mcp_pay (paid MCP tools preview, server LEEWAY_PAID_MCP=preview) signs an x402 payment: same as x402_pay here
#: Leeway MCP tools that sign or move value. Their "parked" outcome maps to the framework's approval flow.
SIGNING_TOOLS: tuple[str, ...] = ("send_transaction", "execute_swap", "x402_pay", "revoke_allowance", "revoke_onchain_permission", "x402_mcp_pay", "x402_authorize")
#: Idempotency states under which the first call may have run: never read as "nothing was sent".
UNKNOWN_STATES = frozenset({"in_flight", "unknown", "conflict", "store_unreadable", "store_full", "commit_failed"})
_UNKNOWN_ERROR = re.compile(r"recorded outcome, replayed|idempotency store|could not be recorded|outcome unknown")
_ERROR_PREFIX = re.compile(r"^Error:\s*")
_APPROVAL_ID = re.compile(r"^[0-9A-Fa-f]{16}$|^[0-9A-Fa-f]{6}$")
#: What the model is told about an outcome the guard answered from its record (`replayed=True`).
REPLAY_NOTE = (
    "Answered from the guard's record of an identical earlier call (same tool, arguments and call key): nothing new was "
    "sent to Leeway. If you meant a second, separate action, it was not made."
)
_STILL_PENDING = re.compile(r"\bapproval ([0-9A-Fa-f]{6}|[0-9A-Fa-f]{16}) (is pending|does not have its quorum)")


@dataclass(frozen=True)
class Outcome:
    """One call's outcome. `to_model()` is the short JSON the model sees."""

    status: OutcomeStatus
    tool: str
    data: Any = None
    reason: str | None = None
    approval_id: str | None = None
    reasons: tuple[str, ...] = ()
    expires_at: str | None = None
    still_pending: bool = False
    unknown: bool = False
    unreachable: bool = False
    idempotency: str | None = None
    store_write_failed: bool = False  # the guard's store could not be written for this call (the outcome is real)
    partial: bool = False  # failed after earlier steps of a sequential batch were sent (Leeway's status "partial")
    replayed: bool = False  # answered from the guard's record of an identical earlier call: nothing new was sent
    extra: dict[str, Any] = field(default_factory=dict)

    @property
    def done(self) -> bool:
        return self.status == "done"

    @property
    def parked(self) -> bool:
        return self.status == "parked"

    @property
    def refused(self) -> bool:
        return self.status == "refused"

    @property
    def failed(self) -> bool:
        return self.status == "failed"

    @property
    def sent_hashes(self) -> tuple[str, ...]:
        """The hashes of the steps Leeway sent before a later step was refused (a partial batch), in order."""
        d = self.data if isinstance(self.data, Mapping) else {}
        steps = d.get("steps") if isinstance(d.get("steps"), list) else []
        out = []
        for st in steps:
            if isinstance(st, Mapping):
                h = st.get("hash") or st.get("user_op_hash")
                if isinstance(h, str):
                    out.append(h)
        return tuple(out)

    @property
    def tx_hash(self) -> str | None:
        """The transaction hash Leeway reported (a send, a swap, a replayed record), if any."""
        d = self.data if isinstance(self.data, Mapping) else {}
        for k in ("tx_hash", "hash", "transaction_hash"):
            if isinstance(d.get(k), str):
                return d[k]
        receipt = d.get("receipt")
        if isinstance(receipt, Mapping) and isinstance(receipt.get("transaction"), str):
            return receipt["transaction"]
        return None

    def to_model(self) -> str:
        return outcome_for_model(self)

    def to_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["reasons"] = list(self.reasons)
        return d

    @classmethod
    def from_dict(cls, d: Mapping[str, Any]) -> "Outcome":
        known = {f for f in cls.__dataclass_fields__}  # noqa: C416
        kw = {k: v for k, v in d.items() if k in known}
        kw["reasons"] = tuple(kw.get("reasons") or ())
        kw["extra"] = dict(kw.get("extra") or {})
        return cls(**kw)

    def but(self, **changes: Any) -> "Outcome":
        return replace(self, **changes)


def _cut(s: Any, n: int = 500) -> str:
    t = "" if s is None else str(s)
    return t[:n] + "…" if len(t) > n else t


def _get(obj: Any, *names: str, default: Any = None) -> Any:
    """An attribute (MCP SDK model, either naming generation) or a mapping key."""
    for n in names:
        if isinstance(obj, Mapping):
            if n in obj:
                return obj[n]
        elif hasattr(obj, n):
            return getattr(obj, n)
    return default


def _text_of(content: list[Any]) -> str:
    parts = []
    for c in content:
        if _get(c, "type") == "text":
            t = _get(c, "text")
            if isinstance(t, str):
                parts.append(t)
    return "\n".join(parts)


def refused(tool: str, reason: str, data: Any = None, **kw: Any) -> Outcome:
    return Outcome(status="refused", tool=tool, reason=str(reason), data=data, **kw)


def unknown_idempotency(tool: str, reason: str, data: Any = None) -> Outcome:
    """An idempotency refusal as the guard reports it: failed, outcome unknown, check first."""
    idem = data.get("idempotency") if isinstance(data, Mapping) else None
    state = (idem.get("state") if isinstance(idem, Mapping) else None) or "unknown"
    what = {
        "conflict": "Leeway holds another record under this call's idempotency key",
        "store_unreadable": "Leeway cannot read the record of this call's idempotency key",
        "store_full": "Leeway's idempotency store refused this call",
        "commit_failed": "Leeway ran this call but could not record its outcome under the idempotency key",
    }.get(state, "the first call under this idempotency key is still running or stopped between sending and recording")
    return Outcome(
        status="failed", tool=tool, unknown=True, idempotency=state, data=data,
        reason=f"outcome unknown: {what} ({_cut(reason, 300)}). Leeway may have run it; check spending_report / list_approvals / the explorer before retrying with a new tool call",
    )


def unknown_bridge(tool: str, seconds: float, *, signing: bool, keyed: bool) -> Outcome:
    """A framework thread stopped waiting for the guard after the guard had started the call (it may be with Leeway)."""
    if not signing:
        return refused(tool, f"Leeway's answer did not come within {seconds:g} s (a read: nothing was spent)", unreachable=True)
    again = (
        "The call carries an idempotency key: the guard finishes it and records Leeway's answer, and the same tool call asked "
        "again in this run gets that outcome, never a second spend. "
        if keyed else ""
    )
    return Outcome(
        status="failed", tool=tool, unknown=True,
        reason=f"outcome unknown: the guard did not answer within {seconds:g} s and the call may have reached Leeway. {again}"
               "Check spending_report / list_approvals / the explorer before making a new call",
    )


def classify_tool_result(tool: str, result: Any, *, signing: bool | None = None) -> Outcome:
    """Turn a Leeway MCP tool result (an SDK `CallToolResult` or its JSON dict) into an outcome.

    Anything the guard cannot read is `refused` for a signing tool: it never reports a spend it cannot see as done.
    """
    if signing is None:
        signing = tool in SIGNING_TOOLS
    content = _get(result, "content")
    if result is None or not isinstance(content, list):
        return refused(tool, "Leeway gave no readable answer: nothing was assumed to have run")
    text = _text_of(content)
    is_error = bool(_get(result, "is_error", "isError", default=False))
    bare = _ERROR_PREFIX.sub("", text)
    if is_error and _UNKNOWN_ERROR.search(text):
        # a replayed recorded executor error, or the idempotency store: the first attempt may have sent before it threw
        return Outcome(
            status="failed", tool=tool, unknown=True, idempotency="replayed", data={"idempotency": {"state": "replayed"}},
            reason=f"outcome unknown: {_cut(bare, 400)}. Leeway may have run it; check spending_report / list_approvals / the explorer before retrying with a new tool call",
        )
    if is_error:
        return refused(tool, _cut(bare) or "Leeway answered with an error")
    try:
        data = json.loads(text)
    except ValueError:
        if signing:
            return refused(tool, f"Leeway answered in a form the adapter cannot read: {_cut(text, 200)}")
        return Outcome(status="done", tool=tool, data=text)
    if isinstance(data, dict):
        st = data.get("status")
        if data.get("commit_failed") is True and st in ("pending_approval", "blocked", "failed", "payment_failed"):
            idem = dict(data.get("idempotency") or {})
            idem["state"] = "commit_failed"
            return unknown_idempotency(tool, str(data.get("reason", st)), {**data, "idempotency": idem})
        if st == "pending_approval" and _APPROVAL_ID.match(str(data.get("approval_id") or "")):
            reasons = tuple(str(r) for r in (data.get("reasons") or []))
            return Outcome(
                status="parked", tool=tool, approval_id=str(data["approval_id"]).upper(), reason="; ".join(reasons) or "needs owner approval",
                reasons=reasons, expires_at=data.get("expires_at"), data=data, extra={"next": data.get("next")},
            )
        if st == "pending_approval":
            return refused(tool, "Leeway parked the call but returned no usable approval id", data)
        if st == "blocked":
            reason = str(data.get("reason", "blocked by Leeway"))
            policy_reasons = [str(r) for r in ((data.get("policy") or {}).get("reasons") or [])]
            if policy_reasons and policy_reasons[0] not in str(data.get("reason", "")):
                reason += ": " + "; ".join(policy_reasons)
            idem_state = data.get("idempotency")
            if isinstance(idem_state, Mapping) and idem_state.get("state") in UNKNOWN_STATES:
                return unknown_idempotency(tool, reason, data)
            m = _STILL_PENDING.search(reason)
            if m:
                return Outcome(status="parked", tool=tool, approval_id=m.group(1).upper(), reason="the owner has not approved yet", still_pending=True, data=data)
            return refused(tool, reason, data)
        if st in ("failed", "payment_failed"):
            return Outcome(status="failed", tool=tool, reason=str(data.get("reason", data.get("error", st))), data=data)
        # a sequential batch with earlier steps on chain and a later one refused (same as the JS adapters): failed, with
        # what was sent; never done, and never "nothing was sent"
        if st == "partial":
            what = data.get("note") or data.get("reason") or "an earlier step was sent, a later one was refused"
            return Outcome(status="failed", tool=tool, partial=True, reason=f"partial: {_cut(what, 600)}", data=data)
    return Outcome(status="done", tool=tool, data=data)


def outcome_for_model(o: Outcome) -> str:
    """What the model sees: short JSON that says what happened and what may happen next."""
    if o.replayed:
        text = outcome_for_model(o.but(replayed=False))
        try:
            d = json.loads(text)
        except ValueError:
            d = None
        if not isinstance(d, dict):
            d = {"answer": d if d is not None else text}
        return json.dumps({**d, "replayed": True, "replay_note": REPLAY_NOTE}, ensure_ascii=False, default=str)
    if o.status == "done":
        return o.data if isinstance(o.data, str) else json.dumps(o.data, ensure_ascii=False)
    if o.status == "parked":
        d: dict[str, Any] = {"status": "pending_owner_approval", "tool": o.tool, "approval_id": o.approval_id, "reason": o.reason}
        if o.expires_at:
            d["expires_at"] = o.expires_at
        if o.still_pending:
            d["owner_decision"] = "the owner has not approved yet"
        d["note"] = (
            ("Still waiting for the wallet owner. " if o.still_pending else "Leeway parked this action for the wallet owner. ")
            + "Nothing was signed or sent. Only the owner can approve it "
            "(Telegram, a decision link, or the Leeway CLI); you cannot. Do not retry it with other parameters to get around the limit."
        )
        return json.dumps(d, ensure_ascii=False)
    if o.status == "refused":
        return json.dumps({
            "status": "refused_by_leeway", "tool": o.tool, "reason": o.reason,
            "note": "Leeway refused this action. Nothing was signed or sent. Do not retry it with other parameters to get around the policy.",
        }, ensure_ascii=False)
    d = {"status": "failed", "tool": o.tool, "reason": o.reason}
    if o.data is not None:
        d["details"] = o.data
    return json.dumps(d, ensure_ascii=False, default=str)


def approval_prompt(o: Outcome | None) -> str:
    """One line for a human: what the approver should know about a parked call."""
    if o is None or o.status != "parked":
        return ""
    return (
        f"Leeway parked {o.tool} for the owner's approval (approval {o.approval_id}): {o.reason}. The owner approves in Leeway "
        f"(Telegram, decision link or `npx leeway-mcp approve {o.approval_id}`). Approving here does not approve the spend: "
        "it lets the agent retry once the owner has approved."
    )
