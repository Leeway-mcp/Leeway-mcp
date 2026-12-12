"""Project settings. Read by leeway_setup.py when the demo starts; nothing else (no environment variable, no config
file, no tool call) can change them, so an agent that only has Leeway's tools cannot either."""

# The chain Leeway may sign on (LEEWAY_EXECUTION_CHAINS for this project). Testnet by default: Base Sepolia.
# The local merchant stub (merchant.py) quotes Base Sepolia USDC only.
CHAIN: str = "base-sepolia"

# ALLOW_MAINNET: the one setting that lets CHAIN name a mainnet (base, ethereum, polygon, arbitrum, ...). While it is
# False, leeway_setup.py refuses to start with any chain that is not a testnet it knows (base-sepolia, sepolia,
# polygon-amoy), before Leeway or the agent run. Set it to True only when this project should move real money, after
# you replaced the throwaway test wallet with your own setup (docs/tutorials/pydantic-ai.md, "Before mainnet").
ALLOW_MAINNET: bool = False

# OWNER_PUBKEY: your owner key, as `npx leeway-mcp owner-key show` prints it. Required for a mainnet CHAIN
# (leeway_setup.py refuses one without it); a testnet runs without an owner key (throwaway test state, "Before mainnet").
OWNER_PUBKEY: str = ""
