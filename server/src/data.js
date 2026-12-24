// Data sources: free public APIs only, no keys needed.
import { configErrors } from './config.js';
import { rpcOverrides, maskKeyHost } from './rpcenv.js';
import { circleOn, circleFlagError, ARC_CHAINS, ARC_X402_USDC, arcTables } from './circle.js';

export const CHAINS = {
  ethereum: { id: 1, rpc: 'https://ethereum-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum' },
  base: { id: 8453, rpc: 'https://base-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum' },
  arbitrum: { id: 42161, rpc: 'https://arbitrum-one-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum' },
  optimism: { id: 10, rpc: 'https://optimism-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum' },
  polygon: { id: 137, rpc: 'https://polygon-bor-rpc.publicnode.com', symbol: 'POL', cg: 'polygon-ecosystem-token' },
  bsc: { id: 56, rpc: 'https://bsc-rpc.publicnode.com', symbol: 'BNB', cg: 'binancecoin' },
  avalanche: { id: 43114, rpc: 'https://avalanche-c-chain-rpc.publicnode.com', symbol: 'AVAX', cg: 'avalanche-2' },
  // Robinhood Chain (Arbitrum Orbit L2, gas in ETH): Robinhood's own public RPC, no PublicNode endpoint yet.
  // Read tools only by default; execution needs LEEWAY_EXECUTION_CHAINS=robinhood like every mainnet.
  robinhood: { id: 4663, rpc: 'https://rpc.mainnet.chain.robinhood.com', symbol: 'ETH', cg: 'ethereum' },
  // Gnosis Chain (gas in xDAI), Celo (gas in CELO) and Mode (OP Stack, gas in ETH): the chains' own public RPCs. Read
  // tools by default; execution needs LEEWAY_EXECUTION_CHAINS like every mainnet. Added so Leeway can run where agent
  // benchmarks fork (docs/ONCHAINBENCH.md); public RPCs may not support eth_simulateV1, in which case every transaction
  // needs a human, plain native transfers included (LEEWAY_RPC_<CHAIN> points a chain at a node, or a fork, that does).
  gnosis: { id: 100, rpc: 'https://rpc.gnosischain.com', symbol: 'xDAI', cg: 'xdai' },
  celo: { id: 42220, rpc: 'https://forno.celo.org', symbol: 'CELO', cg: 'celo' },
  mode: { id: 34443, rpc: 'https://mainnet.mode.network', symbol: 'ETH', cg: 'ethereum' },
  // HyperEVM (Hyperliquid's EVM, gas in HYPE, 18 decimals) and Elysium (Kinetiq's Arbitrum Orbit L2 that settles to
  // HyperEVM, gas in HYPE bridged 1:1): the RPCs their docs publish (hyperliquid.gitbook.io/hyperliquid-docs/for-developers/
  // hyperevm; elysium.kinetiq.xyz/docs/connecting-to-elysium). Chain ids read from both RPCs on 2026-12-23. Read tools by
  // default; execution needs LEEWAY_EXECUTION_CHAINS like every mainnet. No curated tokens: every ERC-20 there counts as
  // unknown (risk-scanned, approval for contract calls). HyperEVM's public RPC answers eth_simulateV1 with "Method not
  // found", so every transaction there (plain HYPE transfers too) needs a human unless LEEWAY_RPC_HYPEREVM points at a node that simulates. Elysium's
  // public RPC simulates but is shared ("not suited to production traffic"): LEEWAY_RPC_ELYSIUM takes a keyed endpoint.
  // No explorer: none is named in Hyperliquid's docs, and Elysium's explorer page (elysium.kinetiq.xyz/explorer) could
  // not be read to confirm its transaction link format.
  hyperevm: { id: 999, rpc: 'https://rpc.hyperliquid.xyz/evm', symbol: 'HYPE', cg: 'hyperliquid' },
  elysium: { id: 99901, rpc: 'https://rpc.elysium.kinetiq.xyz', symbol: 'HYPE', cg: 'hyperliquid' },
  // testnets: where agent execution is enabled by default (test ETH is still valued at the ETH price, so limits behave like mainnet)
  'base-sepolia': { id: 84532, rpc: 'https://base-sepolia-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum', testnet: true, explorer: 'https://sepolia.basescan.org' },
  sepolia: { id: 11155111, rpc: 'https://ethereum-sepolia-rpc.publicnode.com', symbol: 'ETH', cg: 'ethereum', testnet: true, explorer: 'https://sepolia.etherscan.io' },
  // Polygon PoS testnet: added for x402 (Circle USDC on Amoy). Gas is test POL; execution still needs LEEWAY_EXECUTION_CHAINS.
  'polygon-amoy': { id: 80002, rpc: 'https://polygon-amoy-bor-rpc.publicnode.com', symbol: 'POL', cg: 'polygon-ecosystem-token', testnet: true, explorer: 'https://amoy.polygonscan.com' },
  // Elysium testnet (settles to HyperEVM testnet 998, gas in test HYPE): Kinetiq's public testnet RPC. Execution still needs
  // LEEWAY_EXECUTION_CHAINS. Test HYPE is valued at the HYPE price, so limits behave like mainnet.
  'elysium-testnet': { id: 99801, rpc: 'https://testnet-rpc.elysium.kinetiq.xyz', symbol: 'HYPE', cg: 'hyperliquid', testnet: true },
};
// Arc (Circle's chain, gas in USDC): known only with LEEWAY_CIRCLE=preview (circle.js, docs/integrations/CIRCLE.md), so a
// policy file names "arc" / "arc-testnet" only then. Execution stays opt-in (LEEWAY_EXECUTION_CHAINS) like every chain.
{
  const why = circleFlagError();
  if (why) configErrors.push(why);
  arcTables.builtWith = circleOn();
  if (arcTables.builtWith) for (const [k, v] of Object.entries(ARC_CHAINS)) CHAINS[k] = { ...v };
}
const EXPLORERS = { ethereum: 'https://etherscan.io', base: 'https://basescan.org', arbitrum: 'https://arbiscan.io', optimism: 'https://optimistic.etherscan.io', polygon: 'https://polygonscan.com', bsc: 'https://bscscan.com', avalanche: 'https://snowtrace.io', robinhood: 'https://robinhoodchain.blockscout.com', gnosis: 'https://gnosisscan.io', celo: 'https://celoscan.io', mode: 'https://explorer.mode.network' };
for (const [k, v] of Object.entries(EXPLORERS)) CHAINS[k].explorer = v;
export const CHAIN_NAMES = Object.keys(CHAINS);
// Chains added after policy files existed, by generation (1: added after 1.9.0). A restricting rule of a policy file that
// names no chain of a generation keeps treating those chains as unknown, so it applies to them as it did before they were
// known (policy-core.js LATE; red team rt-hyperevm H-2). A chain added later gets the next generation; never renumber.
export const LATE_CHAINS = Object.freeze({ hyperevm: 1, elysium: 1, 'elysium-testnet': 1 });

