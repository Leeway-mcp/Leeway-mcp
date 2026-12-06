# Leeway in Python agents (MCP only)

Two runnable examples, one per framework, that connect to Leeway's MCP server over stdio and map Leeway's "parked for the owner" to the framework's own human-in-the-loop. **No adapter package:** each folder holds a small guard (`leeway_mcp.py`, the same file in both) that does what `leeway-mcp/adapters` does in JS, against the MCP tools alone.

| Folder | Framework | Mapping |
|---|---|---|
| [`openai-agents/`](openai-agents/) | OpenAI Agents SDK (Python) 0.26.2 | `FunctionTool.needs_approval` asks Leeway → `result.interruptions` → `state.approve()` looks again |
| [`langchain/`](langchain/) | LangChain (Python) 1.5.2 (`langchain[mcp]`) | the tool raises `interrupt()` when Leeway parks → `__interrupt__` → `Command(resume=…)` looks again |

What both do:

1. **Read-only by default** (`LEEWAY_EXECUTION=off`). The signing tools are not offered; the agent checks two payments with `policy_check`: $60 (`deny`, above the demo's $50 hard cap) and $0.80 (`needs_approval`, above the $0.50 per-transaction limit). No network needed.
2. **`--spend`**: execution is turned on for a private key made for this run (it owns nothing, Base Sepolia only), a local x402 v2 merchant starts on 127.0.0.1 (`/dataset` $60, `/report` $0.80), and the agent pays with `x402_pay`: the $60 payment is **refused**, the $0.80 one is **parked** and surfaces in the framework's approval flow. The app approves; the spend is still held, because only the owner's approval in Leeway lets it out. Needs network for Base Sepolia reads (the USDC contract's EIP-712 domain, pay-to reputation).
3. **`--spend --wait`**: the example prints the owner's command (`python agent.py approve <state folder> <approval id>`, Leeway's own CLI against the demo's state) and polls `approval_status` for up to 15 minutes, then runs the agent again: the guard sends the same call with the approval id, Leeway signs a 0.80 USDC authorization that the local merchant only echoes back (it settles nothing, the key holds nothing).

Without `OPENAI_API_KEY` a scripted model asks for the two payments in order (it shows the mapping, not intelligence); with it, the real model runs (`OPENAI_MODEL`, default `gpt-4.1-mini`). The OpenAI key is never passed to the Leeway process: only `LEEWAY_*` settings and what a child process needs to start.

## The guard (`leeway_mcp.py`)

- **Routes every tool call to Leeway** and turns the answer into one of four outcomes (`done`, `parked` with the approval id, `refused`, `failed`), with a short JSON for the model that says it cannot approve.
- **A framework's approval never approves a spend.** When the app approves (an Agents SDK `state.approve`, a LangGraph resume), the guard asks `approval_status` (read-only) and sends the same call with `approval_id` only when the **owner** approved it; otherwise the model is told it is still waiting. A new tool call identical to a parked one waits on the same approval instead of asking the owner again.
- **Idempotency key.** Every signing call carries `idempotency_key`, derived from the tool, its canonical arguments and the framework's tool call id. Leeway records the outcome under it (at least 24 hours after the call finished, 7 days with a transaction hash, open while the call is parked; across restarts), so a tool body that runs twice for one call (LangGraph re-executes the tool on resume; the Agents SDK's approval hook and tool are one call) gets the recorded outcome and never a second spend, and a parked call keeps its approval id. Leeway 1.0.1+ only: against an older server the key is ignored and the guard warns (it reads each tool's `inputSchema` and sends `idempotency_key` only where the server lists it, so against an older server it sends none and says once: "this Leeway server is older than 1.0.1; idempotency keys are ignored").
- **The model cannot attach ids.** `approval_id` and `idempotency_key` are removed from the model's arguments and from the schemas it sees (`additionalProperties: false`).
- **Fail closed.** A Leeway error, an unreadable answer or an unreadable approval status is a refusal, never "done". An idempotency refusal (the first call still running or crashed between send and record, a conflicting record, an unreadable record) and a replayed executor error are reported as `failed` / outcome unknown with the check-first wording, never as "nothing was signed or sent". The scripted models use fresh call ids per run, so keys are never reused across runs.

## Run

```bash
cd openai-agents            # or langchain
python -m venv .venv
. .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python agent.py             # read-only
python agent.py --spend     # refused + parked, in the framework's approval flow
python agent.py --spend --wait
```

Which Leeway: `LEEWAY_MCP_COMMAND` (a JSON list such as `["node", "C:/leeway/server/src/index.js"]`, or a command line without quoting), else this repository's `server/src/index.js` when the example runs inside the repository, else `npx -y leeway-mcp@latest`. Node 22 must be on `PATH`. State goes to a new temp folder (`LEEWAY_DEMO_STATE` to choose one), never `~/.leeway-mcp`; approval channels and tokens your shell may set are cleared for the demo. Python 3.10+ (Agents SDK) / 3.11+ (LangChain).

## Tests

`server/test/python-examples.js` (in `npm test`) checks offline that these files name only tools and parameters the server has. With `LEEWAY_PYTHON_EXAMPLES=<python executable of a venv with both requirements files installed>` it also runs both examples read-only and with `--spend`.
