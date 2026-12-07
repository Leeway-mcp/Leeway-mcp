# leeway-guard

Leeway's framework guard for Python agents. It routes an agent's tool calls through a [Leeway](https://github.com/Leeway-mcp/Leeway-mcp) MCP server and maps Leeway's "parked for the owner" to the framework's own human-in-the-loop flow: an **OpenAI Agents SDK** interruption or a **LangChain / LangGraph** `interrupt()`. It is the Python counterpart of the JS adapters in `leeway-mcp/adapters` ([docs/ADAPTERS.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/ADAPTERS.md)).

- **It only routes.** Policy, simulation, approvals and the ledger stay in Leeway. The guard sends the call and reads the answer.
- **A framework's approval never approves a spend.** When your app approves an interruption, the guard asks Leeway's `approval_status` (read-only). It sends the same call with the approval id only once the **owner** approved it in Leeway. Until then the model is told the call is still waiting.
- **Idempotency keys that match the JS adapters.** Every signing call carries `idempotency_key`, derived from the tool, its canonical arguments and the framework's tool call id, byte for byte the same as JS `idempotencyKeyFor`. Shared test vectors keep it that way. Leeway (1.0.1+) records the outcome under the key, so the same tool call asked again never spends twice. That holds after a timeout, from a restarted process, or from the other language.
- **Fail closed.** An answer the guard cannot read is a refusal. A signing call that was sent and then lost (a timeout, a broken connection) is `failed` with `unknown=True`. The guard then asks Leeway again under the **same key** and reports Leeway's recorded outcome.
- **One runtime dependency:** the official [`mcp`](https://pypi.org/project/mcp/) SDK (1.30+ or 2.x). The framework integrations are optional extras.

Status: preview (0.1.0). Python 3.10+. MIT.

## Install

From source today (not on PyPI yet):

```bash
git clone https://github.com/Leeway-mcp/Leeway-mcp
pip install ./Leeway-mcp/python/leeway-guard                    # core
pip install "./Leeway-mcp/python/leeway-guard[openai-agents]"   # + the OpenAI Agents SDK
pip install "./Leeway-mcp/python/leeway-guard[langchain]"       # + LangChain / LangGraph
```

Once published: `pip install leeway-guard`, `pip install "leeway-guard[openai-agents]"`, `pip install "leeway-guard[langchain]"`.

Node 18+ must be on `PATH` for the default stdio server. By default the guard starts `npx -y leeway-mcp@1.0.2`, the release this package is tested with.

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

## Documentation used (read 2026-12-07)

| Topic | Source | Version |
|---|---|---|
| MCP Python SDK: `ClientSession`, `stdio_client`, `streamable_http_client`; v2 renames (snake_case attributes, float timeouts, `streamablehttp_client` removed) | <https://pypi.org/project/mcp/>, <https://py.sdk.modelcontextprotocol.io/migration/> | mcp 2.3.0 (2026-10-02); 1.30.0 also tested |
| Agents SDK human in the loop: `needs_approval` callable `(ctx, params, call_id)`, `result.interruptions`, `to_state()`, `approve` / `reject`, `Runner.run(agent, state)` | <https://openai.github.io/openai-agents-python/human_in_the_loop/>, <https://pypi.org/project/openai-agents/> | openai-agents 0.26.2 (2026-12-01) |
| LangGraph interrupts: `interrupt()`, `Command(resume=...)`, checkpointer and `thread_id`, the node re-runs from the top on resume | <https://docs.langchain.com/oss/python/langgraph/interrupts>, <https://pypi.org/project/langgraph/> | langgraph 1.2.25 (2026-12-01) |
| LangChain tools: `ToolRuntime` (`runtime.tool_call_id`, hidden from the model), JSON-schema `args_schema`; HITL middleware `when` | <https://docs.langchain.com/oss/python/langchain/tools>, <https://docs.langchain.com/oss/python/langchain/human-in-the-loop> | langchain 1.5.2 |

Unclear in those docs, settled by reading the installed source and by the tests:

- The Agents SDK page shows `ToolApprovalItem.tool_name` but reads `interruption.name` in its example. The guard uses the item's `call_id` property (0.26.2).
- The LangGraph page does not say explicitly that a tool re-runs on resume. The guard does not depend on it: a re-run asks Leeway the same parked call under the same key.
- The documented `when` predicate exists in langchain 1.5.2, but it is synchronous (see above).

## Tests

```bash
pip install -e ".[test,openai-agents,langchain]"
pytest
```

All offline:

- a fake Leeway MCP server process (`tests/fake_leeway.py`, JSON-RPC over stdio, standard library only) covers: allowed, refused, parked → approved → done once, denied, a timeout → asked again under the same key → the recorded outcome (also after a restart with a `FileStore`), a new tool call = a new key, a server before 1.0.1.
- the bindings run inside the real Agents SDK `Runner` and a real `create_agent` graph with scripted models.
- with Node and the repository's `server/node_modules`, the guard also runs against this repository's real server with the chain stub (nothing leaves the machine) and the Streamable HTTP server.
- `tests/vectors/idempotency-keys.json` holds the cross-language key vectors. `server/scripts/python-guard-vectors.mjs` writes them from the JS adapters. `server/test/python-guard.js` (in `npm test`) checks them in JS and runs this suite when a Python with `mcp` and `pytest` is available (`LEEWAY_PYTHON_GUARD=<python>`).

## Publishing to PyPI (maintainers)

The owner publishes. Nothing in CI uploads.

1. Bump `version` in `pyproject.toml` and `__version__` in `src/leeway_guard/__init__.py`, and add the CHANGELOG line.
2. Build and check:

   ```bash
   cd python/leeway-guard
   python -m pip install --upgrade build twine
   python -m build                      # dist/leeway_guard-<v>.tar.gz and dist/leeway_guard-<v>-py3-none-any.whl
   python -m twine check dist/*
   ```

3. Optional dry run on TestPyPI: `python -m twine upload --repository testpypi dist/*`, then `pip install -i https://test.pypi.org/simple/ --extra-index-url https://pypi.org/simple/ leeway-guard`.
4. Upload with an API token (create one at <https://pypi.org/manage/account/token/>, scoped to the project after the first upload):

   ```bash
   TWINE_USERNAME=__token__ TWINE_PASSWORD=pypi-... python -m twine upload dist/*
   ```

5. Or use trusted publishing (no long-lived token): on PyPI, add a pending publisher for project `leeway-guard` (owner `Leeway-mcp`, repository `Leeway-mcp`, a workflow such as `pypi-publish.yml`, environment `pypi`). Then a workflow with `permissions: id-token: write` runs `python -m build` and `pypa/gh-action-pypi-publish` (pinned by SHA like the other actions). See <https://docs.pypi.org/trusted-publishers/>.
6. After the upload, change the examples' `requirements.txt` from the local path to `leeway-guard==<v>`, and change "install from source" here to `pip install leeway-guard`.
