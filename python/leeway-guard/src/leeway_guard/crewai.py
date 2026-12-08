"""Leeway in CrewAI: `pip install leeway-guard[crewai]`. Tested with crewai 1.15.50.

    from crewai import Agent, Crew, Task
    from leeway_guard import LeewayGuard
    from leeway_guard.crewai import leeway_crewai_tools, leeway_crewai_parked

    async with LeewayGuard.connect() as guard:
        tools = await leeway_crewai_tools(guard, wait_for_owner=60)
        crew = Crew(agents=[Agent(role="buyer", goal="...", backstory="...", tools=tools)], tasks=[...])
        result = await crew.kickoff_async()          # the tools run in CrewAI's worker thread; the guard's loop stays free
        for p in leeway_crewai_parked(guard):        # payments still waiting for the owner after the run
            print(p.prompt)
            if await guard.wait_for_approval(p.approval_id, timeout=900) == "approved":
                result = await crew.kickoff_async()  # the same call again: sent once, with the owner's approval

CrewAI has no interrupt that pauses a crew in the middle of a tool call and resumes it later (crewai 1.15.50, read in
its source and docs on 2026-12-07): `Task(human_input=True)` asks for feedback on a task's final answer in the
terminal; a tool hook can block a call or ask in the terminal (`ToolCallHookContext.request_human_input`), and blocking
answers the agent and goes on; `@human_feedback` (Flows) and the enterprise webhooks pause after a flow method or a
task, not inside a tool; the experimental conversational `Agent(tools_requiring_approval=[...])` pauses every call of a
listed tool BEFORE it runs, so the app would approve calls Leeway has not decided yet (and calls Leeway allows or
refuses would wait too). So this binding does not fake an interrupt. The honest mapping:

- allowed (and every read): the tool returns Leeway's answer.
- parked (`pending_approval`): the tool polls Leeway's `approval_status` (read-only) for up to `wait_for_owner` seconds
  (default 0), blocking that one tool call the way CrewAI's own human input blocks. Approved in that time: the guard
  sends the SAME call with the approval id, once, and the tool returns Leeway's answer. Not decided: the tool returns a
  structured "pending_owner_approval" result (approval id, reason, "nothing was signed or sent, only the owner can
  approve") and the crew goes on. After the run, `leeway_crewai_parked(guard)` lists what is waiting; the app polls
  `guard.wait_for_approval(approval_id)` and kicks the crew off again: the same call (same tool and arguments) waits
  on that same approval instead of filing a second request, and is sent once with it when the owner approved.
- refused by Leeway (and a denial by the owner, a payment that failed, a partial batch): the tool returns CrewAI's
  `ToolFailure` (a tool error the agent sees, recorded on the task's `tool_failures` under the crew's
  `tool_failure_policy`).
- outcome unknown: the tool returns the outcome (Leeway may have run it). The same call asked again in the same run is
  sent to Leeway under the SAME idempotency key and gets Leeway's recorded outcome, never a second spend.
- the worker thread's wait for the guard is bounded (`bridge_timeout`, default `wait_for_owner` + 2 x the guard's
  `signing_timeout` + 30 s). Expired before the guard started the call: refused, nothing was sent. Expired after: the
  tool returns "outcome unknown" (the call may have reached Leeway); the guard finishes the call and records it, and the
  same call asked again in this run gets that outcome.

The tool call id: CrewAI does not give a tool its call id (`_run(**arguments)` only). The guard's key for a call is
derived from CrewAI's run instead (`crewai_call_id`): the kickoff's execution id, the current task id
(`crewai.context.get_current_task_id()`), the calling agent's role and id (noted by a global before-tool-call hook that
this module registers once; it never blocks a call), the tool and its canonical arguments. So the same agent asking the
same call again in the same task of one kickoff is one call: it is answered from the guard's record, marked
`replayed: true` with a note that nothing new was sent. Another task, another agent or a new kickoff is a new call that
Leeway decides afresh (except that a call identical to a parked one waits on that approval).

Flows: every crew kicked off inside a Flow inherits the Flow's execution id. The task id and the agent keep two crews
(two tasks, two agents) apart, so two invoices of the same amount to the same supplier are two payments. A crashed
kickoff run again is a new kickoff, so a new key: a payment the crash left sent would be decided afresh and could be
sent again. For runs that must survive a crash and a re-run, pass `call_id=` built from a durable job id (your job or
invoice id and the step), so the re-run reuses the key and Leeway answers from its record. A call id your function gives
again with other arguments is refused, like the JS adapters ("tool call id reused with other arguments; nothing was
sent").

Every Leeway tool is a `BaseTool` with Leeway's JSON schema as its `args_schema` (without `approval_id` /
`idempotency_key`) and with CrewAI's tool cache turned off (`cache_function` always False): a cached answer would skip
Leeway, and a parked call would never be asked again. Run the crew with `await crew.kickoff_async()` or
`await crew.akickoff()` (both run tools in a worker thread in 1.15.50), or `kickoff()` from another thread, while the
guard's event loop is running: a tool called on the guard's own loop thread would block that loop, so it is refused
(nothing is sent).
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import contextvars
import hashlib
import json
import keyword
import threading
from dataclasses import dataclass
from typing import Any, Callable, Optional, Sequence

from .guard import LeewayGuard
from .keys import canonical_json, model_args, model_schema
from .outcomes import Outcome, approval_prompt, refused, unknown_bridge

__all__ = ["leeway_crewai_tools", "leeway_crewai_parked", "crewai_call_id", "LeewayParked", "args_model"]

CallIdFn = Callable[[str, dict[str, Any]], "str | None"]

_PARKED_NEXT = (
    "CrewAI cannot pause for the owner here: finish your task and report that this payment waits for the owner's "
    "approval (give the approval id). Once the owner approved it in Leeway, the same call is sent once."
)


@dataclass(frozen=True)
class LeewayParked:
    """A call Leeway parked that is still waiting for the owner, for the app."""

    call_id: str
    tool: str
    args: dict[str, Any]
    approval_id: str
    reason: str
    expires_at: str | None
    prompt: str


#: Which agent (and task) is calling a tool right now, noted by a CrewAI before-tool-call hook that runs in the same
#: thread just before the tool (`_note_crew_call`): (tool name, agent role and id, task id). Consumed by the tool.
_CREW_CALL: contextvars.ContextVar["tuple[str, str, str] | None"] = contextvars.ContextVar("leeway_crewai_call", default=None)
_HOOK_LOCK = threading.Lock()


def _note_crew_call(ctx: Any) -> None:
    """CrewAI before-tool-call hook (global, registered once by `leeway_crewai_tools`): notes the calling agent and its
    task for `crewai_call_id`. Never blocks a call (returns None) and never raises."""
    try:
        agent = getattr(ctx, "agent", None)
        task = getattr(ctx, "task", None)
        who = f"{getattr(agent, 'role', '')}\x1f{getattr(agent, 'id', '')}" if agent is not None else ""
        _CREW_CALL.set((str(getattr(ctx, "tool_name", "") or ""), who, str(getattr(task, "id", "") or "") if task is not None else ""))
    except Exception:  # noqa: BLE001 - a hook must never break the crew
        pass
    return None


def _ensure_hook() -> None:
    try:
        from crewai.hooks import get_before_tool_call_hooks, register_before_tool_call_hook
    except Exception:  # noqa: BLE001 - a CrewAI without tool hooks: the key uses the task id alone
        return
    with _HOOK_LOCK:
        if _note_crew_call not in get_before_tool_call_hooks():
            register_before_tool_call_hook(_note_crew_call)


def crewai_call_id(name: str, args: dict[str, Any]) -> str | None:
    """The guard's key for a CrewAI tool call: the kickoff's execution id, the current task id, the calling agent (role
    and id), the tool and its canonical arguments. None outside a crew run (the call is then routed without a key:
    nothing is remembered).

    Crews kicked off inside a Flow share the Flow's execution id; the task id and the agent keep their calls apart, so
    two crews (or two tasks, or two agents) paying the same arguments in one Flow are two calls. The same agent asking
    the same call again in the same task of the same kickoff is one call (answered from the guard's record, marked
    `replayed`). For a re-run that must not pay twice (a crashed kickoff run again), pass `call_id=` from a durable job
    id."""
    execution = task = None
    try:
        from crewai.execution import get_execution_uuid

        execution = get_execution_uuid()
    except Exception:  # noqa: BLE001 - an older CrewAI without execution ids
        execution = None
    try:
        from crewai.context import get_current_task_id

        task = get_current_task_id()
    except Exception:  # noqa: BLE001
        task = None
    noted = _CREW_CALL.get()
    _CREW_CALL.set(None)  # one note per tool call: never reused by a later call in this thread
    agent = hook_task = ""
    if noted is not None and noted[0] == name:
        agent, hook_task = noted[1], noted[2]
    scope = execution or task or hook_task
    if not scope:
        return None
    digest = hashlib.sha256(
        f"{task or ''}\n{hook_task}\n{agent}\n{name}\n{canonical_json(model_args(args))}".encode("utf-8")
    ).hexdigest()[:24]
    return f"crewai:{scope}:{digest}"


_JSON_TYPES: dict[str, Any] = {"string": str, "integer": int, "number": float, "boolean": bool, "array": list, "object": dict}


def _py_name(prop: str) -> str | None:
    """The Pydantic field name for a schema property: itself, `from_` for a Python keyword such as `from`
    (simulate_tx), None for a name Pydantic cannot hold as a field."""
    if not prop.isidentifier() or prop.startswith("_"):
        return None
    return prop + "_" if keyword.iskeyword(prop) else prop


def args_model(name: str, schema: dict[str, Any]) -> Any:
    """A Pydantic model for a Leeway tool's JSON schema (CrewAI's `args_schema` is a model): its properties with
    their descriptions (a keyword such as `from` as a field `from_` with the alias `from`, so the model sees `from`),
    required ones required, others optional (left out when the model gives none)."""
    from pydantic import ConfigDict, Field, create_model

    props = schema.get("properties") or {}
    required = set(schema.get("required") or [])
    fields: dict[str, Any] = {}
    for prop, spec in props.items():
        spec = spec if isinstance(spec, dict) else {}
        t = spec.get("type")
        py: Any = _JSON_TYPES.get(t, Any) if isinstance(t, str) else Any
        attr = _py_name(prop)
        if attr is None:
            continue  # not a Python name (no Leeway tool has one): the model cannot send it through CrewAI
        kw: dict[str, Any] = {"description": str(spec.get("description") or prop)}
        if attr != prop:
            kw["alias"] = prop
        fields[attr] = (py, Field(..., **kw)) if prop in required else (Optional[py], Field(None, **kw))
    model_name = "".join(p.capitalize() for p in name.split("_")) + "Args"
    return create_model(model_name, __config__=ConfigDict(extra="forbid", populate_by_name=True), **fields)


def _never_cache(_args: Any = None, _result: Any = None) -> bool:
    return False


_TOOL_CLASS: Any = None


def _tool_class() -> Any:
    global _TOOL_CLASS
    if _TOOL_CLASS is None:
        from crewai.tools import BaseTool
        from pydantic import PrivateAttr

        class LeewayCrewTool(BaseTool):
            """A Leeway tool routed through the guard (see `leeway_guard.crewai`)."""

            _leeway: Any = PrivateAttr(default=None)

            def _run(self, **kwargs: Any) -> Any:
                return self._leeway(kwargs)

        _TOOL_CLASS = LeewayCrewTool
    return _TOOL_CLASS


def _for_agent(o: Outcome) -> Any:
    """What the agent gets back: Leeway's answer, the parked call, or CrewAI's `ToolFailure`."""
    from crewai.tools import ToolFailure

    if o.status == "refused" or (o.status == "failed" and not o.unknown):
        code = "refused_by_leeway" if o.status == "refused" else "partial" if o.partial else "failed"
        details: dict[str, Any] = {"tool": o.tool, "status": o.status}
        if o.partial:
            details["sent_hashes"] = list(o.sent_hashes)
        return ToolFailure(message=o.to_model(), code=code, retryable=False, details=details)
    if o.status == "parked":
        d = json.loads(o.to_model())
        d["next"] = _PARKED_NEXT
        return json.dumps(d, ensure_ascii=False)
    return o.to_model()


async def leeway_crewai_tools(guard: LeewayGuard, *, names: Sequence[str] | None = None, wait_for_owner: float = 0.0,
                              call_id: CallIdFn | None = None, bridge_timeout: float | None = None) -> list[Any]:
    """Leeway's tools (or `names` of them) as CrewAI `BaseTool`s routed through `guard`.

    Call it in the event loop that holds the guard's connection; the tools send their calls to that loop.
    `wait_for_owner`: how long a parked call polls for the owner's decision inside the tool call (seconds).
    `call_id(tool, args)`: the guard's key for a call (default `crewai_call_id`).
    `bridge_timeout`: how long CrewAI's worker thread waits for the guard's answer (seconds; default `wait_for_owner`
    plus twice the guard's `signing_timeout` plus 30). When it expires before the guard started the call, nothing was
    sent (refused); after, the tool returns "outcome unknown" and the guard finishes the call and records it, so the same
    call asked again in this run gets that outcome.
    """
    loop = asyncio.get_running_loop()
    cls = _tool_class()
    derive = call_id or crewai_call_id
    if call_id is None:
        _ensure_hook()
    limit = bridge_timeout if bridge_timeout is not None else wait_for_owner + 2 * float(guard.signing_timeout) + 30.0

    def make(name: str, signing: bool, required: set[str], props: Sequence[str]) -> Callable[[dict[str, Any]], Any]:
        aliases = {_py_name(p): p for p in props if _py_name(p) not in (None, p)}  # from_ -> from: CrewAI dumps field names

        async def route(args: dict[str, Any], key: str | None) -> Outcome:
            o = await guard.run(name, args, key=key)
            if o.status == "parked" and signing and key and wait_for_owner > 0:
                o = await guard.run(name, args, key=key, wait=wait_for_owner)  # polls approval_status, sends once if approved
            return o

        def call(kwargs: dict[str, Any]) -> Any:
            named = {aliases.get(k, k): v for k, v in kwargs.items()}
            args = {k: v for k, v in model_args(named).items() if v is not None or k in required}
            try:
                running = asyncio.get_running_loop()
            except RuntimeError:
                running = None
            if running is loop:
                return _for_agent(refused(name, "the crew runs on the guard's event loop thread, where the tool cannot wait for Leeway: "
                                                "run it with `await crew.kickoff_async()` or `await crew.akickoff()`. Nothing was sent"))
            if loop.is_closed():
                return _for_agent(refused(name, "the guard's event loop is closed: nothing was sent", unreachable=True))
            key = derive(name, args)
            lock = threading.Lock()
            state = {"started": False, "abandoned": False}

            async def bridged() -> Outcome | None:
                with lock:
                    if state["abandoned"]:
                        return None  # the worker thread gave up before the guard started: nothing is sent
                    state["started"] = True
                return await route(args, key)

            fut = asyncio.run_coroutine_threadsafe(bridged(), loop)
            try:
                o = fut.result(timeout=limit)
            except concurrent.futures.TimeoutError:
                with lock:
                    state["abandoned"] = True
                    started = state["started"]
                if not started:
                    fut.cancel()
                    return _for_agent(refused(name, f"the guard's event loop did not take the call within {limit:g} s (is it "
                                                    "blocked?): nothing was sent", unreachable=True))
                # the guard has the call (it may be with Leeway): not cancelled, it finishes and is recorded under the key
                return _for_agent(unknown_bridge(name, limit, signing=signing, keyed=bool(key)))
            if o is None:
                return _for_agent(refused(name, "the guard did not start the call in time: nothing was sent", unreachable=True))
            return _for_agent(o)

        return call

    out: list[Any] = []
    for t in await guard.tools():
        if names is not None and t["name"] not in names:
            continue
        schema = model_schema(t["inputSchema"])
        tool = cls(name=t["name"], description=t["description"], args_schema=args_model(t["name"], schema), cache_function=_never_cache)
        tool._leeway = make(t["name"], t["signing"], set(schema.get("required") or []), list((schema.get("properties") or {}).keys()))
        out.append(tool)
    return out


def leeway_crewai_parked(guard: LeewayGuard) -> list[LeewayParked]:
    """The calls Leeway parked that still wait for the owner (one per approval id), for the app to poll and retry."""
    out: list[LeewayParked] = []
    seen: set[str] = set()
    for r in guard.parked_calls():
        if r.get("moved_to"):
            continue
        p: Outcome = r.get("parked") or r["outcome"]
        if not p.approval_id or p.approval_id in seen:
            continue
        seen.add(p.approval_id)
        out.append(LeewayParked(
            call_id=r["call_id"], tool=str(r.get("name")), args=dict(r.get("args") or {}), approval_id=p.approval_id,
            reason=p.reason or "", expires_at=p.expires_at, prompt=approval_prompt(p),
        ))
    return out
