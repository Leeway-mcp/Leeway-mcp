// The AgentKit wallet for this example. By default: a THROWAWAY key generated in memory on
// Base Sepolia, holding nothing, so the example runs with no keys and no funds. Bring your own
// wallet provider (CDP, Privy, a funded testnet key) when you build on it.
import { ViemWalletProvider } from '@coinbase/agentkit';
import { createWalletClient, http } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';

export function throwawayWallet() {
  const account = privateKeyToAccount(generatePrivateKey());
  return new ViemWalletProvider(createWalletClient({ account, chain: baseSepolia, transport: http() }));
}
