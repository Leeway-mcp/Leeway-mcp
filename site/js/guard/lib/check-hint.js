// GENERATED from extension/lib/check-hint.js by `npm run sync-site`. Do not edit here.
// Leeway Guard · the hint under the popup's "Check an address" box: what the pasted text is, while typing. Pure, no
// network, and small on purpose (only the vendored parser, lib/check-input.js): the popup loads it, and the check
// itself (lib/address-check.js, with the screening core) runs in the background when Check is pressed.
import { classify, shortAddr } from './check-input.js';

const LABEL = { ethereum: 'Ethereum', base: 'Base', arbitrum: 'Arbitrum', optimism: 'Optimism', polygon: 'Polygon', bsc: 'BNB Chain', avalanche: 'Avalanche', hyperevm: 'HyperEVM', elysium: 'Elysium', 'base-sepolia': 'Base Sepolia', sepolia: 'Sepolia', 'elysium-testnet': 'Elysium testnet', robinhood: 'Robinhood Chain', gnosis: 'Gnosis', celo: 'Celo', mode: 'Mode', 'polygon-amoy': 'Polygon Amoy' };
export const chainLabel = (chain, chainId = null) => (chain ? LABEL[chain] ?? chain : chainId != null ? `chain ${chainId}` : 'no chain named');
const short = shortAddr;
export const CHECK_WHY = {
  empty: 'Paste an address or a payment link first.',
  embedded: 'Paste only the address: 0x followed by 40 hex characters.',
  unrecognised: 'Not an address or a payment link Guard can read.',
  bad_url: 'Not a URL Guard can read.',
  bad_link: 'This ethereum: link cannot be read (EIP-681: ethereum:0x…[@chain id][/transfer?address=0x…&uint256=…]).',
  link_function: 'This payment link calls a function other than transfer: Guard reads plain payments and ERC-20 transfers only.',
};

/** What the pasted text is, for the hint under the box while typing. Pure: no network. -> { tone, text } */
export function hint(text) {
  const c = classify(text);
  if (c.kind === 'unknown') return c.why === 'empty' ? { tone: 'neutral', text: '' } : { tone: 'warn', text: CHECK_WHY[c.why] ?? CHECK_WHY.unrecognised };
  if (c.kind === 'url') return { tone: 'neutral', text: `A link to ${c.host}. Guard checks addresses and payment links; paid URLs (x402) can be checked in the Leeway Mini App.` };
  if (c.kind === 'address') return { tone: 'neutral', text: `Address ${short(c.address)}${c.chain || c.chainId != null ? ` on ${chainLabel(c.chain, c.chainId)}` : ''} · press Check` };
  return { tone: 'neutral', text: `Payment link (EIP-681) on ${chainLabel(c.chain, c.chainId)} · to ${short(c.recipient)}${c.token ? ` · token ${short(c.token)}` : ''} · press Check` };
}

