# 5 minutes: guard your Pydantic AI agent

**Goal:** run a Pydantic AI agent on Leeway's MCP server and see Leeway's "parked for the owner" arrive as Pydantic AI's own human-in-the-loop: a **deferred tool call** (`ApprovalRequired` → `DeferredToolRequests`). A payment Leeway refuses comes back as a **tool error the model sees** (`ToolFailed`). Approving the deferred call in the app never approves the spend: only the owner's approval in Leeway does.

The guard is the `leeway-guard` package (preview, not on PyPI yet), `leeway_guard.pydantic_ai`; it is installed from a checkout of this repository at the release tag (the example's `requirements.txt` points at the checkout's `python/leeway-guard`). Runnable example: [`examples/adapters/python/pydantic-ai/`](../../examples/adapters/python/pydantic-ai/). Reference: [ADAPTERS.md, Python](../ADAPTERS.md#python-leeway-guard-preview), [the package README](../../python/leeway-guard/README.md#pydantic-ai).

## Prerequisites

- Python 3.11+ (Pydantic AI needs it), Node.js 22 on `PATH` (the example starts Leeway's MCP server), git. No API key: a scripted `FunctionModel` asks for the calls; set `OPENAI_API_KEY` to use a real model.
- Testnet only: with `--spend`, Leeway signs with a private key made for this run (it owns nothing), on Base Sepolia only, against a local x402 merchant on 127.0.0.1. The read-only run needs no network; `--spend` reads Base Sepolia.
- Since 1.4.0 Leeway sends x402 requests to public https merchants only. To reach the local merchant (plain http on 127.0.0.1), `--spend` starts Leeway with `LEEWAY_X402_ALLOW_LOOPBACK=on`, a local-testing flag that is read from the environment only. Never set it in a real setup.

## Steps

**1. Get the example.**

```bash
git clone --branch v1.4.0 https://github.com/Leeway-mcp/Leeway-mcp.git
cd Leeway-mcp/server && npm ci
cd ../examples/adapters/python/pydantic-ai
python -m venv .venv
. .venv/bin/activate                             # Windows PowerShell: .venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

Inside the repository the example starts this checkout's `server/src/index.js`; elsewhere it runs the `leeway-mcp` release the package pins (set `LEEWAY_MCP_COMMAND` to choose). State goes to a new temp folder, never `~/.leeway-mcp`.

**2. Read-only first.** Leeway runs with `LEEWAY_EXECUTION=off`: the signing tools are not offered, and the agent asks `policy_check` about a $60 and a $0.80 payment (demo limits: $0.50 per transaction, $50 hard cap):

```bash
python agent.py
```

```text tutorial-expect id=python-pydantic-ai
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

```text tutorial-expect id=python-pydantic-ai-spend
-> x402_pay {"url": "http://127.0.0.1:…/dataset"}
<- Leeway (a tool error the model sees)
{
  "status": "refused_by_leeway",
  "tool": "x402_pay",
  "reason": "policy denied: exceeds hard cap of $50",
-> x402_pay {"url": "http://127.0.0.1:…/report"}
Pydantic AI deferred tool call: x402_pay {"url": "http://127.0.0.1:…/report"}
  Leeway parked x402_pay for the owner's approval (approval F6DBF4E98378885D): above per-transaction limit of $0.5. …
  … agent.py approve "…" F6DBF4E98378885D
<- Leeway
{
  "status": "pending_owner_approval",
  "tool": "x402_pay",
  "approval_id": "F6DBF4E98378885D",
  "reason": "above per-transaction limit of $0.5",
  "owner_decision": "the owner has not approved yet",
```

The $60 payment is refused: the tool raised `ToolFailed`, so the model sees a failed tool result and is not asked to retry. The $0.80 one is parked: the tool raised `ApprovalRequired` with Leeway's approval id in its metadata, and the run ended with `DeferredToolRequests`. The app approved the deferred call, the tool ran again (same tool call id, so the same idempotency key), and Leeway answered that the owner has not approved yet.

**4. The mapping** (from `agent.py`):

```python
agent = Agent(model, tools=await leeway_pydantic_ai_tools(guard), output_type=[str, DeferredToolRequests])
result = await agent.run(task)
while isinstance(result.output, DeferredToolRequests):
    out = result.output
    for a in leeway_approvals(out):
        print(a.prompt)                       # Leeway's approval id and reason
    # "look again" for Leeway's parked calls only
    results = DeferredToolResults(approvals={a.tool_call_id: True for a in leeway_approvals(out)})
    for call in out.approvals:                # any other deferred call: your own tool, never approved here
        results.approvals.setdefault(call.tool_call_id, ToolDenied("this tool needs the app's own approval"))
    result = await agent.run(message_history=result.all_messages(), deferred_tool_results=results)
```

Approve only the calls `leeway_approvals()` returns. Any other deferred call belongs to your own tools (`requires_approval=True`, your own `ApprovalRequired`) and waits for your own human. `build_results(approve_all=True)` would approve it too and run it with no human at all, and `leeway_approvals()` does not list it. So the loop denies it here; in your app, send it to your own approval flow.

To resume in another process (the agent restarted between the deferral and the resume), give the guard a persistent store: `LeewayGuard.connect(store=FileStore(path))`. With the default in-memory store the approved call stays waiting even after the owner approved: nothing is sent, but it does not complete.

`ToolDenied(...)` (or `False`) instead drops the call: Pydantic AI does not run the tool, and the parked request stays open in Leeway until it expires. `ToolApproved(override_args=...)` is refused: other arguments under the same tool call id are a different call ("tool call id reused with other arguments; nothing was sent").

**5. Approve as the owner.** Run it so it waits, and approve from a second terminal with the command it prints (Leeway's own `approve`, against the demo's state folder):

```bash
python agent.py --spend --wait
# terminal 2, in the same folder and venv:
python agent.py approve "<state folder>" <approval_id>
```

Terminal 1 (after the output of step 3):

```text tutorial-expect id=python-pydantic-ai-wait
Waiting up to 15 minutes for the owner. In another terminal, in this folder:
  … agent.py approve "…" F1380F552FA85179
Leeway says approval F1380F552FA85179 is approved.
-> x402_pay {"url": "http://127.0.0.1:…/report"}
<- Leeway
{
  "status": "paid",
  "http_status": 200,
  "protocol": "x402",
  "amount_usd": 0.8,
  "network": "base-sepolia",
  "approved_by": "F1380F552FA85179",
Agent: Done: see Leeway's answers above.
```

Terminal 2:

```text tutorial-expect id=python-pydantic-ai-wait
F1380F552FA85179 approved: Pay $0.8 USDC to 127.0.0.1 for http://127.0.0.1:…/report (use by … UTC)
```

The model asked again; the guard found the parked call, saw that the owner approved it, and sent it once with the approval id. Leeway signed a 0.80 USDC payment authorization on Base Sepolia that the local merchant only echoes back: it settles nothing, and the throwaway key holds nothing.

## What just happened

The agent's tools were Leeway's MCP tools, routed through `leeway-guard`. Every payment went to Leeway first: refused above the hard cap (a `ToolFailed` the model saw), parked above the per-transaction limit (Pydantic AI's deferred tool call). Approving the deferred call never paid anything; only the owner's approval in Leeway let the same call through, once, with an idempotency key, so a tool call that runs again never pays twice. After an "outcome unknown" (a timeout), the same tool call asked again goes to Leeway under the same key and gets Leeway's recorded outcome.

## The same as a project: `leeway-mcp new pydantic-ai`

From 1.4.0, `npx leeway-mcp new pydantic-ai my-agent` writes this flow as a project you can keep: a Pydantic AI agent with a scripted model (no API key), a local x402 merchant stub on 127.0.0.1, a budget session the owner starts with Leeway's CLI, and a premium report that Leeway parks and Pydantic AI hands back as a deferred tool call. Signing is on Base Sepolia only: `settings.py` holds `CHAIN` and `ALLOW_MAINNET` (`False`), and a chain that is not a testnet is refused before anything starts. Each run makes a throwaway wallet in its own state folder; your `~/.leeway-mcp` is never read or written.

```bash
npx leeway-mcp new pydantic-ai my-agent
cd my-agent
npm install                                  # the project's pinned leeway-mcp
git clone --branch v1.4.0 https://github.com/Leeway-mcp/Leeway-mcp     # leeway-guard is not on PyPI yet:
pip install "./Leeway-mcp/python/leeway-guard[pydantic-ai]"             # install it from the release tag first,
pip install -r requirements.txt              # then the rest (Python 3.11+, a venv is best)
npm run offline                              # no network at all; npm start reads Base Sepolia
```

`new` prints these steps with the tag of the version you ran it with.

`npm test` runs the project's pytest suite (the testnet check, the environment the Leeway processes get, the stub, and the offline run end to end). The project's README lists every file and its safety rules.

### Before mainnet

The project is a testnet starter, not a production setup. Before it moves real money:

1. Set an owner key (`npx leeway-mcp owner-key init`, in your own terminal) and put what `npx leeway-mcp owner-key show` prints in `OWNER_PUBKEY` in `settings.py`. The demo's opt-out from the owner-key rule (`LEEWAY_UNKEYED_OWNER=agent-can-approve`, `owner_key_settings` in `leeway_setup.py`) is set for testnets only: a mainnet `CHAIN` without a valid `OWNER_PUBKEY` is refused before anything starts, and with it every owner step asks for your passphrase.
2. Replace the per-run throwaway key with your own setup (a funded key with small limits, or a signer: [SIGNERS.md](../SIGNERS.md)) and a state folder that lasts.
3. Remove `LEEWAY_SESSION_HTTP_LOOPBACK` from `leeway_setup.py` and the stub from the task. (`LEEWAY_X402_ALLOW_LOOPBACK=on`, which lets Leeway reach the stub on 127.0.0.1, is set for testnets only, in `server_env`.)
4. Only then set `CHAIN` to the mainnet and `ALLOW_MAINNET = True` in `settings.py`.

Read the [threat model](../THREAT_MODEL.md) first.

## Next

- The same in CrewAI, which has no tool-call interrupt: [5 minutes: guard your CrewAI crew](crewai.md).
- OpenAI Agents SDK and LangChain in Python: [Python tutorial](python.md).
- How the guard works (idempotency keys, fail closed, what the model cannot attach): [the package README](../../python/leeway-guard/README.md).
- All tutorials: [index](README.md).
