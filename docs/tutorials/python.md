# Python (OpenAI Agents SDK or LangChain): guard your agent in 5 minutes

**Goal:** run a Python agent on Leeway's MCP server and see Leeway's "parked for the owner" arrive in the framework's own human-in-the-loop: an OpenAI Agents SDK **interruption**, or a LangGraph **interrupt**. Approving it in the app never approves the spend: only the owner's approval in Leeway does.

The guard is the `leeway-guard` package (preview, not on PyPI yet): the examples' `requirements.txt` installs it from this repository (`python/leeway-guard/`), and it does over MCP what `leeway-mcp/adapters` does in JS; `leeway_mcp.py` in each folder only sets up the demo. Runnable examples: [`examples/adapters/python/`](../../examples/adapters/python/). Reference: [ADAPTERS.md, Python](../ADAPTERS.md#python-leeway-guard-preview), [the package README](../../python/leeway-guard/README.md).

## Prerequisites

- Python 3.10+ (OpenAI Agents SDK) or 3.11+ (LangChain), Node.js 22 on `PATH` (the examples start Leeway's MCP server), git. No API key: a scripted model asks for the calls; set `OPENAI_API_KEY` to use a real model.
- Testnet only: with `--spend`, Leeway signs with a private key made for this run (it owns nothing), on Base Sepolia only (`LEEWAY_EXECUTION_CHAINS=base-sepolia`), against a local x402 merchant on 127.0.0.1. The read-only run needs no network; `--spend` reads Base Sepolia.
- Pick one folder: `openai-agents` or `langchain`. The commands are the same.

## Steps

**1. Get the example.**

```bash
git clone https://github.com/Leeway-mcp/Leeway-mcp.git
cd Leeway-mcp/server && npm ci
cd ../examples/adapters/python/openai-agents     # or: langchain
python -m venv .venv
. .venv/bin/activate                             # Windows PowerShell: .venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

Inside the repository the examples start this checkout's `server/src/index.js`; elsewhere they run `npx -y leeway-mcp@1.1.0`, the release `leeway-guard` pins (set `LEEWAY_MCP_COMMAND` to choose). State goes to a new temp folder, never `~/.leeway-mcp`.

**2. Read-only first.** Leeway runs with `LEEWAY_EXECUTION=off`: the signing tools are not offered, and the agent asks `policy_check` about a $60 and a $0.80 payment (demo limits: $0.50 per transaction, $50 hard cap):

```bash
python agent.py
```

```text tutorial-expect id=python-openai-agents
36 Leeway tools; the agent gets 6: check_address, policy_check, x402_quote, my_budget, approval_status, list_approvals
(read-only: the signing tools send_transaction, execute_swap, x402_pay, revoke_allowance, revoke_onchain_permission are not offered; --spend offers them)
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

OpenAI Agents SDK:

```text tutorial-expect id=python-openai-agents-spend
-> x402_pay {"url": "http://127.0.0.1:…/dataset"}
<- Leeway
{
  "status": "refused_by_leeway",
  "tool": "x402_pay",
  "reason": "policy denied: exceeds hard cap of $50",
-> x402_pay {"url": "http://127.0.0.1:…/report"}
Agents SDK interruption: x402_pay {"url": "http://127.0.0.1:…/report"}
  Leeway parked x402_pay for the owner's approval (approval 5C3E5A8275F0E28A): above per-transaction limit of $0.5. …
  … agent.py approve "…" 5C3E5A8275F0E28A
<- Leeway
{
  "status": "pending_owner_approval",
  "tool": "x402_pay",
  "approval_id": "5C3E5A8275F0E28A",
  "reason": "above per-transaction limit of $0.5",
  "owner_decision": "the owner has not approved yet",
  "note": "Still waiting for the wallet owner. Nothing was signed or sent. Only the owner can approve it (Telegram, a decision link, or the Leeway CLI); you cannot. Do not retry it with other parameters to get around the limit."
}
```

LangChain (the same payments, through a LangGraph interrupt):

```text tutorial-expect id=python-langchain-spend
-> x402_pay {"url": "http://127.0.0.1:…/report"}
LangGraph interrupt: x402_pay {"url": "http://127.0.0.1:…/report"}
  Leeway parked x402_pay for the owner's approval (approval B22A638339278806): above per-transaction limit of $0.5. Approving here does not approve the spend: it lets the agent retry once the owner has approved in Leeway.
<- Leeway
{
  "status": "pending_owner_approval",
  "tool": "x402_pay",
  "approval_id": "B22A638339278806",
  "reason": "above per-transaction limit of $0.5",
  "owner_decision": "the owner has not approved yet",
```

The $60 payment is refused (above the hard cap). The $0.80 one is parked, and the framework's approval flow shows it; the app approves, the tool looks again, and Leeway answers that the owner has not approved yet.

**4. The mapping** (from `agent.py`, OpenAI Agents SDK): a signing tool's `needs_approval` sends the call to Leeway and is `True` only when Leeway parked it; `state.approve(item)` makes the tool look again, and the guard sends the call with its `approval_id` only once the owner approved.

```python
async def needs_approval(_ctx, params, call_id, _name=name) -> bool:
    return (await guard.run(_name, params, call_id))["status"] == "parked"

FunctionTool(name=name, description=t.description, params_json_schema=L.model_schema(t.inputSchema),
             on_invoke_tool=on_invoke, strict_json_schema=False,
             needs_approval=needs_approval if name in L.SIGNING_TOOLS else False)
```

In LangChain, the tool raises `interrupt()` when Leeway parks the call, and `Command(resume=...)` makes it look again.

**5. Approve as the owner.** Run it so it waits, and approve from a second terminal with the command it prints (Leeway's own `approve`, against the demo's state folder):

```bash
python agent.py --spend --wait
# terminal 2, in the same folder and venv:
python agent.py approve "<state folder>" <approval_id>
```

Terminal 1 (after the output of step 3):

```text tutorial-expect id=python-openai-agents-wait
Waiting up to 15 minutes for the owner. In another terminal, in this folder:
  … agent.py approve "…" 1F09341FD55C0EF0
Leeway says approval 1F09341FD55C0EF0 is approved.
-> x402_pay {"url": "http://127.0.0.1:…/dataset"}
<- Leeway
{
  "status": "refused_by_leeway",
-> x402_pay {"url": "http://127.0.0.1:…/report"}
<- Leeway
{
  "status": "paid",
  "http_status": 200,
  "protocol": "x402",
  "scheme": "exact",
  "amount_usd": 0.8,
  "charged_usd": 0.8,
  "network": "base-sepolia",
  "pay_to": "0x000000000000000000000000000000000000dEaD",
  "approved_by": "1F09341FD55C0EF0",
```

Terminal 2:

```text tutorial-expect id=python-openai-agents-wait
1F09341FD55C0EF0 approved: Pay $0.8 USDC to 127.0.0.1 for http://127.0.0.1:…/report (use by … UTC)
```

The agent asks again with the same call; this time the owner has approved, so the guard sends it with the approval id and Leeway signs a 0.80 USDC payment authorization on Base Sepolia. The local merchant only echoes a receipt: it settles nothing, and the throwaway key holds nothing. The LangChain example does the same; its terminal 1 ends with:

```text tutorial-expect id=python-langchain-wait
Leeway says approval 087168EF54B413A7 is approved.
-> x402_pay {"url": "http://127.0.0.1:…/report"}
<- Leeway
{
  "status": "paid",
  "approved_by": "087168EF54B413A7",
Agent: Done: see Leeway's answers above.
```

## What just happened

The framework's tools were Leeway's MCP tools, routed through the `leeway-guard` package. Every payment went to Leeway first: refused above the hard cap, parked above the per-transaction limit, and the parked one surfaced in the framework's own approval flow. Approving in the app never paid anything; only the owner's approval in Leeway lets the same call through, once, with an idempotency key so a retried tool call never pays twice.

## Next

- How the guard works (idempotency keys, fail closed, what the model cannot attach): [`examples/adapters/python/README.md`](../../examples/adapters/python/README.md).
- The same mapping in JS, with the adapters package: [OpenAI Agents SDK (JS)](openai-agents-js.md), [LangChain.js](langchain-js.md).
- Named rules on top of the limits: [a policy file in 5 minutes](policy-file.md).
- All tutorials: [index](README.md).
