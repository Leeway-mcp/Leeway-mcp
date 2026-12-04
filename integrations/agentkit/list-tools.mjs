// Start Leeway MCP read-only, list its tools, and show the AgentKit actions an agent would get.
// No LLM key, no CDP key, no funds: the AgentKit wallet is a throwaway in-memory key on Base Sepolia.
//   npm run list-tools
import './telemetry.mjs'; // must stay first, see the file
import { AgentKit, walletActionProvider } from '@coinbase/agentkit';
import { connectLeeway, guardActions, LEEWAY_PACKAGE, leewayActionProvider } from './leeway.mjs';
import { throwawayWallet } from './wallet.mjs';

const client = await connectLeeway();
try {
  const { tools } = await client.listTools();
  console.log(`${process.env.LEEWAY_MCP_URL ?? LEEWAY_PACKAGE} · ${tools.length} tools: ${tools.map((t) => t.name).join(', ')}\n`);

  const walletProvider = throwawayWallet();
  const agentKit = await AgentKit.from({ walletProvider, actionProviders: [walletActionProvider(), leewayActionProvider(client)] });
  const raw = agentKit.getActions();
  const guarded = guardActions(raw, client, walletProvider);
  console.log(`AgentKit wallet ${walletProvider.getAddress()} on ${walletProvider.getNetwork().networkId} (throwaway)\n`);
  for (const a of raw) {
    const g = guarded.find((x) => x.name === a.name);
    const tag = !g ? 'dropped (moves funds, not checkable)' : g.invoke !== a.invoke ? 'guarded by Leeway simulate_tx + policy' : 'as is';
    console.log(`  ${a.name.padEnd(44)} ${tag}`);
  }
} finally {
  await client.close();
}
