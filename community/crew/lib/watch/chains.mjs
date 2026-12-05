// Chains Wallet Watch polls, with their RPC, explorer, revoke link, curated tokens and polling budget.
// RPC URLs, explorers and curated tokens come from the MCP server (server/src/data.js and server/src/onchain.js),
// so Watch and the server read the same public endpoints and price the same tokens.
import { CHAINS } from '../../../../server/src/data.js';
import { TOKENS } from '../../../../server/src/onchain.js';
import { PERMIT2 } from './topics.mjs';

const lc = (s) => String(s ?? '').toLowerCase();
export const ADDRESS_RE = /^0x[0-9a-f]{40}$/;
export const STABLES = new Set(['USDC', 'USDT', 'DAI']);

// Block times measured on 2026-12-04 over 1,000 blocks: Base 0.2 s, Robinhood Chain 0.1 s. Settings below are written
// in seconds and turned into blocks, so a block-time change only needs blockTimeMs updated.
//
// Limits measured on the default public RPCs on 2026-12-04 (see WATCH.md, "RPC cost"):
//   base-rpc.publicnode.com          eth_getLogs must name a contract address (code -32701 without one), so Base
//                                    runs in "curated" scope: curated tokens + Permit2. Ranges of 50,000 blocks and
//                                    1,001 topic values passed with an address filter.
//   rpc.mainnet.chain.robinhood.com  topic-only eth_getLogs allowed ("full" scope); at most 1,000 values per topic
//                                    position, at most 1,000 address + topic selectors for ranges of 5,000+ blocks,
//                                    30,000 blocks per query without an address; HTTP 429 after a quick burst of ~6
//                                    calls, so requests are spaced 1 s apart.
// Both nodes answered the deployless balance reader (scan.mjs) for 700 addresses in one eth_call, and JSON-RPC batches.
const BASE_DEFAULTS = {
  confirmationsSec: 5, // blocks younger than this are not read yet
  rescanSec: 30, // every poll re-reads this many seconds of already-processed blocks (reorg safety, deduplicated)
  maxBlocksPerPollSec: 3600, // catch-up after downtime: at most this much chain time per poll
  maxLagSec: 6 * 3600, // further behind than this: skip ahead and tell the owner (never silently)
  youngContractSec: 24 * 3600, // a spender with no code this long ago counts as a brand-new contract
  addressesPerFilter: 500,
  balancesPerCall: 500,
  maxBlockRange: 2000,
  minRequestGapMs: 150,
  pollMs: 15_000,
};

export const WATCH_CHAINS = Object.freeze({
  base: {
    ...BASE_DEFAULTS,
    key: 'base', id: 8453, name: 'Base', blockTimeMs: 200, scope: 'auto',
    defaultRpcScope: 'curated', // base-rpc.publicnode.com refuses topic-only eth_getLogs (-32701), measured 2026-12-04
  },
  robinhood: {
    ...BASE_DEFAULTS,
    key: 'robinhood', id: 4663, name: 'Robinhood Chain', blockTimeMs: 100, scope: 'auto',
    defaultRpcScope: 'full', // the chain's own RPC allows topic-only eth_getLogs, measured 2026-12-04
    addressesPerFilter: 900, // the node allows 1,000 selectors per query; 900 leaves room for the 5 topic0 values
    maxBlockRange: 5000,
    minRequestGapMs: 1000,
    pollMs: 60_000,
  },
});

// DefiLlama / CoinGecko identifiers, as in server/src/onchain.js (usdPrices): DefiLlama has no Robinhood Chain index.
const LLAMA_CHAIN = { base: 'base' };
const CG_PLATFORM = { base: 'base', robinhood: 'robinhood' };

