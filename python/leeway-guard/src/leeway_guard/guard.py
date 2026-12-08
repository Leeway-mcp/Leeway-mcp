"""The guard: routes an agent framework's tool calls to Leeway and keeps track of parked calls.

The Python counterpart of `createLeewayGuard` in `leeway-mcp/adapters` (JS), over MCP. It only routes: every policy
decision, simulation, approval and ledger entry stays in Leeway. A framework's "approve" never approves a spend: it
lets the guard look again, and the guard sends the SAME call with the approval id only when Leeway's `approval_status`
(read-only) says the OWNER approved it.

Every signing call carries Leeway's idempotency key, derived from the tool, its canonical arguments and the framework's
tool call id exactly like the JS adapters (`idempotency_key_for`). Leeway (1.0.1+) records the outcome under it, so the
same tool call asked again (after a timeout, or from a restarted process) gets the recorded outcome (the transaction
hash, the failure, or the parked call with the same approval id) and never a second spend.
"""
from __future__ import annotations

import asyncio
import logging
import re
import time
from contextvars import ContextVar
from collections.abc import MutableMapping
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator, Mapping, Sequence

from .client import DEFAULT_CALL_TIMEOUT, LeewayClient, connect_leeway
from .keys import canonical_json, idempotency_key_for, model_args
from .outcomes import SIGNING_TOOLS, ApprovalStatus, Outcome, _cut, classify_tool_result, refused

__all__ = ["LeewayGuard", "ToolSpec", "UNKNOWN_PREFIX", "OLD_SERVER_WARNING"]

log = logging.getLogger("leeway_guard")

DEFAULT_SIGNING_TIMEOUT = 300.0
#: How long an "outcome unknown" signing call answers for identical new calls instead of running again (seconds).
UNKNOWN_COOLDOWN = 600.0
#: Store keys of "outcome unknown" records (a framework tool call id never contains a newline).
UNKNOWN_PREFIX = "unknown\n"
OLD_SERVER_WARNING = "this Leeway server is older than 1.0.1; idempotency keys are ignored"
#: the store writes that failed during the current call (set per call; the outcome is flagged store_write_failed)
_WRITE_FAILED: ContextVar[list[str] | None] = ContextVar("leeway_guard_store_write_failed", default=None)
REUSED_CALL_ID = "tool call id reused with other arguments; nothing was sent. Make a new tool call (a new tool call id) for this action"
_UNREACHABLE = re.compile(r"not connected|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|Connection refused", re.I)

ToolSpec = dict
"""A tool as the guard offers it: `{"name", "description", "inputSchema", "signing", "annotations"}`."""


def _now() -> float:
    return time.time()


def _unreachable_error(e: BaseException) -> bool:
    """An error raised before the request could leave: nothing was sent."""
    if isinstance(e, ConnectionRefusedError):
        return True
    try:
        import anyio

        if isinstance(e, anyio.ClosedResourceError):  # writing to a closed session: the request never left
            return True
    except ImportError:  # pragma: no cover
        pass
    return bool(_UNREACHABLE.search(str(e)))