// LEEWAY_RPC_<CHAIN> (rpcenv.js): environment-only per-chain RPC overrides, validated; an invalid or unknown one is a
// configuration error (the server refuses to start). An overridden chain uses only its override: every reader of
// CHAINS[chain].rpc (rpc() below, the viem clients in wallet.js, doctor) sees the same URL, and no public fallback.
export const RPC_DEFAULTS = Object.freeze(Object.fromEntries(CHAIN_NAMES.map((c) => [c, CHAINS[c].rpc])));
const rpcEnv = rpcOverrides(CHAIN_NAMES, process.env);
configErrors.push(...rpcEnv.errors);
for (const [c, url] of Object.entries(rpcEnv.overrides)) Object.assign(CHAINS[c], { rpc: url, rpcOverride: true });
/** The chains whose RPC comes from LEEWAY_RPC_<CHAIN> in this process. */
export const RPC_OVERRIDDEN = Object.freeze(Object.keys(rpcEnv.overrides));
// an override may carry an API key in its path or query: error text that quotes the full URL (viem's HTTP errors do)
// keeps only scheme and host before it reaches the agent (tools.js) or the owner's terminal (doctor)
// The other endpoints that may carry a key (spend-permission RPC, ERC-4337 bundler and paymaster) are read from the
// environment at each call and scrubbed the same way (red team AL I-E).
const SECRET_URL_KEYS = ['LEEWAY_SP_RPC', 'LEEWAY_BUNDLER_URL', 'LEEWAY_PAYMASTER_URL'];
// a subdomain that looks like a key is masked too (maskKeyHost: <key>.rpc.example.com shows as ….rpc.example.com)
const hostOnly = (u) => { try { const x = new URL(u); return `${x.protocol}//${maskKeyHost(x.host)}/…`; } catch { return '[URL]'; } };
export function scrubRpcUrls(text) {
  let s = String(text);
  const extra = SECRET_URL_KEYS.map((k) => String(process.env[k] ?? '').trim()).filter((u) => u.length >= 8);
  const forms = [...Object.values(rpcEnv.overrides), ...extra].flatMap((u) => [u, u.replace(/\/$/, '')]).filter((u, i, a) => u && a.indexOf(u) === i).sort((a, b) => b.length - a.length);
  for (const u of forms) if (s.includes(u)) s = s.split(u).join(hostOnly(u));
  return s;
}

