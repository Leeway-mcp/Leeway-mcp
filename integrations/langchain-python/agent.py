"""A LangChain agent that checks before it acts: policy_check, simulate_tx, x402_quote.

    OPENAI_API_KEY=... python agent.py "Can I pay $5 to api.example.com for a dataset?"

Without OPENAI_API_KEY it invokes the guard tools directly (no LLM);
add --simulate to also dry-run a transaction on Base Sepolia (needs network access).
"""
import asyncio
import json
import os
import sys

from langchain.agents import create_agent
from leeway import GUARD_INSTRUCTIONS, leeway_adapter, model_tools, parse_result

DEFAULT_TASK = (
    "I want to pay $5 to api.example.com for a dataset, and send 0.001 ETH on base-sepolia from "
    "0x000000000000000000000000000000000000dEaD to 0x1111111111111111111111111111111111111111. "
    "Check both first; do not execute anything."
)


async def main() -> None:
    words = [a for a in sys.argv[1:] if not a.startswith("--")]
    task = " ".join(words) or DEFAULT_TASK
    async with leeway_adapter() as adapter:
        tools = model_tools(await adapter.list_tools())
        by_name = {t.name: t for t in tools}

        if not os.environ.get("OPENAI_API_KEY"):
            print("OPENAI_API_KEY not set: invoking the guard tools directly, without an LLM.\n")

            async def call(name: str, args: dict) -> None:
                out = parse_result(await by_name[name].ainvoke(args))
                print(f"{name} {json.dumps(args)}\n{json.dumps(out, indent=2)}\n")

            await call("policy_check", {"value_usd": 5, "merchant": "api.example.com"})
            if "--simulate" in sys.argv:
                await call("simulate_tx", {
                    "chain": "base-sepolia",
                    "from": "0x000000000000000000000000000000000000dEaD",
                    "to": "0x1111111111111111111111111111111111111111",
                    "value": "0.001",
                })
            return

        model = "openai:" + os.environ.get("OPENAI_MODEL", "gpt-4.1-mini")
        agent = create_agent(model, tools, system_prompt=GUARD_INSTRUCTIONS)
        result = await agent.ainvoke({"messages": [{"role": "user", "content": task}]}, {"recursion_limit": 20})
        for m in result["messages"]:
            for c in getattr(m, "tool_calls", None) or []:
                print(f"-> {c['name']} {json.dumps(c['args'])}")
        print("\n" + str(result["messages"][-1].content))


if __name__ == "__main__":
    asyncio.run(main())
