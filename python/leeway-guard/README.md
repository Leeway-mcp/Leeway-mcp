# leeway-guard

Leeway's framework guard for Python agents. It routes an agent's tool calls through a [Leeway](https://github.com/Leeway-mcp/Leeway-mcp) MCP server and maps Leeway's "parked for the owner" to the framework's own human-in-the-loop flow: an **OpenAI Agents SDK** interruption, a **LangChain / LangGraph** `interrupt()` or a **Pydantic AI** deferred tool call. **CrewAI** has no interrupt for a tool call, so there the parked call comes back as a structured "pending owner approval" result and the app runs the crew again once the owner decided (see the CrewAI section below). It is the Python counterpart of the JS adapters in `leeway-mcp/adapters` ([docs/ADAPTERS.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/ADAPTERS.md)).

- **It only routes.** Policy, simulation, approvals and the ledger stay in Leeway. The guard sends the call and reads the answer.
- **A framework's approval never approves a spend.** When your app approves an interruption, the guard asks Leeway's `approval_status` (read-only). It sends the same call with the approval id only once the **owner** approved it in Leeway. Until then the model is told the call is still waiting.
- **Idempotency keys that match the JS adapters.** Every signing call carries `idempotency_key`, derived from the tool, its canonical arguments and the framework's tool call id, byte for byte the same as JS `idempotencyKeyFor`. Shared test vectors keep it that way. Leeway (1.0.1+) records the outcome under the key, so the same tool call asked again never spends twice. That holds after a timeout, from a restarted process, or from the other language.
- **Fail closed.** An answer the guard cannot read is a refusal. A signing call that was sent and then lost (a timeout, a broken connection) is `failed` with `unknown=True`. The guard then asks Leeway again under the **same key** and reports Leeway's recorded outcome.
- **One runtime dependency:** the official [`mcp`](https://pypi.org/project/mcp/) SDK (1.30+ or 2.x). The framework integrations are optional extras.

**Status: preview (0.2.0).** The API can still change in a minor release. The tests run offline: inside the real frameworks with scripted models, against a fake Leeway server and against the real Leeway server with a chain stub (no transaction leaves the machine). Python 3.10+ (the Pydantic AI integration: 3.11+). MIT.

## Install

The first PyPI release (0.2.0) is pending: until <https://pypi.org/project/leeway-guard/> lists it, install from a checkout of the repository.

```bash
git clone https://github.com/Leeway-mcp/Leeway-mcp
pip install "./Leeway-mcp/python/leeway-guard"                  # core
pip install "./Leeway-mcp/python/leeway-guard[openai-agents]"   # + the OpenAI Agents SDK
pip install "./Leeway-mcp/python/leeway-guard[langchain]"       # + LangChain / LangGraph
pip install "./Leeway-mcp/python/leeway-guard[pydantic-ai]"     # + Pydantic AI (Python 3.11+)
pip install "./Leeway-mcp/python/leeway-guard[crewai]"          # + CrewAI (in its own environment, see below)
```

Once the package is on PyPI, the same extras install by name, for example `pip install "leeway-guard[openai-agents]"`. Until then that command does not install this package.

The `crewai` extra cannot share an environment with `openai-agents`: CrewAI 1.15.50 requires `openai<3` and the OpenAI Agents SDK 0.26.2 requires `openai>=3`. The extras `test-pydantic-ai` and `test-crewai` pin the exact versions the binding tests ran with.

Node 18.17+ must be on `PATH` for the default stdio server. By default the guard starts `npx -y leeway-mcp@1.1.0`, the release this package is tested with (`LEEWAY_MCP_VERSION`). Outcomes marked `partial` need leeway-mcp 1.1.0 or later. To run another Leeway, pass `command=`, set `LEEWAY_MCP_COMMAND`, or connect to a running one with `url=`.

## Quick start

```python
from leeway_guard import LeewayGuard, FileStore

async with LeewayGuard.connect(store=FileStore("leeway-guard.json")) as guard:
    o = await guard.run("x402_pay", {"url": "https://merchant.example/report"}, key=tool_call_id)
    if o.status == "done":
        print("sent", o.tx_hash)
    elif o.status == "parked":
        print("waiting for the owner, approval", o.approval_id)
    elif o.status == "refused":
        print("refused:", o.reason)
    elif o.unknown:
        print("outcome unknown: ask again with the same key")   # guard.run(..., key=tool_call_id) again
```

`key` is the framework's tool call id. The same key with the same arguments returns the remembered outcome, or resumes a parked call. A new key is a new tool call, which Leeway decides afresh. A key the guard already holds, used with another tool or other arguments (two agents whose frameworks produce the same id, or a reused id), is refused: "tool call id reused with other arguments; nothing was sent". The first call's record stays as it was, and a parked call stays resumable.

## Connecting

| | |
|---|---|
| `LeewayGuard.connect(...)` / `connect_leeway(...)` | async context managers. stdio by default: `command` (a list or a command line), else `LEEWAY_MCP_COMMAND` (a JSON list or a plain command line), else `npx -y leeway-mcp@<LEEWAY_MCP_VERSION>`. In a command line, quotes around a path with spaces are removed (on Windows too); a JSON list is taken as it is. A bare executable name is looked up on `PATH` (absolute entries only, never the current folder); not found is an error |
| `url=` / `LEEWAY_MCP_URL` | a running `leeway-mcp http` (Streamable HTTP), with `token=` / `LEEWAY_HTTP_TOKEN`. The URL is a trust decision. Plain `http://` is refused unless the host is loopback (127.0.0.0/8, `::1`, `localhost`), because the token would cross the network unencrypted. `GET /health` must answer `{"name": "leeway-mcp"}` before the token is sent, and redirects are not followed |
| `env=` | extra variables for the spawned server (`None` removes one). The child gets the SDK's safe default environment plus every `LEEWAY_*` variable and `env`. Nothing else, so an LLM API key never reaches Leeway |

After connecting, the server must name itself `leeway-mcp` and offer `approval_status`. Otherwise `LeewayConnectionError` is raised. These checks catch a wrong URL or command. They identify a Leeway server; they do not authenticate one: anything that answers like Leeway gets the token. Point the guard only at a Leeway you run, over loopback or https with a certificate you trust.

## API

```python
class LeewayGuard:
    def __init__(self, client, *, store=None, wait_for_owner=0.0, poll_interval=2.0, call_timeout=120.0,
                 signing_timeout=300.0, unknown_cooldown=600.0, include=None, exclude=(), idempotency=True,
                 signing_tools=SIGNING_TOOLS): ...
    @classmethod
    def connect(cls, *, url=None, token=None, command=None, env=None, cwd=None, errlog=None, **options): ...  # async context manager
    async def tools(self) -> list[dict]                       # {"name", "description", "inputSchema", "signing", "annotations"}
    async def run(self, name, args=None, *, key=None, wait=None) -> Outcome
    async def status(self, approval_id) -> ApprovalStatus     # "pending" | "approved" | "denied" | "expired" | "used" | "unknown"
    async def wait_for_approval(self, approval_id, *, timeout=None) -> ApprovalStatus
    def recall(self, key) -> dict | None                     # the remembered call: name, args, outcome, parked_once, parked, idempotency_key
    def parked_calls(self) -> list[dict]
    def idempotency_key(self, name, args, key) -> str | None  # the key run() sends for this tool call
```

`Outcome` (a frozen dataclass): `status` (`"done" | "parked" | "refused" | "failed"`), `tool`, `data` (Leeway's answer), `reason`, `approval_id`, `expires_at`, `still_pending`, `unknown`, `unreachable`, `idempotency`, `store_write_failed`, `partial`, the properties `tx_hash`, `sent_hashes`, `done`, `parked`, `refused`, `failed`, and `to_model()`. `to_model()` is the short JSON the model sees. It tells the model that only the owner can approve, and never says "nothing was sent" for an unknown outcome or a partial batch.

| Outcome | Meaning |
|---|---|
| `done` | Leeway ran it (a read, or a spend the policy allowed); `tx_hash` when it sent a transaction |
| `parked` | parked for the owner (`approval_id`); nothing was signed. `still_pending` on a resumed call the owner has not decided |
| `refused` | refused by Leeway, or Leeway unreachable or unreadable (fail closed); nothing was sent |
| `failed` | let through, then failed; or `unknown=True`: sent and no answer, or an idempotency refusal (in flight, conflict, unreadable record). Leeway may have run it; or `partial=True` (leeway-mcp 1.1.0 and later): earlier steps of a sequential batch were sent and a later one was refused before it was sent. `sent_hashes` holds the hashes of the sent steps, the reason starts with `partial:`, and the same tool call is answered from the record, so the sent steps are never sent again. Check the explorer before a new tool call |

Helpers: `canonical_json`, `idempotency_key_for(tool, canonical_args, call_id)`, `model_args`, `model_schema`, `classify_tool_result`, `outcome_for_model`, `approval_prompt`, `SIGNING_TOOLS`, `LEEWAY_MCP_VERSION`.

### Unknown outcomes

A signing call that was sent and then lost (`signing_timeout`, a broken connection) comes back as `failed` with `unknown=True`. The guard remembers it, in the store, for `unknown_cooldown`. The same tool call, or an identical one within that time, is not run as a new call. Instead it is sent to Leeway again with the **same idempotency key** (and the approval id, if the approved retry was the call that went unanswered). Leeway's answer replaces the unknown: done with the recorded hash, parked with the same approval id, or still running (unknown again). A call that never reached Leeway runs then, once. Against a server before 1.0.1 (its signing tools list no `idempotency_key`), no key is sent, the guard logs a warning once, and the unknown stands.

### The store

`store` keeps parked calls and the "outcome unknown" memory. It is a dict by default. `FileStore(path)` keeps them across a restart: a JSON file written atomically (temp file + `os.replace`), one agent process per file. Leeway keeps its own record under each key either way. The store holds the guard's side: which call id parked, and under which approval id. That lets the framework's interruption be restored.

- **A store write never turns into an exception.** The store is written after Leeway answered. An exception there would reach the framework as a tool error, and the model would retry under a new tool call id: a new spend. `os.replace` is retried with a short backoff (`RENAME_BACKOFF`: a reader holding the file on Windows). If the file still cannot be written, the change stays in memory, so this process still knows the call. The error is logged, and the outcome comes back as it really was, with `store_write_failed=True`. `FileStore.flush()` (or the next change) writes it later. A custom store that raises is caught the same way.
- **A file that cannot be read or parsed is moved aside** to `<name>.corrupt-<time>-<pid>`, never overwritten, and the store starts empty (`moved_aside` names it). If it cannot be moved aside, `FileStore()` raises before any call is routed.
- **Permissions.** On POSIX: mode 0600 in a 0700 folder. On Windows, `chmod` only sets the read-only flag, and the file inherits its folder's ACL. Keep it in a folder only the agent's user can read: the default per-user `%LOCALAPPDATA%` is, a shared folder is not. The file holds call records and approval ids, no keys.

## OpenAI Agents SDK

```python
from agents import Agent, Runner
from leeway_guard import LeewayGuard
from leeway_guard.openai_agents import leeway_function_tools, leeway_interruption

async with LeewayGuard.connect() as guard:
    agent = Agent(name="buyer", instructions="...", tools=await leeway_function_tools(guard))
    result = await Runner.run(agent, "Buy the report at https://merchant.example/report")
    while result.interruptions:
        state = result.to_state()
        for item in result.interruptions:
            print(leeway_interruption(guard, item))   # approval_id, reason, prompt for your approval UI
            state.approve(item)                       # "look again": only the owner's approval in Leeway lets it out
        result = await Runner.run(agent, state)
```

- Every Leeway tool becomes a `FunctionTool` with Leeway's JSON schema, without `approval_id` or `idempotency_key` and with `additionalProperties: false` (`strict_json_schema=False`).
- A signing tool's `needs_approval` is a callable `(run_context, params, call_id) -> bool`. It sends the call to Leeway and returns True only when Leeway parked it, and from then on for that call. The SDK evaluates it again after a state is restored. Allowed or refused: no interruption, and the tool returns that outcome without a second call to Leeway.
- `state.reject(item)` drops the call. The parked request stays open in Leeway until its TTL.
- Tested with `openai-agents` 0.26.2.

## LangChain / LangGraph

```python
from langchain.agents import create_agent
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command
from leeway_guard import LeewayGuard
from leeway_guard.langchain import leeway_langchain_tools

async with LeewayGuard.connect() as guard:
    agent = create_agent(model, await leeway_langchain_tools(guard), checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": "t1"}}
    result = await agent.ainvoke({"messages": [{"role": "user", "content": "..."}]}, config)
    while result.get("__interrupt__"):
        print(result["__interrupt__"][0].value)        # approval_id, reason, description
        result = await agent.ainvoke(Command(resume={"type": "approve"}), config)
```

- Every Leeway tool becomes a `StructuredTool` with Leeway's JSON schema as `args_schema`. The tool call id comes from LangChain's `ToolRuntime`, which the agent's tool node injects and hides from the model. So the tools run inside `create_agent` (or a LangGraph `ToolNode`), not through a bare `tool.ainvoke()`.
- When Leeway parks a signing call, the tool raises LangGraph's `interrupt()` with the approval id in the value. This needs a checkpointer. On resume the tool body runs again from the top. The guard remembers the call id, and Leeway the key, so the same parked call is asked again and never filed twice. `{"type": "approve"}` makes the guard look again. Any other resume value drops the call.
- Why not `HumanInTheLoopMiddleware(interrupt_on={..., "when": ...})`: its `when` predicate is synchronous and runs in `after_model`, so it cannot ask Leeway (an async MCP call) whether a call parks without blocking the event loop.
- Tested with `langchain` 1.5.2, `langchain-core` 1.9.2, `langgraph` 1.2.25.

## Pydantic AI

```python
from pydantic_ai import Agent, DeferredToolRequests, DeferredToolResults, ToolDenied
from leeway_guard import LeewayGuard
from leeway_guard.pydantic_ai import leeway_approvals, leeway_pydantic_ai_tools

async with LeewayGuard.connect() as guard:
    agent = Agent(model, tools=await leeway_pydantic_ai_tools(guard), output_type=[str, DeferredToolRequests])
    result = await agent.run("Buy the report at https://merchant.example/report")
    while isinstance(result.output, DeferredToolRequests):
        out = result.output
        for a in leeway_approvals(out):
            print(a.prompt)                                  # approval_id, reason, for your approval UI
        results = DeferredToolResults(approvals={a.tool_call_id: True for a in leeway_approvals(out)})
        for call in out.approvals:                           # your own tools' approvals: never approved here
            results.approvals.setdefault(call.tool_call_id, ToolDenied("this tool needs the app's own approval"))
        result = await agent.run(message_history=result.all_messages(), deferred_tool_results=results)
```

- **Approve only Leeway's parked calls** (the ids `leeway_approvals()` returns). Any other deferred call belongs to your own tools (`requires_approval=True`, your own `ApprovalRequired`) and waits for your own human. `build_results(approve_all=True)` would approve those too and run them with no human at all, and `leeway_approvals()` does not list them. Decide them in your own approval flow (the loop above denies them). External calls (`out.calls`) need results from your own code.

- Every Leeway tool becomes a Pydantic AI `Tool` (`Tool.from_schema`) with Leeway's JSON schema, without `approval_id` or `idempotency_key`. The tool call id is Pydantic AI's `ctx.tool_call_id`.
- **Parked:** the tool raises `ApprovalRequired` with Leeway's approval id, reason and expiry in its metadata (`DeferredToolRequests.metadata[tool_call_id]["leeway"]`; `leeway_approvals()` reads them). The run ends with `DeferredToolRequests`, so the agent's `output_type` must include it. Approving the call (`True`, `ToolApproved()`) runs the tool again with `ctx.tool_call_approved`. The guard asks `approval_status` and sends the same call with the approval id only once the **owner** approved it. Until then the model is told it is still waiting. `False` or `ToolDenied(message)` drops the call: Pydantic AI does not run the tool, and the parked request stays open in Leeway until its TTL.
- **Refused** (by Leeway's policy, or the owner denied the approval), a payment that **failed**, and a **partial** batch: the tool raises `ToolFailed`, a failed tool result the model sees and is not asked to retry. A partial batch's sent hashes are in the message (`details.steps`).
- **Outcome unknown:** the tool returns the outcome. It is not a failure: Leeway may have run it. The same tool call asked again (the call run again, or the model asking again with the same arguments within `unknown_cooldown`) is sent under the **same** idempotency key and gets Leeway's recorded outcome.
- **`ToolApproved(override_args=...)`** gives the approved call other arguments under the same tool call id. That is refused ("tool call id reused with other arguments; nothing was sent"), and the parked call stays resumable with its own arguments.
- Why not `requires_approval=True`: it defers every call of the tool before the tool runs, so the app would approve calls Leeway has not decided yet, and calls Leeway allows or refuses would wait too. Raised inside the tool, `ApprovalRequired` is the conditional form Pydantic AI documents.
- Run the agent with `await agent.run(...)` in the event loop that holds the guard's connection: the guard's MCP session belongs to the loop that opened it.
- **Resuming in another process** (the agent restarted between the deferral and the resume) needs a persistent store: `LeewayGuard.connect(store=FileStore(path))`. With the default in-memory store, the new process does not know the parked call, so the approved call is asked as a new one under the same key, Leeway answers with its recorded "pending approval", and the call stays waiting even after the owner approved. It fails closed (nothing is sent), but it does not complete.
- Tested with `pydantic-ai-slim` 2.79.0 (Python 3.11+).

## CrewAI

```python
from crewai import Agent, Crew, Task
from leeway_guard import LeewayGuard
from leeway_guard.crewai import leeway_crewai_parked, leeway_crewai_tools

async with LeewayGuard.connect() as guard:
    tools = await leeway_crewai_tools(guard)                 # wait_for_owner=60: a parked call polls for the owner
    crew = Crew(agents=[Agent(role="buyer", goal="...", backstory="...", tools=tools)], tasks=[...])
    await crew.kickoff_async()
    for p in leeway_crewai_parked(guard):                    # still waiting for the owner after the run
        if await guard.wait_for_approval(p.approval_id, timeout=900) == "approved":
            await crew.kickoff_async()                       # the same call: sent once, with the owner's approval
```

**CrewAI has no interrupt for a tool call, so this binding does not fake one.** In crewai 1.15.50 (read in its source and docs on 2026-12-07):

- `Task(human_input=True)` asks in the terminal for feedback on a task's final answer.
- A tool hook (`before_tool_call`, `@on(InterceptionPoint.PRE_TOOL_CALL)`) can block a call. Blocking answers the agent, and the run goes on. `ToolCallHookContext.request_human_input()` asks in the terminal.
- `@human_feedback` in Flows and the enterprise webhooks pause after a flow method or a task, not inside a tool.
- The experimental conversational `Agent(tools_requiring_approval=[...])` pauses every call of a listed tool before it runs, so the app would approve calls Leeway has not decided yet.

The honest mapping:

- Every Leeway tool becomes a CrewAI `BaseTool` with Leeway's JSON schema as a Pydantic `args_schema` (without `approval_id` / `idempotency_key`) and with CrewAI's tool cache turned off (`cache_function` always returns False). A cached answer would skip Leeway, and a parked call would never be asked again.
- **Parked:** the tool polls `approval_status` for up to `wait_for_owner` seconds (default 0), blocking that one tool call the way CrewAI's own human input blocks. If the owner approves in that time, the guard sends the same call with the approval id, once. If not, the tool returns a structured result: `"status": "pending_owner_approval"`, the approval id, the reason, "nothing was signed or sent; only the owner can approve", and a `next` telling the agent to report it. After the run, `leeway_crewai_parked(guard)` lists what waits. The app polls `guard.wait_for_approval()` and kicks the crew off again. The same call (same tool and arguments) waits on that approval instead of filing a second request.
- **Refused**, a **failed** payment, a **partial** batch: the tool returns CrewAI's `ToolFailure` (`code` `refused_by_leeway`, `failed` or `partial`, `retryable=False`, and for a partial batch the sent hashes in `details`). The agent sees it, and the task records it in `tool_failures` under the crew's `tool_failure_policy`.
- **Outcome unknown:** the tool returns the outcome. The same call asked again in the same run goes to Leeway under the **same** key.
- **A bounded wait.** CrewAI's worker thread waits for the guard at most `bridge_timeout` seconds (default `wait_for_owner` + 2 × the guard's `signing_timeout` + 30). If it expires before the guard started the call, the tool is refused and nothing was sent. If it expires after, the tool returns "outcome unknown" (the call may have reached Leeway); the guard finishes the call and records it, and the same call asked again in this run gets that outcome.
- **The tool call id.** CrewAI does not give a tool its call id: `_run(**arguments)` gets the arguments only. The guard's key for a call is derived from the run (`crewai_call_id`): the kickoff's execution id, the current task id (`crewai.context.get_current_task_id()`), the calling agent's role and id (noted by a global before-tool-call hook the binding registers once; it never blocks a call), the tool and its canonical arguments. So the same agent asking the same call again in the same task of one kickoff is one call: it is answered from the guard's record and marked `"replayed": true`, with a note that nothing new was sent. Another task, another agent or a new kickoff is a new call that Leeway decides afresh, except that a call identical to a parked one waits on that approval. Outside a crew run there is no key, and nothing is remembered. An id your `call_id=` function gives again with other arguments is refused, like the JS adapters.
- **Flows.** Every crew kicked off inside a Flow inherits the Flow's execution id. The task id and the agent keep two crews apart, so two invoices of the same amount to the same supplier in one Flow are two payments.
- **Re-running a crashed kickoff.** A re-run is a new kickoff with a new execution id, so a new key. A payment the crash left sent is then decided afresh by Leeway and can be sent again. For work that must survive a crash, pass `call_id=lambda tool, args: f"{job_id}:{step}:{tool}"` built from a durable job id (an invoice or job id from your own database): the re-run reuses the key, and Leeway answers from its record instead of paying twice.
- Run the crew with `await crew.kickoff_async()` or `await crew.akickoff()` (both run tools in a worker thread in 1.15.50), or `kickoff()` from another thread, while the guard's event loop runs. A tool called on the guard's own loop thread would block that loop, so it is refused and nothing is sent.
- CrewAI uploads traces and sends telemetry unless told not to. The tests and the example set `CREWAI_TRACING_ENABLED=false`, `CREWAI_DISABLE_TELEMETRY=true` and `OTEL_SDK_DISABLED=true`.
- On Windows, CrewAI finds its storage folder through the known-folder API, which resolves under `USERPROFILE`. With `USERPROFILE` pointed at a folder without `AppData\Local` (a sandboxed run), `import crewai` itself fails. That is CrewAI's behavior, not this package's.
- Tested with `crewai` 1.15.50 (Python 3.10 to 3.13), in an environment without `openai-agents` (see Install).

## Documentation used (read 2026-12-07)

| Topic | Source | Version |
|---|---|---|
| MCP Python SDK: `ClientSession`, `stdio_client`, `streamable_http_client`; v2 renames (snake_case attributes, float timeouts, `streamablehttp_client` removed) | <https://pypi.org/project/mcp/>, <https://py.sdk.modelcontextprotocol.io/migration/> | mcp 2.3.0 (2026-10-02); 1.30.0 also tested |
| Agents SDK human in the loop: `needs_approval` callable `(ctx, params, call_id)`, `result.interruptions`, `to_state()`, `approve` / `reject`, `Runner.run(agent, state)` | <https://openai.github.io/openai-agents-python/human_in_the_loop/>, <https://pypi.org/project/openai-agents/> | openai-agents 0.26.2 (2026-12-01) |
| LangGraph interrupts: `interrupt()`, `Command(resume=...)`, checkpointer and `thread_id`, the node re-runs from the top on resume | <https://docs.langchain.com/oss/python/langgraph/interrupts>, <https://pypi.org/project/langgraph/> | langgraph 1.2.25 (2026-12-01) |
| LangChain tools: `ToolRuntime` (`runtime.tool_call_id`, hidden from the model), JSON-schema `args_schema`; HITL middleware `when` | <https://docs.langchain.com/oss/python/langchain/tools>, <https://docs.langchain.com/oss/python/langchain/human-in-the-loop> | langchain 1.5.2 |
| Pydantic AI deferred tools: `ApprovalRequired` raised in the tool, `ctx.tool_call_approved`, `output_type=[str, DeferredToolRequests]`, resuming with `message_history` and `DeferredToolResults` (`True`, `ToolApproved(override_args=...)`, `ToolDenied(message)`); `ToolFailed` for a failure the model sees without a retry | <https://pydantic.dev/docs/ai/tools-toolsets/deferred-tools/> (redirected from ai.pydantic.dev), the installed source (`pydantic_ai/_deferred.py`, `exceptions.py`, `tools.py` `Tool.from_schema`) | pydantic-ai-slim 2.79.0 |
| CrewAI tools and human input: `BaseTool` (`_run`, `args_schema`, `cache_function`), `ToolFailure`, tool hooks, `Task(human_input=True)`, `@human_feedback`, enterprise webhooks; the experimental `tools_requiring_approval` | <https://docs.crewai.com/en/concepts/tools>, <https://docs.crewai.com/en/learn/tool-hooks>, <https://docs.crewai.com/en/learn/human-in-the-loop>, <https://docs.crewai.com/en/learn/human-feedback-in-flows>, the installed source (`agents/agent_executor.py`, `tools/agent_state.py`, `tools/base_tool.py`) | crewai 1.15.50 |

Unclear in those docs, settled by reading the installed source and by the tests:

- The Agents SDK page shows `ToolApprovalItem.tool_name` but reads `interruption.name` in its example. The guard uses the item's `call_id` property (0.26.2).
- The LangGraph page does not say explicitly that a tool re-runs on resume. The guard does not depend on it: a re-run asks Leeway the same parked call under the same key.
- The documented `when` predicate exists in langchain 1.5.2, but it is synchronous (see above).
- The Pydantic AI page does not say in so many words that an approved tool runs again from the top. The installed source (and the tests) show it does, with `ctx.tool_call_approved=True` and the same `tool_call_id`.
- The CrewAI docs do not mention the tool call id. The source shows that native tool calls carry one (from the model), but the executor calls the tool with the arguments only, and the hook context has no id either.
- `tools_requiring_approval` appears in the source (an experimental conversational `Agent` field), not in the pages read.

## Tests

From a checkout of the repository, in `python/leeway-guard`:

```bash
pip install -e ".[test,openai-agents,langchain,test-pydantic-ai]"
pytest
# CrewAI in its own environment (it needs openai<3):
pip install -e ".[test-crewai]" && pytest
```

The source distribution carries the same tests. A test file whose framework is not installed is skipped.

All offline:

- a fake Leeway MCP server process ([`tests/fake_leeway.py`](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/python/leeway-guard/tests/fake_leeway.py), JSON-RPC over stdio, standard library only) covers: allowed, refused, parked → approved → done once, denied, a timeout → asked again under the same key → the recorded outcome (also after a restart with a `FileStore`), a new tool call = a new key, a server before 1.0.1.
- the bindings run inside the real Agents SDK `Runner`, a real `create_agent` graph, a real Pydantic AI `Agent` (`FunctionModel`) and a real CrewAI `Crew` (a scripted `BaseLLM`: native tool calls and the text loop, `kickoff_async` and `akickoff`). For Pydantic AI and CrewAI they cover: allowed, parked → approved → paid once, parked → denied, refused, outcome unknown → the same key, a reused tool call id with other arguments refused, and a partial batch.
- with Node and the repository's `server/node_modules`, the guard also runs against this repository's real server with the chain stub (nothing leaves the machine) and the Streamable HTTP server.
- [`tests/vectors/idempotency-keys.json`](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/python/leeway-guard/tests/vectors/idempotency-keys.json) holds the cross-language key vectors. [`server/scripts/python-guard-vectors.mjs`](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/server/scripts/python-guard-vectors.mjs) writes them from the JS adapters. [`server/test/python-guard.js`](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/server/test/python-guard.js) (in `npm test`) checks them in JS and runs this suite when a Python with `mcp` and `pytest` is available (`LEEWAY_PYTHON_GUARD=<python>`).

## Links

- Source: <https://github.com/Leeway-mcp/Leeway-mcp/tree/main/python/leeway-guard>
- Examples: [examples/adapters/python](https://github.com/Leeway-mcp/Leeway-mcp/tree/main/examples/adapters/python) (OpenAI Agents SDK, LangChain, Pydantic AI, CrewAI)
- Tutorials: [5 minutes: guard your Python agent](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/python.md), [Pydantic AI](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/pydantic-ai.md), [CrewAI](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/crewai.md)
- Changelog: [CHANGELOG.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/CHANGELOG.md). Security reports: [SECURITY.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/SECURITY.md)
- Maintainers: how this package is published to PyPI, [docs/PYPI.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/PYPI.md)
