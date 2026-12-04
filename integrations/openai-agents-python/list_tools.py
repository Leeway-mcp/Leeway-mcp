"""Start Leeway MCP read-only and list its tools. No LLM key needed.

    python list_tools.py
"""
import asyncio
import os

from agents import Agent
from agents.run_context import RunContextWrapper
from leeway import LEEWAY_PACKAGE, SIGNING_TOOLS, execution_on, leeway_server


async def main() -> None:
    async with leeway_server() as server:
        tools = await server.list_tools()  # the tool filter is already applied here
        target = os.environ.get("LEEWAY_MCP_URL", LEEWAY_PACKAGE)
        print(f"{target} · execution {'ON' if execution_on() else 'off'} · {len(tools)} tools after the filter\n")
        for t in tools:
            print(f"  {t.name:<22} {'signing' if t.name in SIGNING_TOOLS else 'read-only'}")
        if not execution_on():
            print(f"\n  filtered out (LEEWAY_EXECUTION=off): {', '.join(SIGNING_TOOLS)}")
        # what an Agent actually receives, after the tool filter
        agent = Agent(name="list-tools", mcp_servers=[server])
        for_agent = await agent.get_mcp_tools(RunContextWrapper(context=None))
        print(f"\n{len(for_agent)} tools would be handed to the agent.")


if __name__ == "__main__":
    asyncio.run(main())
