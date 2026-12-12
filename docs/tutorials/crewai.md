# 5 minutes: guard your CrewAI crew

**Goal:** run a CrewAI crew on Leeway's MCP server and see what happens to a payment Leeway refuses (a **`ToolFailure`** the agent sees) and to one Leeway parks for the owner. CrewAI cannot pause a crew in the middle of a tool call and resume it later, so a parked payment comes back as a structured **`pending_owner_approval`** result; the app waits for the owner's decision in Leeway and runs the crew again, and the same call is then sent once, with the owner's approval. Nothing in the crew can approve a spend.

The guard is the `leeway-guard` package (preview, not on PyPI yet), `leeway_guard.crewai`; the example's `requirements.txt` installs it from this repository. Runnable example: [`examples/adapters/python/crewai/`](../../examples/adapters/python/crewai/). Reference: [ADAPTERS.md, Python](../ADAPTERS.md#python-leeway-guard-preview), [the package README](../../python/leeway-guard/README.md#crewai), which explains why there is no interrupt to map to.

## Prerequisites

- Python 3.10 to 3.13, Node.js 22 on `PATH` (the example starts Leeway's MCP server), git. No API key: a scripted LLM asks for the calls; set `OPENAI_API_KEY` to use a real model. Use a venv of its own: CrewAI needs `openai<3`, the OpenAI Agents SDK `openai>=3`.
- Testnet only: with `--spend`, Leeway signs with a private key made for this run (it owns nothing), on Base Sepolia only, against a local x402 merchant on 127.0.0.1. The read-only run needs no network; `--spend` reads Base Sepolia.
- Since 1.4.0 Leeway sends x402 requests to public https merchants only. To reach the local merchant (plain http on 127.0.0.1), `--spend` starts Leeway with `LEEWAY_X402_ALLOW_LOOPBACK=on`, a local-testing flag that is read from the environment only. Never set it in a real setup.
- The example turns off CrewAI's trace upload and telemetry (`CREWAI_TRACING_ENABLED=false`, `CREWAI_DISABLE_TELEMETRY=true`, `OTEL_SDK_DISABLED=true`) unless you set them.

## Steps

**1. Get the example.**

```bash
git clone https://github.com/Leeway-mcp/Leeway-mcp.git
cd Leeway-mcp/server && npm ci
cd ../examples/adapters/python/crewai
python -m venv .venv
. .venv/bin/activate                             # Windows PowerShell: .venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

Inside the repository the example starts this checkout's `server/src/index.js`; elsewhere it runs the `leeway-mcp` release the package pins (set `LEEWAY_MCP_COMMAND` to choose). State goes to a new temp folder, never `~/.leeway-mcp`.

**2. Read-only first.** Leeway runs with `LEEWAY_EXECUTION=off`: the signing tools are not offered, and the agent asks `policy_check` about a $60 and a $0.80 payment (demo limits: $0.50 per transaction, $50 hard cap):

```bash
python agent.py
```

```text tutorial-expect id=python-crewai
36 Leeway tools; the agent gets 6: check_address, policy_check, x402_quote, my_budget, approval_status, list_approvals
-> policy_check {"value_usd": 60, "merchant": "data.example"}
<- Leeway
{
  "decision": "deny",
  "reasons": [
    "exceeds hard cap of $50"
  ],
-> policy_check {"value_usd": 0.8, "merchant": "data.example"}
<- Leeway
{
  "decision": "needs_approval",
  "reasons": [
    "above per-transaction limit of $0.5"
  ],
```

**3. Let it pay, on testnet.** `--spend` turns execution on for the throwaway key and starts the local merchant (`/dataset` asks $60, `/report` asks $0.80). The agent pays with `x402_pay`:

```bash
python agent.py --spend
```

```text tutorial-expect id=python-crewai-spend
-> x402_pay {"url": "http://127.0.0.1:…/dataset"}
<- Leeway (a ToolFailure the agent sees)
{"status": "refused_by_leeway", "tool": "x402_pay", "reason": "policy denied: exceeds hard cap of $50", … (code: refused_by_leeway)
-> x402_pay {"url": "http://127.0.0.1:…/report"}
<- Leeway
{
  "status": "pending_owner_approval",
  "tool": "x402_pay",
  "approval_id": "98C13CD662ADDB1E",
  "reason": "above per-transaction limit of $0.5",
  "next": "CrewAI cannot pause for the owner here: finish your task and report that this payment waits for the owner's approval (give the approval id). Once the owner approved it in Leeway, the same call is sent once."
Still waiting for the owner after the run: x402_pay {"url": "http://127.0.0.1:…/report"}
  Leeway parked x402_pay for the owner's approval (approval 98C13CD662ADDB1E): above per-transaction limit of $0.5. …
  … agent.py approve "…" 98C13CD662ADDB1E
```

The $60 payment is refused: the tool returned CrewAI's `ToolFailure` (code `refused_by_leeway`), which the agent sees and the task records in `tool_failures`. The $0.80 one is parked: the agent got the structured result and finished its task, and after the run `leeway_crewai_parked(guard)` listed the call that waits for the owner.

**4. The mapping** (from `agent.py`):

```python
tools = await leeway_crewai_tools(guard, names=names)
await crew_with(tools).kickoff_async()            # CrewAI runs the tools in a worker thread
for p in leeway_crewai_parked(guard):             # still waiting for the owner
    if await guard.wait_for_approval(p.approval_id, timeout=900) == "approved":
        await crew_with(tools).kickoff_async()    # the same call: sent once, with the owner's approval
```

`leeway_crewai_tools(guard, wait_for_owner=60)` makes a parked tool call poll Leeway for the owner's decision for up to 60 seconds instead, blocking that one call the way CrewAI's own human input blocks; approved in that time, it is paid in the same run.

**5. Approve as the owner.** Run it so it waits, and approve from a second terminal with the command it prints (Leeway's own `approve`, against the demo's state folder):

```bash
python agent.py --spend --wait
# terminal 2, in the same folder and venv:
python agent.py approve "<state folder>" <approval_id>
```

Terminal 1 (after the output of step 3):

```text tutorial-expect id=python-crewai-wait
Leeway says approval 98C13CD662ADDB1E is approved.
-> x402_pay {"url": "http://127.0.0.1:…/dataset"}
<- Leeway (a ToolFailure the agent sees)
-> x402_pay {"url": "http://127.0.0.1:…/report"}
<- Leeway
{
  "status": "paid",
  "http_status": 200,
  "protocol": "x402",
  "amount_usd": 0.8,
  "network": "base-sepolia",
  "approved_by": "98C13CD662ADDB1E",
Agent: Done: see Leeway's answers above.
```

Terminal 2:

```text tutorial-expect id=python-crewai-wait
98C13CD662ADDB1E approved: Pay $0.8 USDC to 127.0.0.1 for http://127.0.0.1:…/report (use by … UTC)
```

The crew ran again. The $60 payment is still refused; the $0.80 call is the same call as the parked one, so it waited on that approval instead of asking the owner again, and the guard sent it once with the approval id. Leeway signed a 0.80 USDC payment authorization on Base Sepolia that the local merchant only echoes back: it settles nothing, and the throwaway key holds nothing.

## What just happened

The crew's tools were Leeway's MCP tools, routed through `leeway-guard`, with CrewAI's tool cache turned off so every call reaches Leeway. Every payment went to Leeway first. Nothing in the crew could approve the parked one: the app only waited for the owner's decision (`approval_status`, read-only) and ran the crew again. CrewAI does not give a tool its call id, so the guard's key for a call is the kickoff's execution id, the current task, the calling agent, the tool and its arguments: the same call asked again by the same agent in one task of one run is answered from the guard's record (marked `"replayed": true`, never paid twice, also after an "outcome unknown"), and another task, another agent or a new run is a new call, except that a call identical to a parked one waits on that approval. Crews kicked off inside one Flow share the Flow's execution id; their tasks keep them apart. A crashed kickoff run again is a new run, so a new call: when a re-run must not pay twice, pass `call_id=` built from a durable job id (see the [leeway-guard README](../../python/leeway-guard/README.md#crewai)).

## Next

- The same in Pydantic AI, which has a native deferred tool call: [5 minutes: guard your Pydantic AI agent](pydantic-ai.md).
- OpenAI Agents SDK and LangChain in Python: [Python tutorial](python.md).
- How the guard works (idempotency keys, fail closed, what the model cannot attach): [the package README](../../python/leeway-guard/README.md).
- All tutorials: [index](README.md).
