"""A Pydantic AI agent with Leeway in front of its wallet (Base Sepolia testnet).

    npm start                          live Base Sepolia reads (USDC contract, reputation); payments go to the local stub
    npm run offline                    no network at all (what `npm test` runs)
    python agent.py --approve          approve the parked payment as the owner without asking (the demo's shortcut)
    python agent.py --model openai:gpt-4.1-mini   your model instead of the scripted one (pydantic-ai-slim[openai], OPENAI_API_KEY)

What happens: the owner starts one budget session for the local merchant; the agent buys three small items (the session
covers them: no prompt) and one larger report (above the session's per-payment cap: Leeway parks it, and Pydantic AI
ends the run with a deferred tool call); the owner approves it in Leeway; the run resumes and the payment goes through;
the owner verifies the ledger. Every decision is Leeway's. The scripted model only asks for the purchases.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys

if sys.version_info < (3, 11):
    sys.exit("This template needs Python 3.11 or later (Pydantic AI).")
os.environ.setdefault("PYDANTIC_AI_NO_BANNER", "1")
try:
    from pydantic_ai import Agent, DeferredToolRequests, DeferredToolResults, ToolDenied
    from pydantic_ai.messages import ModelResponse, RetryPromptPart, TextPart, ToolCallPart, ToolReturnPart
    from pydantic_ai.models.function import AgentInfo, FunctionModel

    from leeway_guard.pydantic_ai import leeway_approvals, leeway_pydantic_ai_tools
except ImportError as e:  # pragma: no cover - a setup problem, not a test case
    sys.exit(f"{e.name or e} is not installed: see requirements.txt (leeway-guard first, until it is on PyPI), then `python -m pip install -r requirements.txt`.")

from leeway_setup import approve_command, assert_chain, owner, prepare_state, start_leeway
from merchant import ITEMS, start_merchant

SESSION = {"budget": "0.50", "per_payment": "0.10", "hours": "1", "max_payments": "5"}
TOOLS = ["x402_pay", "my_budget", "list_sessions"]  # the agent's tools: nothing else of Leeway's is offered to it
INSTRUCTIONS = ("You buy data for the owner with x402_pay. Leeway checks every payment. If Leeway refuses one, say why and stop. "
                "If it is parked for the owner, say so: only the owner can approve it, you cannot. Never retry with other parameters to get around a limit.")


def say(who: str, text: str) -> None:
    print(f"{who:<6} {text}", flush=True)


def heading(n: int, text: str) -> None:
    print(f"\n{n}  {text}", flush=True)


def scripted_model(base: str) -> FunctionModel:
    """Without an API key: asks for the four purchases one per turn (counting the tool results so far), then summarises."""
    paths = ["/forecast", "/tides", "/air", "/report"]

    async def fn(messages: list, info: AgentInfo) -> ModelResponse:  # noqa: ARG001
        n = sum(1 for m in messages for p in getattr(m, "parts", []) if isinstance(p, (ToolReturnPart, RetryPromptPart)))
        if n < len(paths):
            return ModelResponse(parts=[ToolCallPart("x402_pay", {"url": f"{base}{paths[n]}"}, tool_call_id=f"call-{n + 1}")])
        return ModelResponse(parts=[TextPart("(scripted model) Done: forecast, tides, air quality and the report.")])

    return FunctionModel(fn)


def show(result) -> None:
    for m in result.new_messages():
        for p in getattr(m, "parts", []):
            if isinstance(p, ToolCallPart):
                args = p.args if isinstance(p.args, dict) else json.loads(p.args or "{}")
                say("agent", f"{p.tool_name} {args.get('url', '')}")
            elif isinstance(p, ToolReturnPart):
                say("leeway", f"{p.tool_name} result:")
                print(p.content if isinstance(p.content, str) else json.dumps(p.content, indent=2))
            elif isinstance(p, RetryPromptPart) and p.tool_name:
                say("leeway", f"{p.tool_name} refused: {p.content}")


async def owner_decides(guard, state: str, approval_id: str, *, auto: bool, interactive: bool) -> None:
    if auto or interactive:
        verb = "approve"
        if not auto:
            answer = (await asyncio.to_thread(input, f"owner  Approve {approval_id} as the owner (runs leeway-mcp approve {approval_id})? [y/N] ")).strip().lower()
            verb = "approve" if answer in ("y", "yes") else "deny"
        say("owner", f"leeway-mcp {verb} {approval_id}")
        print(owner(state, [verb, approval_id])[1])
    else:
        print(f"Waiting for the owner. In another terminal, in this folder:\n  {approve_command(state, approval_id)}")
        st = await guard.wait_for_approval(approval_id, timeout=15 * 60)
        say("leeway", f"approval {approval_id} is {st}")


async def main() -> int:
    argv = sys.argv[1:]
    offline, auto = "--offline" in argv, "--approve" in argv
    model_name = argv[argv.index("--model") + 1] if "--model" in argv and argv.index("--model") + 1 < len(argv) else None
    interactive = sys.stdin.isatty() and sys.stdout.isatty() and "--no-prompt" not in argv
    assert_chain()  # testnet check before anything starts
    merchant = start_merchant()
    state = prepare_state()
    code = 1
    try:
        print(f"Leeway Pydantic AI agent (testnet: Base Sepolia{', offline' if offline else ''})")
        say("demo", f"merchant stub {merchant.url} (loopback only, Base Sepolia USDC terms, settles nothing)")
        say("demo", f"state folder {state} (ledger, approvals, the throwaway wallet)")
        async with start_leeway(state, offline=offline) as guard:
            heading(1, "The owner starts one budget session for the merchant")
            start = ["session", "start", "--budget", SESSION["budget"], "--per-payment", SESSION["per_payment"], "--merchant", merchant.host, "--hours", SESSION["hours"], "--max-payments", SESSION["max_payments"]]
            say("owner", "leeway-mcp " + " ".join(start))
            rc, out = owner(state, start)
            print(out)
            if rc != 0:
                raise RuntimeError("the session did not start")

            heading(2, "The agent buys data (Pydantic AI; Leeway decides every payment)")
            agent = Agent(model_name or scripted_model(merchant.url), tools=await leeway_pydantic_ai_tools(guard, names=TOOLS), output_type=[str, DeferredToolRequests], instructions=INSTRUCTIONS)
            prices = ", ".join(f"{p} ${usd}" for p, (usd, _) in ITEMS.items())
            task = f"Buy today's forecast ({merchant.url}/forecast), tides ({merchant.url}/tides) and air quality ({merchant.url}/air), then the premium report ({merchant.url}/report). Prices: {prices}."
            result = await agent.run(task)
            show(result)
            rounds = 0
            while isinstance(result.output, DeferredToolRequests) and rounds < 4:
                rounds += 1
                out = result.output
                heading(3, "Leeway parked a payment: Pydantic AI deferred the tool call, the owner decides in Leeway")
                mine = leeway_approvals(out)
                for a in mine:
                    say("sdk", f"deferred {a.tool} ({a.tool_call_id}): {a.prompt}")
                    await owner_decides(guard, state, a.approval_id, auto=auto, interactive=interactive)
                # resuming with True never approves a spend: the tool asks Leeway again, which pays only after the owner approved
                results = DeferredToolResults(approvals={a.tool_call_id: True for a in mine})
                for call in out.approvals:  # deferred calls that are not Leeway's: never approved here
                    results.approvals.setdefault(call.tool_call_id, ToolDenied("this tool needs the app's own approval"))
                result = await agent.run(message_history=result.all_messages(), deferred_tool_results=results)
                show(result)
            say("agent", str(result.output))

            heading(4, "The owner checks the session and the ledger")
            say("owner", "leeway-mcp session list")
            print(owner(state, ["session", "list"])[1])
            say("owner", "leeway-mcp ledger verify")
            rc, out = owner(state, ["ledger", "verify"])
            print(out)
            paid = ", ".join(f"{p['path']} ${p['amount']}" for p in merchant.paid) or "none"
            say("demo", f"the merchant stub received {len(merchant.paid)} paid request(s): {paid}")
            say("demo", f"the state folder stays for you to look at: {state} (delete it when done)")
            code = 0 if rc == 0 else 1
    except Exception as e:  # noqa: BLE001 - the demo prints what went wrong and exits 1
        print(f"pydantic-ai agent: {e}", file=sys.stderr)
    finally:
        merchant.close()
    return code


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
