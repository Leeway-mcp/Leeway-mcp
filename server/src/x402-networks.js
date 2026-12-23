// x402 network names: one table for paying (execute.js), for comparing index observations with a live 402
// (x402index.js) and, as a checked copy, for the index builder (community/x402-index/lib.mjs NETWORK_ALIASES;
// test/x402-index.js checks the copy is the same table).
//
// x402 v2 names networks in CAIP-2 form (eip155:<chainId>, decimal, no leading zero); the x402 v1 legacy names are
// accepted too. Every alias is derived from CHAINS (data.js), so a chain Leeway knows has one CAIP-2 id wherever it is
// named: a v1 name in a 402, a CAIP-2 id in an index observation, or a Leeway chain name passed to policy_explain.
import { CHAINS, X402_USDC, pinSymbol } from './data.js';

// the x402 v1 legacy names Leeway pays on (each is also a CHAINS name). Robinhood Chain has none: it is named
// eip155:4663 only, the form the merchants that offer it send. Its USDG is paid in x402 v2 only (a PAYMENT-REQUIRED
// header, answered with PAYMENT-SIGNATURE; data.js `x402Versions`): an eip155:4663 option in a v1 body is read, quoted
// as not payable and refused by x402_pay. The v1 name "robinhood" is not a payment network
export const X402_LEGACY = Object.freeze(['base', 'base-sepolia', 'polygon', 'polygon-amoy', 'ethereum', 'sepolia', 'avalanche']);
// x402 v1 names of networks Leeway does not pay on and CHAINS does not list, kept so an index observation in that form
// still compares with a live 402 in CAIP-2 form (and the reverse)
const V1_ONLY = Object.freeze({ 'avalanche-fuji': 43113 });

/** Payment networks: x402 network id (CAIP-2 or legacy name) -> the Leeway chain it pays on. */
export const X402_NETWORKS = Object.freeze(Object.fromEntries([
  ...Object.keys(X402_USDC).map((c) => [`eip155:${CHAINS[c].id}`, c]),
  ...X402_LEGACY.map((c) => [c, c]),
]));

/**
 * Network aliases for comparing: a name (lower case) -> its CAIP-2 id. Every CHAINS name (which covers every x402 v1
 * name in X402_NETWORKS) and the v1-only names above.
 */
export const NETWORK_ALIASES = Object.freeze(Object.fromEntries([
  ...Object.entries(CHAINS).map(([name, c]) => [name, `eip155:${c.id}`]),
  ...Object.entries(V1_ONLY).map(([name, id]) => [name, `eip155:${id}`]),
].sort((a, b) => (a[0] < b[0] ? -1 : 1))));
for (const n of Object.keys(X402_NETWORKS)) if (!/^eip155:/.test(n) && !Object.hasOwn(NETWORK_ALIASES, n)) throw new Error(`x402-networks: ${n} has no CAIP-2 alias`);

/** What x402_pay pays on which network, for messages: "Circle USDC on base, ...; USDG on robinhood". */
export const x402AssetsText = () => {
  const by = {};
  for (const [c, p] of Object.entries(X402_USDC)) (by[pinSymbol(p)] ??= []).push(c);
  return Object.entries(by).map(([s, cs]) => `${s === 'USDC' ? 'Circle USDC' : s} on ${cs.join(', ')}`).join('; ');
};

/** A network id in its canonical form (CAIP-2 for a known name), the id itself when unknown, null when not a token. */
export const canonNetwork = (v) => {
  if (typeof v !== 'string' || !/^[A-Za-z0-9:_.-]{1,100}$/.test(v)) return null;
  const l = v.toLowerCase();
  return Object.hasOwn(NETWORK_ALIASES, l) ? NETWORK_ALIASES[l] : /^eip155:\d+$/.test(l) ? l : v;
};
