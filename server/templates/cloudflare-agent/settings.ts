// Project settings. Read by leeway.ts when the demo starts; nothing else (no environment variable, no config file, no
// tool call) can change them, so an agent that only reaches Leeway through its MCP client cannot either.

// The chain Leeway may sign on (LEEWAY_EXECUTION_CHAINS for this project). Testnet by default: Base Sepolia.
// The local paid MCP server (paid-server.ts) quotes Base Sepolia USDC only.
export const CHAIN: string = 'base-sepolia';

// ALLOW_MAINNET: the one setting that lets CHAIN name a mainnet (base, ethereum, polygon, arbitrum, ...). While it is
// false, leeway.ts refuses to start with any chain that is not a testnet it knows (base-sepolia, sepolia,
// polygon-amoy), before Leeway or the agent run. Set it to true only when this project should move real money, after
// you replaced the throwaway test wallet with your own setup (docs/tutorials/cloudflare-agent.md, "Before mainnet").
export const ALLOW_MAINNET: boolean = false;

// OWNER_PUBKEY: your owner key, as `npx leeway-mcp owner-key show` prints it. Required for a mainnet CHAIN (leeway.ts
// refuses one without it); a testnet runs without an owner key (throwaway test state only, "Before mainnet").
export const OWNER_PUBKEY: string = '';
