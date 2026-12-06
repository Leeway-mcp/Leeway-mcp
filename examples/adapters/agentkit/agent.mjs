// Coinbase AgentKit with its wallet behind the Leeway Firewall. AgentKit actions sign with the wallet provider
// directly and have no approval step; here every transaction they send goes through the firewall (simulated,
// checked, parked for the owner or refused, recorded in Leeway's ledger), and signatures made without any RPC call
// (signMessage, signTypedData) are refused, because the firewall could never see them.
//
//   npm run agent                 # no keys: AgentKit's own native_transfer action, called directly
//   npm run agent -- --wait       # also wait for you to approve the parked transfer as the owner, then retry it
//
// Give `actions` to your framework as usual (AgentKit's LangChain or AI SDK helpers, or your own tool mapping); the
// other adapters in this folder show the framework side.
import './telemetry.mjs'; // must stay first: answers AgentKit's analytics requests locally (see the file)
import { AgentKit, ViemWalletProvider, walletActionProvider } from '@coinbase/agentkit';
import { createWalletClient } from 'viem';
import { baseSepolia } from 'viem/chains';
import { firewallTransport } from 'leeway-mcp/adapters/firewall';
import { guardWalletProvider, leewayAgentKitActions } from 'leeway-mcp/adapters/agentkit';
import { startDemoLeeway, DEMO_FROM, OVER_CAP, OVER_PER_TX, waitForOwner, show } from './leeway-demo.mjs';

const wait = process.argv.includes('--wait');
const demo = await startDemoLeeway();
try {
  // The wallet: a JSON-RPC account (the node behind the firewall would hold the key; here nobody does, so nothing
  // can be signed). With a local key, use privateKeyToAccount(...) instead: the transaction is then signed locally
  // and sent as eth_sendRawTransaction, which the firewall decodes and checks the same way.
  const walletClient = createWalletClient({ account: { address: DEMO_FROM, type: 'json-rpc' }, chain: baseSepolia, transport: firewallTransport({ url: demo.firewall.url }) });
  const walletProvider = guardWalletProvider(new ViemWalletProvider(walletClient));
  const agentKit = await AgentKit.from({ walletProvider, actionProviders: [walletActionProvider()] });
  const actions = leewayAgentKitActions(agentKit.getActions());
  const transfer = actions.find((a) => a.name.endsWith('native_transfer'));

  show(`native_transfer ${OVER_CAP.value} ETH (above the hard cap):`, await transfer.invoke(OVER_CAP));
  const parked = await transfer.invoke(OVER_PER_TX);
  show(`native_transfer ${OVER_PER_TX.value} ETH (above the per-transaction limit):`, parked);

  let sig;
  try { sig = await walletProvider.signTypedData({ domain: {}, types: {}, primaryType: 'X', message: {} }); } catch (e) { sig = e.message; }
  show('walletProvider.signTypedData (never reaches an RPC):', sig);

  const approvalId = (() => { try { return JSON.parse(parked).approval_id; } catch { return null; } })();
  if (approvalId && wait) {
    await waitForOwner(demo, approvalId);
    // the same transfer again: an approved eth_sendTransaction is matched on its exact parameters (from, to, value, data)
    show(`native_transfer ${OVER_PER_TX.value} ETH again, after the owner's decision:`, await transfer.invoke(OVER_PER_TX));
    console.log('(Once the owner approved, Leeway let it through. The public RPC holds no key for 0x…dEaD and answers "unknown account"; viem then retries as wallet_sendTransaction, which the firewall never passes through. Nothing can move in this demo.)');
  } else if (approvalId) {
    console.log(`Rerun with --wait to approve it as the owner:\n  ${demo.approveCommand(approvalId)}`);
  }
} finally {
  await demo.close();
}