// x402: Circle's native USDC (FiatToken v2.2, EIP-3009 transferWithAuthorization) per chain, pinned. An x402 option
// is settled only for exactly this address on exactly this chain, and only when the token's EIP-712 domain read from
// the chain equals the pinned name / version (and decimals 6). Every entry was checked against Circle's address list
// (developers.circle.com/stablecoins/usdc-contract-addresses) and on chain on 2026-12-04: contract code present,
// name(), symbol() USDC, version() 2, decimals() 6, DOMAIN_SEPARATOR() equal to the domain built from these values,
// TRANSFER_WITH_AUTHORIZATION_TYPEHASH() the EIP-3009 typehash. Networks are those the x402 spec and its reference
// implementation (coinbase/x402, mechanisms/evm defaultAssets + v1 network names) list with this USDC.
// Unknown assets stay refused. Mainnets still need LEEWAY_EXECUTION_CHAINS to opt in, like any other signing.
// One asset per chain. The table keeps its name, but on Robinhood Chain the pinned asset is USDG, not USDC: an entry
// with `symbol` names another token (pinSymbol below), and every payment shows and records that symbol.
export const X402_USDC = Object.freeze({
  base: Object.freeze({ address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', name: 'USD Coin', version: '2', decimals: 6 }),
  'base-sepolia': Object.freeze({ address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', name: 'USDC', version: '2', decimals: 6 }),
  polygon: Object.freeze({ address: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', name: 'USD Coin', version: '2', decimals: 6 }),
  'polygon-amoy': Object.freeze({ address: '0x41e94eb019c0762f9bfcf9fb1e58725bfb0e7582', name: 'USDC', version: '2', decimals: 6 }),
  ethereum: Object.freeze({ address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', name: 'USD Coin', version: '2', decimals: 6 }),
  sepolia: Object.freeze({ address: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238', name: 'USDC', version: '2', decimals: 6 }),
  arbitrum: Object.freeze({ address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', name: 'USD Coin', version: '2', decimals: 6 }),
  avalanche: Object.freeze({ address: '0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e', name: 'USD Coin', version: '2', decimals: 6 }),
  // USDG (Global Dollar) on Robinhood Chain: what x402 merchants on Robinhood Chain ask for (eip155:4663 in the live 402s of
  // two merchants there, extra {name "Global Dollar", version "1"}). Read from the chain on 2026-12-21 (eth_call to
  // rpc.mainnet.chain.robinhood.com, nothing sent): an EIP-1967 proxy with code, name() "Global Dollar", symbol() "USDG",
  // decimals() 6, DOMAIN_SEPARATOR() equal to the domain built from {name "Global Dollar", version "1", chainId 4663, this
  // address}, TRANSFER_WITH_AUTHORIZATION_TYPEHASH() the EIP-3009 typehash. The contract has no version() and no
  // eip712Domain() (both revert as unknown functions), so before signing its version is checked through DOMAIN_SEPARATOR()
  // (`domainRead: 'separator'`). transferWithAuthorization(v, r, s) and (bytes signature) exist: a static call with an
  // authorization signed under this domain by a fresh key fails on the balance, one signed under version "2" fails as an
  // invalid signature. Exact only (`schemes`): upto signs Permit2 and an EIP-2612 permit, not checked for USDG. Valued
  // like USDC: one token unit of 6 decimals is $0.000001, no price source. x402 v2 only (`x402Versions`): the first
  // merchant paid in USDG refuses an X-PAYMENT (v1) payment on Robinhood Chain and takes PAYMENT-SIGNATURE only, so a
  // USDG option in an x402 v1 body is refused before anything is signed.
  robinhood: Object.freeze({ address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', name: 'Global Dollar', version: '1', decimals: 6, symbol: 'USDG', domainRead: 'separator', schemes: Object.freeze(['exact']), x402Versions: Object.freeze([2]) }),
  // USDC on Arc (LEEWAY_CIRCLE=preview only; circle.js ARC_X402_USDC names the pages the values come from). Checked against
  // the contract before every signature like the entries above; not checked on chain from here.
  ...(arcTables.builtWith && ARC_X402_USDC),
});
/** The symbol of a pinned x402 asset (an X402_USDC entry): USDC unless the entry names another (USDG on Robinhood Chain). */
export const pinSymbol = (pin) => pin?.symbol ?? 'USDC';
/** The x402 schemes a pinned asset may be paid in: exact and upto, unless the entry narrows them (USDG: exact only). */
export const pinSchemes = (pin) => pin?.schemes ?? ['exact', 'upto'];
/** The x402 versions a pinned asset is paid in: 1 (X-PAYMENT) and 2 (PAYMENT-SIGNATURE), unless the entry narrows them (USDG: 2 only). */
export const pinVersions = (pin) => pin?.x402Versions ?? [1, 2];
/** The pinned x402 assets that are USDC, address by chain. Only these count as known tokens outside x402 (contracts.js
 *  knownToken/knownTokenList, sanctions.js KNOWN_ERC20): a plain transfer or approve of USDG on Robinhood Chain outside
 *  x402_pay still needs a human, as before USDG was pinned. */
export const X402_USDC_ONLY = Object.freeze(Object.fromEntries(Object.entries(X402_USDC).filter(([, p]) => pinSymbol(p) === 'USDC').map(([c, p]) => [c, p.address])));

const UA = { 'User-Agent': 'leeway-mcp/0.1', Accept: 'application/json' };
const TIMEOUT = 12_000;

export async function getJSON(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { ...UA, ...(init.headers || {}) }, signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw Object.assign(new Error(`${new URL(url).host} responded ${res.status}`), { status: res.status });
  return res.json();
}

export async function rpc(chain, method, params = []) {
  const c = CHAINS[chain];
  if (!c) throw new Error(`Unsupported chain "${chain}". Use one of: ${CHAIN_NAMES.join(', ')}`);
  const out = await getJSON(c.rpc, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  // keep the JSON-RPC code: the guard core tells a real revert from a rate limit or node trouble with it
  if (out.error) throw Object.assign(new Error(`RPC error: ${out.error.message}`), { code: out.error.code, data: out.error.data });
  return out.result;
}

/* ---------- market ---------- */
// CoinGecko first; when it rate-limits (free tier), fall back to DefiLlama so tools keep working.
export async function prices(ids) {
  const q = encodeURIComponent(ids.join(','));
  try {
    return await getJSON(`https://api.coingecko.com/api/v3/simple/price?ids=${q}&vs_currencies=usd&include_24hr_change=true&include_market_cap=true&include_24hr_vol=true`);
  } catch (e) {
    const keys = ids.map((id) => `coingecko:${id}`).join(',');
    const [p, pct] = await Promise.all([
      getJSON(`https://coins.llama.fi/prices/current/${keys}`),
      getJSON(`https://coins.llama.fi/percentage/${keys}`).catch(() => ({ coins: {} })),
    ]).catch(() => { throw e; });
    const out = {};
    for (const id of ids) {
      const c = p.coins?.[`coingecko:${id}`];
      if (c) out[id] = { usd: c.price, usd_24h_change: pct.coins?.[`coingecko:${id}`] ?? null, usd_market_cap: null, usd_24h_vol: null };
    }
    return out;
  }
}
export async function searchCoin(query) {
  const d = await getJSON(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(query)}`);
  return d.coins?.[0] ?? null;
}
export async function trending() {
  const d = await getJSON('https://api.coingecko.com/api/v3/search/trending');
  return (d.coins || []).map(({ item }) => ({
    name: item.name, symbol: item.symbol, id: item.id, market_cap_rank: item.market_cap_rank,
    price_usd: item.data?.price ?? null, change_24h_pct: item.data?.price_change_percentage_24h?.usd ?? null,
  }));
}

/* ---------- chain ---------- */
export const hexToBig = (h) => BigInt(h);
export function formatUnits(v, decimals = 18) {
  const s = v.toString().padStart(decimals + 1, '0');
  const int = s.slice(0, -decimals), frac = s.slice(-decimals).replace(/0+$/, '');
  return frac ? `${int}.${frac.slice(0, 8)}` : int;
}

/* ---------- risk (GoPlus Security, free public endpoint) ---------- */
// GoPlus answers errors, including its rate limit, with HTTP 200 and a code other than 1 (4029 "too many
// requests"). Those, and malformed answers, throw: callers treat that as "reputation unavailable", never as
// "not flagged". tokenSecurity returns null only when GoPlus answered and has no data for the token.
function goplusResult(d, what) {
  if (!d || typeof d !== 'object' || d.code !== 1) throw new Error(`GoPlus ${what} unavailable: ${d?.message ?? 'malformed response'}${d?.code != null ? ` (code ${d.code})` : ''}`);
  if (!d.result || typeof d.result !== 'object' || Array.isArray(d.result)) throw new Error(`GoPlus ${what} unavailable: malformed result`);
  return d.result;
}
// GoPlus's free endpoint allows roughly 30 calls a minute. After a rate-limit answer (code 4029) requests are
// spaced out for a minute and the limited request is retried once after a pause; if it is still limited, it
// throws (fail closed, as above).
const GOPLUS = { spacingMs: 1000, retryMs: 1500, spacedForMs: 60_000 };
let spacedUntil = 0, lastAt = 0, queue = Promise.resolve();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function goplusGet(url) {
  if (Date.now() < spacedUntil) {
    const turn = queue.then(async () => { const w = lastAt + GOPLUS.spacingMs - Date.now(); if (w > 0) await sleep(w); lastAt = Date.now(); });
    queue = turn.catch(() => {});
    await turn;
  }
  let d = await getJSON(url);
  if (d?.code === 4029) {
    spacedUntil = Date.now() + GOPLUS.spacedForMs;
    await sleep(GOPLUS.retryMs);
    lastAt = Date.now();
    d = await getJSON(url);
  }
  return d;
}
export async function tokenSecurity(chain, address) {
  const c = CHAINS[chain];
  if (!c) throw new Error(`Unsupported chain "${chain}"`);
  const d = await goplusGet(`https://api.gopluslabs.io/api/v1/token_security/${c.id}?contract_addresses=${address}`);
  return goplusResult(d, 'token security')[address.toLowerCase()] ?? null;
}
// Successful address lookups are cached in this process for 10 minutes, so a loop of small payments to the
// same counterparty does not hit the rate limit. Failures and "unavailable" are never cached.
const REPUTATION_TTL_MS = 10 * 60 * 1000;
const reputationCache = new Map();
export async function addressSecurity(address) {
  const key = String(address).toLowerCase();
  const hit = reputationCache.get(key);
  if (hit && Date.now() - hit.at < REPUTATION_TTL_MS) return { ...hit.result };
  const result = goplusResult(await goplusGet(`https://api.gopluslabs.io/api/v1/address_security/${address}`), 'address security');
  reputationCache.set(key, { at: Date.now(), result });
  if (reputationCache.size > 5000) reputationCache.delete(reputationCache.keys().next().value);
  return { ...result };
}
/** Test hook: empties the reputation cache and the rate-limit spacing. */
export function resetReputationCache() { reputationCache.clear(); spacedUntil = 0; lastAt = 0; }
