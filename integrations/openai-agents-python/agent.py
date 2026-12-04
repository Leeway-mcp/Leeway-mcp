"""An OpenAI Agents SDK agent that checks before it acts: policy_check, simulate_tx, x402_quote.

    OPENAI_API_KEY=... python agent.py "Can I pay $5 to api.example.com for a dataset?"

Without OPENAI_API_KEY it calls the guard tools directly through the same MCP server (no LLM);
add --simulate to also dry-run a transaction on Base Sepolia (needs network access).
"""
import asyncio
import json
import os
import sys

from agents import Agent, Runner
from leeway import GUARD_INSTRUCTIONS, leeway_server, parse_result

DEFAULT_TASK = (
    "I want to pay $5 to api.example.com for a dataset, and send 0.001 ETH on base-sepolia from "
    "0x000000000000000000000000000000000000dEaD to 0x1111111111111111111111111111111111111111. "
    "Check both first; do not execute anything."
)


async def main() -> None:
    words = [a for a in sys.argv[1:] if not a.startswith("--")]
    task = " ".join(words) or DEFAULT_TASK
    async with leeway_server() as server:
        if not os.environ.get("OPENAI_API_KEY"):
            print("OPENAI_API_KEY not set: calling the guard tools directly, without an LLM.\n")

            async def call(name: str, args: dict) -> None:
                out = parse_result(await server.call_tool(name, args))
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

        agent = Agent(
            name="Leeway guarded agent",
            instructions=GUARD_INSTRUCTIONS,
            model=os.environ.get("OPENAI_MODEL", "gpt-4.1-mini"),
            mcp_servers=[server],
        )
        result = await Runner.run(agent, task, max_turns=8)
        print(result.final_output)


if __name__ == "__main__":
    asyncio.run(main())
