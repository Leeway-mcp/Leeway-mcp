// GENERATED from extension/lib/chains.js by `npm run sync-site`. Do not edit here.
// Chains Leeway Guard understands (same shape as server/src/data.js) and the browser data layer
// handed to the shared core. Every request goes to a public, keyless endpoint; nothing else.
import { policyEvaluate } from './screen.js';

export const CHAINS = {
  ethereum: { id: 1, rpc: 'https://ethereum-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum' },
  base: { id: 8453, rpc: 'https://base-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum' },
  arbitrum: { id: 42161, rpc: 'https://arbitrum-one-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum' },
  optimism: { id: 10, rpc: 'https://optimism-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum' },
  polygon: { id: 137, rpc: 'https://polygon-bor-rpc.publicnode.com', symbol: 'POL', cg: 'polygon-ecosystem-token' },
  bsc: { id: 56, rpc: 'https://bsc-rpc.publicnode.com', symbol: 'BNB', cg: 'binancecoin' },
  avalanche: { id: 43114, rpc: 'https://avalanche-c-chain-rpc.publicnode.com', symbol: 'AVAX', cg: 'avalanche-2' },
  // HyperEVM and Elysium (Kinetiq's L2 on HyperEVM): gas in HYPE, the public RPCs their docs publish (server/src/data.js)
  hyperevm: { id: 999, rpc: 'https://rpc.hyperliquid.xyz/evm', symbol: 'HYPE', cg: 'hyperliquid' },
  elysium: { id: 99901, rpc: 'https://rpc.elysium.kinetiq.xyz', symbol: 'HYPE', cg: 'hyperliquid' },
  'base-sepolia': { id: 84532, rpc: 'https://base-sepolia-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum', testnet: true },
  sepolia: { id: 11155111, rpc: 'https://ethereum-sepolia-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum', testnet: true },
  'elysium-testnet': { id: 99801, rpc: 'https://testnet-rpc.elysium.kinetiq.xyz', symbol: 'HYPE', cg: 'hyperliquid', testnet: true },
};
const BY_ID = Object.fromEntries(Object.entries(CHAINS).map(([name, c]) => [c.id, name]));
export const chainName = (id) => BY_ID[typeof id === 'string' ? Number(BigInt(id)) : Number(id)] ?? null;

export async function getJSON(url, init = {}) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(12_000) });
  if (!r.ok) throw Object.assign(new Error(`${new URL(url).host} responded ${r.status}`), { status: r.status });
  return r.json();
}
export async function rpc(chain, method, params = []) {
  const c = CHAINS[chain];
  if (!c) throw new Error(`unsupported chain ${chain}`);
  const out = await getJSON(c.rpc, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  // keep the JSON-RPC code: the core tells a real revert from a rate limit or node trouble with it
  if (out.error) throw Object.assign(new Error(`RPC error: ${out.error.message}`), { code: out.error.code, data: out.error.data });
  return out.result;
}
// GoPlus answers errors, including its rate limit, with HTTP 200 and a code other than 1 (4029 "too many requests").
// Those, and malformed answers, throw (as server/src/data.js goplusResult): callers treat that as "reputation
// unavailable", never as "not flagged". tokenSecurity returns null only when GoPlus answered and has no data.
function goplusResult(d, what) {
  if (!d || typeof d !== 'object' || d.code !== 1) throw new Error(`GoPlus ${what} unavailable: ${d?.message ?? 'malformed response'}${d?.code != null ? ` (code ${d.code})` : ''}`);
  if (!d.result || typeof d.result !== 'object' || Array.isArray(d.result)) throw new Error(`GoPlus ${what} unavailable: malformed result`);
  return d.result;
}
export async function tokenSecurity(chain, address) {
  const d = await getJSON(`https://api.gopluslabs.io/api/v1/token_security/${CHAINS[chain].id}?contract_addresses=${address}`);
  return goplusResult(d, 'token security')[address.toLowerCase()] ?? null;
}
export async function addressSecurity(address) {
  return goplusResult(await getJSON(`https://api.gopluslabs.io/api/v1/address_security/${address}`), 'address security');
}

// Humans decide in the overlay, so the policy never parks or budgets; it does screen what the simulation traced
// (`screen`: every party of every traced transfer, the granting spenders) against the bundled sanctions list, as the
// server's policy does, so a listed address an intermediary pays in the same transaction is a deny too.
const evaluate = policyEvaluate;
export const ctx = { CHAINS, rpc, getJSON, tokenSecurity, addressSecurity, evaluate };