class LeewayGuard:
    """Routes tool calls to Leeway; see the module docstring.

    Args:
        client: a Leeway connection (`connect_leeway()`, or anything with `call_tool` / `list_tools`).
        store: where parked calls and the "outcome unknown" memory are kept, by key (default: a dict;
            `FileStore(path)` keeps them across a restart).
        wait_for_owner: on resume, how long to wait for the owner's decision before reporting "still parked" (seconds).
        poll_interval: how often to ask Leeway while waiting (seconds).
        include / exclude: only these tools / never these tools.
        idempotency: send Leeway's idempotency key with signing calls (default True).
        signing_tools: the tools whose "parked" maps to the framework's approval flow (default `SIGNING_TOOLS`).
    """

    def __init__(
        self,
        client: LeewayClient,
        *,
        store: MutableMapping[str, Any] | None = None,
        wait_for_owner: float = 0.0,
        poll_interval: float = 2.0,
        record_ttl: float = 6 * 3600.0,
        call_timeout: float = DEFAULT_CALL_TIMEOUT,
        signing_timeout: float = DEFAULT_SIGNING_TIMEOUT,
        unknown_cooldown: float = UNKNOWN_COOLDOWN,
        include: Sequence[str] | None = None,
        exclude: Sequence[str] = (),
        idempotency: bool = True,
        signing_tools: Sequence[str] = SIGNING_TOOLS,
    ):
        if client is None:
            raise ValueError("LeewayGuard needs a Leeway client (connect_leeway)")
        self.client = client
        self.store: MutableMapping[str, Any] = store if store is not None else {}
        self.wait_for_owner = wait_for_owner
        self.poll_interval = poll_interval
        self.record_ttl = record_ttl
        self.call_timeout = call_timeout
        self.signing_timeout = signing_timeout
        self.unknown_cooldown = unknown_cooldown
        self.include = list(include) if include is not None else None
        self.exclude = list(exclude)
        self.idempotency = idempotency
        self.signing_tools = tuple(signing_tools)
        self._listed: list[ToolSpec] | None = None
        self._keyed: set[str] | None = None  # tools whose schema takes idempotency_key (Leeway 1.0.1+)
        self._warned = False
        self._inflight: dict[str, asyncio.Future[Outcome]] = {}
        self._inflight_call: dict[str, asyncio.Future[Outcome]] = {}

    # ------------------------------------------------------------------ construction

    @classmethod
    @asynccontextmanager
    async def connect(cls, *, url: str | None = None, token: str | None = None, command: Sequence[str] | str | None = None,
                      env: Mapping[str, str | None] | None = None, cwd: str | None = None, errlog: Any = None,
                      **guard_options: Any) -> AsyncIterator["LeewayGuard"]:
        """`async with LeewayGuard.connect() as guard:` connects (`connect_leeway`) and closes on exit."""
        async with connect_leeway(url=url, token=token, command=command, env=env, cwd=cwd, errlog=errlog) as client:
            yield cls(client, **guard_options)

    # ------------------------------------------------------------------ tools

    def is_signing(self, name: str) -> bool:
        return name in self.signing_tools

    async def tools(self) -> list[ToolSpec]:
        """The tools the guard offers (the server's tools, filtered), each with `signing`."""
        if self._listed is None:
            server = await self.client.list_tools()
            self._keyed = {t["name"] for t in server if "idempotency_key" in ((t.get("inputSchema") or {}).get("properties") or {})}
            listed = [{
                "name": t["name"], "description": t.get("description") or t["name"],
                "inputSchema": t.get("inputSchema") or {"type": "object", "properties": {}},
                "signing": self.is_signing(t["name"]), "annotations": t.get("annotations"),
            } for t in server]
            self._listed = [t for t in listed if (self.include is None or t["name"] in self.include) and t["name"] not in self.exclude]
        return self._listed

    def idempotency_key(self, name: str, args: Any, key: str | None) -> str | None:
        """The idempotency key the guard sends for this tool call (None for a read or without a call id)."""
        if not (self.idempotency and key and self.is_signing(name)):
            return None
        return idempotency_key_for(name, canonical_json(model_args(args)), key)

    def _idem(self, name: str, canon: str, key: str | None) -> str | None:
        return idempotency_key_for(name, canon, key) if self.idempotency and key and self.is_signing(name) else None

    # ------------------------------------------------------------------ one call to Leeway (never raises)

    async def _invoke(self, name: str, args: dict[str, Any], *, approval_id: str | None = None, idempotency_key: str | None = None) -> Outcome:
        signing = self.is_signing(name)
        try:
            if signing and idempotency_key and self._keyed is None:
                await self.tools()
            sent = dict(args)
            if approval_id:
                sent["approval_id"] = approval_id
            if signing and idempotency_key:
                if self._keyed is not None and name in self._keyed:
                    sent["idempotency_key"] = idempotency_key
                elif not self._warned:
                    self._warned = True
                    log.warning("%s (the %s schema has no idempotency_key; upgrade with npx -y leeway-mcp@latest)", OLD_SERVER_WARNING, name)
            res = await self.client.call_tool(name, sent, timeout=self.signing_timeout if signing else self.call_timeout)
            return classify_tool_result(name, res, signing=signing)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # fail closed: an exception is never "done"
            msg = _cut(str(e) or type(e).__name__, 300)
            if not signing or _unreachable_error(e):
                return refused(name, f"Leeway could not be reached ({msg}): nothing was sent", unreachable=True)
            keyed = bool(idempotency_key and self._keyed is not None and name in self._keyed)
            return self._unknown_outcome(name, msg, keyed)

    @staticmethod
    def _unknown_outcome(name: str, msg: str, keyed: bool) -> Outcome:
        reason = (
            f"outcome unknown: {msg}. The call carried an idempotency key, so Leeway will not run it twice: the same tool call asked "
            "again gets Leeway's recorded outcome (the guard asks Leeway again under the same key). Check spending_report or the "
            "explorer for the result before making a new call"
            if keyed else
            f"outcome unknown: {msg}. Leeway may have run it; check spending_report / list_approvals / the explorer before retrying"
        )
        return Outcome(status="failed", tool=name, unknown=True, reason=reason)

    # ------------------------------------------------------------------ the owner's decision

    async def status(self, approval_id: str) -> ApprovalStatus:
        """The owner's decision, read from Leeway (`approval_status`, read-only); `unknown` is never an approval."""
        try:
            res = await self.client.call_tool("approval_status", {"approval_id": approval_id}, timeout=30.0)
            o = classify_tool_result("approval_status", res, signing=True)
        except asyncio.CancelledError:
            raise
        except Exception:
            return "unknown"
        if o.status != "done" or not isinstance(o.data, dict):
            return "unknown"
        if o.data.get("used"):
            return "used"
        st = o.data.get("status")
        return st if st in ("pending", "approved", "denied", "expired") else "unknown"  # type: ignore[return-value]

    async def wait_for_approval(self, approval_id: str, *, timeout: float | None = None) -> ApprovalStatus:
        """Wait until the owner decided (or `timeout` seconds passed, default `wait_for_owner`). Returns the last status."""
        end = _now() + max(0.0, self.wait_for_owner if timeout is None else timeout)
        st = await self.status(approval_id)
        while st in ("pending", "unknown") and _now() < end:
            await asyncio.sleep(min(self.poll_interval, max(0.001, end - _now())))
            st = await self.status(approval_id)
        return st

    # ------------------------------------------------------------------ memory

    def recall(self, key: str | None) -> dict[str, Any] | None:
        """The remembered call for a tool call id: `{name, args, outcome, parked_once, parked, idempotency_key}`, with
        `outcome` and `parked` as `Outcome` objects."""
        if not key:
            return None
        r = self.store.get(key)
        if not isinstance(r, dict):
            return None
        return {**r, "outcome": _o(r.get("outcome")), "parked": _o(r.get("parked"))}

    def parked_calls(self) -> list[dict[str, Any]]:
        """Calls Leeway parked that are still waiting, as `recall()` gives them, keyed by `call_id`."""
        out = []
        for k, r in list(self.store.items()):
            if k.startswith(UNKNOWN_PREFIX) or not isinstance(r, dict):
                continue
            o = _o(r.get("outcome"))
            if o is not None and o.status == "parked":
                out.append({**r, "call_id": k, "outcome": o, "parked": _o(r.get("parked"))})
        return out

    def _set(self, key: str, rec: dict[str, Any]) -> None:
        self._store_write(key, {k: (v.to_dict() if isinstance(v, Outcome) else v) for k, v in rec.items() if v is not None or k in ("parked",)})

    def _store_write(self, key: str, value: Any) -> None:
        """A store write never raises: it happens after Leeway answered, and an exception there would turn a call Leeway
        ran into a tool error the model retries under a new tool call id. A failure is logged and flags the outcome."""
        try:
            self.store[key] = value
        except Exception as e:  # noqa: BLE001
            self._store_failed("write", key, e)

    def _store_pop(self, key: str) -> None:
        try:
            self.store.pop(key, None)
        except Exception as e:  # noqa: BLE001
            self._store_failed("delete", key, e)

    @staticmethod
    def _store_failed(op: str, key: str, e: BaseException) -> None:
        log.error("leeway_guard: could not %s the guard's store for %r (%s); the outcome is returned flagged store_write_failed", op, key[:80], e)
        holder = _WRITE_FAILED.get()
        if holder is not None:
            holder.append(f"{op}: {e}")

    def _get_rec(self, key: str) -> dict[str, Any] | None:
        r = self.store.get(key)
        if not isinstance(r, dict):
            return None
        return {**r, "outcome": _o(r.get("outcome")), "parked": _o(r.get("parked"))}

    def _unknown_get(self, call_key: str) -> dict[str, Any] | None:
        u = self._get_rec(UNKNOWN_PREFIX + call_key)
        if u and _now() - float(u.get("at", 0)) < self.unknown_cooldown:
            return u
        if u:
            self._store_pop(UNKNOWN_PREFIX + call_key)
        return None

    def _purge(self) -> None:
        now = _now()
        for k, r in list(self.store.items()):
            if not isinstance(r, dict):
                continue
            ttl = self.unknown_cooldown if r.get("unknown") else self.record_ttl
            if now - float(r.get("at", 0)) > ttl:
                self._store_pop(k)

    # ------------------------------------------------------------------ asking again under the same key

    async def _reask(self, r: dict[str, Any]) -> Outcome | None:
        """Ask Leeway again about a remembered "outcome unknown" whose call carried an idempotency key: the same tool,
        arguments and key (and the approval id when it was the approved retry that went unanswered). Leeway answers from
        its record; a call that never reached Leeway runs then, once. None when the unknown has to stand: an unkeyed call,
        a server that keeps no keys (before 1.0.1), or a Leeway that cannot be reached."""
        if not self.idempotency or not r.get("idempotency_key") or not r.get("name") or not self.is_signing(r["name"]):
            return None
        if self._keyed is None:
            try:
                await self.tools()
            except Exception:
                return None
        if r["name"] not in (self._keyed or set()):
            return None
        o = await self._invoke(r["name"], r.get("args") or {}, approval_id=r.get("approval_id"), idempotency_key=r["idempotency_key"])
        return None if o.unreachable else o

    @staticmethod
    def _settled(r: dict[str, Any], o: Outcome) -> dict[str, Any]:
        out = {**r, "outcome": o, "at": _now()}
        if o.status == "parked" and not o.still_pending:
            out["parked_once"] = True
            out["parked"] = r.get("parked") or o
        return out

    async def _resume(self, rec: dict[str, Any], *, wait: float | None, key: str | None = None) -> Outcome:
        p: Outcome = rec["outcome"]
        st = await self.wait_for_approval(p.approval_id or "", timeout=wait)
        idk = rec.get("idempotency_key") or self._idem(rec["name"], rec["canon"], key)
        if st == "approved":
            # the SAME call again, with the approval id and the key the first call carried: Leeway runs it once
            o = await self._invoke(rec["name"], rec["args"], approval_id=p.approval_id, idempotency_key=idk)
            if o.status == "parked" and o.still_pending:
                return p.but(still_pending=True)
            return o
        if st in ("pending", "unknown"):
            return p.but(still_pending=True)
        if st == "denied":
            return refused(rec["name"], f"the owner denied approval {p.approval_id}")
        if st == "expired":
            return refused(rec["name"], f"approval {p.approval_id} expired before it was used: the agent may ask again")
        if rec.get("idempotency_key"):
            # used, and this call carried a key: another process (or a lost answer) ran the approved retry. Leeway
            # replays the recorded outcome under the key (never a second run)
            o = await self._invoke(rec["name"], rec["args"], approval_id=p.approval_id, idempotency_key=rec["idempotency_key"])
            if not (o.status == "refused" and "already used" in (o.reason or "")):
                return o
        return refused(rec["name"], f"approval {p.approval_id} was already used")

    # ------------------------------------------------------------------ route one call

    async def run(self, name: str, args: Mapping[str, Any] | None = None, *, key: str | None = None, wait: float | None = None) -> Outcome:
        """Route one call. With a `key` (the framework's tool call id) the outcome is remembered: the same key and the same
        arguments return it again without a second call to Leeway, and a parked call is resumed (asked again, retried
        with its approval id only once the owner approved). Another tool or other arguments under a key the guard already
        holds are refused (nothing is sent; the first call's record stays as it was).

        Never raises for a store that cannot be written: the real outcome comes back with `store_write_failed=True`."""
        holder: list[str] = []
        token = _WRITE_FAILED.set(holder)
        try:
            o = await self._route(name, args, key=key, wait=wait)
        finally:
            _WRITE_FAILED.reset(token)
        return o.but(store_write_failed=True) if holder and not o.store_write_failed else o

    async def _route(self, name: str, args: Mapping[str, Any] | None, *, key: str | None, wait: float | None) -> Outcome:
        a = model_args(args)
        canon = canonical_json(a)
        call_key = f"{name}\n{canon}"

        def remember(o: Outcome, ctx: dict[str, Any] | None = None) -> Outcome:
            ctx = ctx or {}
            if o.unknown:
                rec = {"unknown": True, "outcome": o, "at": _now(), "name": name, "canon": canon, "args": a, **ctx}
                if key:
                    rec["from"] = key
                self._set(UNKNOWN_PREFIX + call_key, rec)
            elif ctx.get("idempotency_key"):
                u = self.store.get(UNKNOWN_PREFIX + call_key)
                if isinstance(u, dict) and u.get("idempotency_key") == ctx["idempotency_key"]:
                    self._store_pop(UNKNOWN_PREFIX + call_key)
            return o

        async def settle_unknown(u: dict[str, Any]) -> Outcome:
            o = await self._reask(u)
            if o is None:
                return u["outcome"].but(replayed=True)
            if o.unknown:
                self._set(UNKNOWN_PREFIX + call_key, {**u, "outcome": o, "at": _now()})
            else:
                self._store_pop(UNKNOWN_PREFIX + call_key)
            # the tool call that first ran it, and this one, now hold Leeway's answer
            for k in {x for x in (u.get("from"), key) if x}:
                r = self._get_rec(k)
                if r and (r.get("name") != name or r.get("canon") != canon or r.get("idempotency_key") != u.get("idempotency_key")):
                    continue
                base = r or {"name": name, "canon": canon, "args": a, "idempotency_key": u.get("idempotency_key"), "parked_once": False, "parked": None}
                self._set(k, self._settled(base, o))
            return o

        if not key:
            unk = self._unknown_get(call_key)
            if unk:
                return await settle_unknown(unk)
            return remember(await self._invoke(name, a))

        if key in self._inflight:
            # the same call already on its way under this key: this caller gets its outcome, nothing new is sent
            return (await asyncio.shield(self._inflight[key])).but(replayed=True)
        before = self._inflight_call.get(call_key)

        async def job() -> Outcome:
            holder: list[str] = []  # this task's own writes (callers waiting on the same call get the flag too)
            _WRITE_FAILED.set(holder)
            o = await body()
            return o.but(store_write_failed=True) if holder and not o.store_write_failed else o

        async def body() -> Outcome:
            if before is not None:
                try:
                    await asyncio.shield(before)
                except Exception:
                    pass
            unk = self._unknown_get(call_key)
            if unk:
                return await settle_unknown(unk)
            self._purge()
            rec = self._get_rec(key)
            if rec and rec.get("name") == name and rec.get("canon") == canon and rec.get("outcome") is not None:
                prev: Outcome = rec["outcome"]
                if prev.unknown:
                    # outcome unknown, after the cooldown: Leeway is asked again under the call's key (when it had one)
                    approval_id = rec["parked"].approval_id if rec.get("parked_once") and rec.get("parked") else None
                    o = await self._reask({**rec, "approval_id": approval_id})
                    if o is None:
                        return prev.but(replayed=True)
                    self._set(key, self._settled(rec, o))
                    return remember(o, {"idempotency_key": rec.get("idempotency_key"), "approval_id": approval_id})
                if prev.status != "parked":
                    # the same call (tool, arguments, key) answered before: the guard's record, nothing new is sent
                    return prev.but(replayed=True)
                idk = rec.get("idempotency_key") or self._idem(name, canon, key)
                o = remember(await self._resume(rec, wait=wait, key=key), {"idempotency_key": idk, "approval_id": prev.approval_id})
                self._set(key, {**rec, "outcome": o, "at": _now()})
                return o
            # the same tool call id with another tool or other arguments: a different call (another agent or thread whose
            # framework produced the same id, or a reused id). Refused, whatever the record holds: never another call's
            # outcome, never a second run, never a new request that would replace the record of the first call
            if rec:
                return refused(name, REUSED_CALL_ID)
            if not rec:
                # a new tool call identical to one Leeway parked earlier: it waits on that same approval instead of
                # filing a second request with the owner (the approval stays bound to these parameters, single use)
                for twin_key, t in list(self.store.items()):
                    if twin_key == key or twin_key.startswith(UNKNOWN_PREFIX) or not isinstance(t, dict) or t.get("moved_to"):
                        continue
                    to = _o(t.get("outcome"))
                    if t.get("name") == name and t.get("canon") == canon and to is not None and to.status == "parked":
                        trec = {**t, "outcome": to, "parked": _o(t.get("parked"))}
                        self._store_write(twin_key, {**t, "moved_to": key})
                        o = remember(await self._resume(trec, wait=wait), {"idempotency_key": t.get("idempotency_key"), "approval_id": to.approval_id})
                        new = {**trec, "outcome": o, "at": _now(), "parked_once": True}
                        new.pop("moved_to", None)
                        self._set(key, new)
                        return o
            idempotency_key = self._idem(name, canon, key)
            o = remember(await self._invoke(name, a, idempotency_key=idempotency_key), {"idempotency_key": idempotency_key})
            self._set(key, {"name": name, "canon": canon, "args": a, "idempotency_key": idempotency_key, "outcome": o, "at": _now(),
                            "parked_once": o.status == "parked", "parked": o if o.status == "parked" else None})
            return o

        fut: asyncio.Future[Outcome] = asyncio.ensure_future(job())
        self._inflight[key] = fut
        self._inflight_call[call_key] = fut
        try:
            return await asyncio.shield(fut)
        finally:
            if fut.done():
                self._inflight.pop(key, None)
                if self._inflight_call.get(call_key) is fut:
                    self._inflight_call.pop(call_key, None)
            else:  # the caller was cancelled: the call to Leeway finishes and is remembered; tidy up then
                def _tidy(f: asyncio.Future[Outcome], k: str = key, ck: str = call_key) -> None:
                    if self._inflight.get(k) is f:
                        self._inflight.pop(k, None)
                    if self._inflight_call.get(ck) is f:
                        self._inflight_call.pop(ck, None)
                fut.add_done_callback(_tidy)

    async def aclose(self) -> None:
        close = getattr(self.client, "aclose", None) or getattr(self.client, "close", None)
        if close is not None:
            r = close()
            if asyncio.iscoroutine(r):
                await r


def _o(v: Any) -> Outcome | None:
    if v is None:
        return None
    if isinstance(v, Outcome):
        return v
    if isinstance(v, dict) and "status" in v and "tool" in v:
        return Outcome.from_dict(v)
    return None