const envKey = (key) => `CREW_WATCH_RPC_${key.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;

/**
 * Resolved config for one chain: defaults, then CREW_WATCH_RPC_<CHAIN> from env, then explicit overrides.
 * scope: 'auto' (try topic-only log filters, fall back to curated when the node insists on an address),
 * 'full' or 'curated'.
 */
export function chainConfig(key, overrides = {}, env = process.env) {
  const base = WATCH_CHAINS[key];
  const server = CHAINS[key];
  if (!base || !server) throw new Error(`Wallet Watch does not support chain "${key}" (supported: ${Object.keys(WATCH_CHAINS).join(', ')})`);
  const c = { ...base, rpc: env[envKey(key)] || server.rpc, ...overrides };
  if (!/^https:\/\//.test(c.rpc) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(c.rpc)) throw new Error(`${envKey(key)} must be an https:// URL`);
  const blocks = (sec) => Math.max(1, Math.ceil((sec * 1000) / c.blockTimeMs));
  const tokens = new Map(Object.entries(TOKENS[key] || {}).map(([symbol, [address, decimals]]) => [lc(address), { symbol, decimals, address: lc(address), stable: STABLES.has(symbol) }]));
  for (const t of c.extraTokens || []) tokens.set(lc(t.address), { symbol: t.symbol, decimals: t.decimals, address: lc(t.address), stable: !!t.stable });
  return {
    ...c,
    defaultRpc: server.rpc,
    explorer: server.explorer,
    nativeSymbol: server.symbol,
    nativeCg: server.cg,
    llamaChain: LLAMA_CHAIN[key] ?? null,
    cgPlatform: CG_PLATFORM[key] ?? null,
    confirmations: c.confirmations ?? blocks(c.confirmationsSec),
    rescanBlocks: c.rescanBlocks ?? blocks(c.rescanSec),
    maxBlocksPerPoll: c.maxBlocksPerPoll ?? blocks(c.maxBlocksPerPollSec),
    maxLagBlocks: c.maxLagBlocks ?? blocks(c.maxLagSec),
    youngContractBlocks: c.youngContractBlocks ?? blocks(c.youngContractSec),
    tokens, // curated tokens: lowercase address -> { symbol, decimals, stable }
    // contracts named in curated-scope log filters: the curated tokens and Permit2
    curatedContracts: [...new Set([...tokens.keys(), PERMIT2])],
  };
}

/**
 * What Watch covers on a chain (the bot's /watch reply). scope 'full': every token and NFT approval (Permit2 too) and
 * look-alike or blocklisted transfers of any token; 'curated': only the curated tokens and Permit2, because the node
 * answers eth_getLogs only for named contracts. Without a detected scope: what was measured for the default RPC
 * (defaultRpcScope), or full for another RPC (the engine falls back and tells the owner if it is not).
 */
export function coverageOf(c, detected = null) {
  const expected = c.scope !== 'auto' ? c.scope : c.rpc === c.defaultRpc ? c.defaultRpcScope : 'full';
  return { chain: c.key, name: c.name, scope: detected || expected, detected: !!detected, customRpc: c.rpc !== c.defaultRpc, symbols: [...c.tokens.values()].map((t) => t.symbol), nativeSymbol: c.nativeSymbol };
}

/* ---------- links (the only URLs an alert may carry) ---------- */

// Explorer hosts come from server/src/data.js; revoke.cash answered both chain ids on 2026-12-04
// (revoke.cash/address/<wallet>?chainId=8453 and ?chainId=4663; its Robinhood Chain page lists chain 4663).
export const LINK_HOSTS = new Set(['revoke.cash', ...Object.keys(WATCH_CHAINS).map((k) => new URL(CHAINS[k].explorer).host)]);
const hexOnly = (s, re) => { const v = lc(s); if (!re.test(v)) throw new Error('refusing to build a link from a malformed value'); return v; };
export const txLink = (c, hash) => `${c.explorer}/tx/${hexOnly(hash, /^0x[0-9a-f]{64}$/)}`;
export const addressLink = (c, a) => `${c.explorer}/address/${hexOnly(a, ADDRESS_RE)}`;
export const revokeLink = (c, owner) => `https://revoke.cash/address/${hexOnly(owner, ADDRESS_RE)}?chainId=${c.id}`;
