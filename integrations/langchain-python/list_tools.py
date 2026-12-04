"""Start Leeway MCP read-only and list its tools as LangChain tools. No LLM key needed.

    python list_tools.py
"""
import asyncio
import os

from leeway import LEEWAY_PACKAGE, SIGNING_TOOLS, execution_on, leeway_adapter, model_tools


async def main() -> None:
    async with leeway_adapter() as adapter:
        tools = await adapter.list_tools()
        target = os.environ.get("LEEWAY_MCP_URL", LEEWAY_PACKAGE)
        print(f"{target} · execution {'ON' if execution_on() else 'off'} · {len(tools)} tools\n")
        for t in tools:
            tag = "read-only"
            if t.name in SIGNING_TOOLS:
                tag = "signing" if execution_on() else "signing, kept from the agent"
            print(f"  {t.name:<22} {tag}")
        print(f"\n{len(model_tools(tools))} tools would be handed to the agent.")


if __name__ == "__main__":
    asyncio.run(main())
