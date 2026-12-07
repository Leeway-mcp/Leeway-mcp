# Leeway in Python agents

Four runnable examples, one per framework, that connect to Leeway's MCP server over stdio and map Leeway's "parked for the owner" to the framework's own human-in-the-loop. The guard is the **[`leeway-guard`](../../../python/leeway-guard/) package** (Python counterpart of `leeway-mcp/adapters`). Each folder's `leeway_mcp.py` (the same file in every folder) holds only the demo around it: the demo Leeway settings, the local x402 merchant, the owner's CLI.

| Folder | Framework | Mapping (from `leeway-guard`) |
|---|---|---|
| [`openai-agents/`](openai-agents/) | OpenAI Agents SDK (Python) 0.26.2 | `leeway_function_tools`: `needs_approval` asks Leeway → `result.interruptions` → `state.approve()` looks again |
| [`langchain/`](langchain/) | LangChain (Python) 1.5.2 | `leeway_langchain_tools`: the tool raises `interrupt()` when Leeway parks → `__interrupt__` → `Command(resume=…)` looks again |
| [`pydantic-ai/`](pydantic-ai/) | Pydantic AI 2.79.0 (`pydantic-ai-slim`) | `leeway_pydantic_ai_tools`: the tool raises `ApprovalRequired` when Leeway parks → `DeferredToolRequests` → `DeferredToolResults` looks again; a refusal is a `ToolFailed` |
| [`crewai/`](crewai/) | CrewAI 1.15.50 | `leeway_crewai_tools`: no tool-call interrupt in CrewAI, so a parked call returns `pending_owner_approval`; after the owner approves, the next kickoff sends it once; a refusal is a `ToolFailure` |

What they all do:

1. **Read-only by default** (`LEEWAY_EXECUTION=off`). The signing tools are not offered. The agent checks two payments with `policy_check`: one above the demo's hard cap (`deny`) and one above its per-transaction limit (`needs_approval`). No network needed.
2. **`--spend`**: execution is turned on for a private key made for this run (it owns nothing, Base Sepolia only), and a local x402 v2 merchant starts on 127.0.0.1. The agent pays with `x402_pay`. The payment above the hard cap is **refused**. The one above the per-transaction limit is **parked** and surfaces in the framework's approval flow (CrewAI: a `pending_owner_approval` result, listed after the run). The app approves, and the spend is still held, because only the owner's approval in Leeway lets it out. Needs network for Base Sepolia reads (the USDC contract's EIP-712 domain, pay-to reputation).
3. **`--spend --wait`**: the example prints the owner's command (`python agent.py approve <state folder> <approval id>`, Leeway's own CLI against the demo's state). It polls `approval_status` for up to 15 minutes, then runs the agent again. The guard resumes the parked call with the approval id. Leeway signs a USDC authorization that the local merchant only echoes back: it settles nothing, and the key holds nothing.

Without `OPENAI_API_KEY`, a scripted model asks for the two payments in order (it shows the mapping, not intelligence). With it, the real model runs (`OPENAI_MODEL`, default `gpt-4.1-mini`). The OpenAI key is never passed to the Leeway process: only `LEEWAY_*` settings and what a child process needs to start.

## The guard (`leeway-guard`)

See [python/leeway-guard/README.md](../../../python/leeway-guard/README.md). In short:

- It routes every tool call to Leeway and turns the answer into one of four outcomes: `done` (with `tx_hash`), `parked` (with `approval_id`), `refused`, or `failed` (`unknown=True` when a call was sent and no answer came).
- A framework's approval never approves a spend. The guard asks `approval_status` (read-only) and sends the same call with `approval_id` only when the **owner** approved it. A new tool call identical to a parked one waits on the same approval instead of asking the owner again.
- Every signing call carries `idempotency_key`, derived from the tool call id exactly like the JS adapters (shared test vectors). Leeway 1.0.1+ records the outcome under it. A tool body that runs twice for one call (LangGraph re-executes the tool on resume) gets the recorded outcome and never a second spend. After "outcome unknown", the guard asks again under the same key. Against an older server, no key is sent and the guard warns once.
- The model cannot attach ids: `approval_id` and `idempotency_key` are removed from its arguments and from the schemas it sees.

## Run

```bash
cd openai-agents            # or langchain, pydantic-ai, crewai (crewai in its own venv: it needs openai<3)
python -m venv .venv
. .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt   # the pinned framework + leeway-guard from this repository
python agent.py             # read-only
python agent.py --spend     # refused + parked, in the framework's approval flow
python agent.py --spend --wait
```

Which Leeway: `LEEWAY_MCP_COMMAND` (a JSON list such as `["node", "C:/leeway/server/src/index.js"]`, or a command line without quoting). Otherwise this repository's `server/src/index.js` when the example runs inside the repository. Otherwise `npx -y leeway-mcp@1.1.0` (the release `leeway-guard` pins). Node 22 must be on `PATH`. State goes to a new temp folder (`LEEWAY_DEMO_STATE` to choose one), never `~/.leeway-mcp`. Approval channels and tokens your shell may set are cleared for the demo. Python 3.10+ (Agents SDK) / 3.11+ (LangChain, Pydantic AI) / 3.10 to 3.13 (CrewAI).

## Tests

`server/test/python-examples.js` (in `npm test`) checks offline that these files name only tools and parameters the server has, and that the guard is the package. With `LEEWAY_PYTHON_EXAMPLES=<python executable of a venv with the requirements files installed>` it also runs the examples read-only and with `--spend`; a folder can take its own python (`LEEWAY_PYTHON_EXAMPLES_CREWAI`, `LEEWAY_PYTHON_EXAMPLES_PYDANTIC_AI`). The package's own tests: `server/test/python-guard.js` and `python/leeway-guard/tests/`.
