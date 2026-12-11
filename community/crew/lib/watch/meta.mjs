// Token metadata and USD prices for Wallet Watch alerts.
// Prices: the same sources and order as the MCP server's usdPrices (server/src/onchain.js): DefiLlama first, CoinGecko
// as fallback (DefiLlama has no Robinhood Chain index, so Robinhood ERC-20s go to CoinGecko's "robinhood" platform).
// Only curated tokens (chains.mjs, from server TOKENS) and the native coin are priced: anyone can deploy a token and
// give it a price on some pool, so an unknown token never counts toward a large-outflow alert.
// A fresh price is reused for 5 minutes; when both sources fail, the last known price is used for up to 24 hours,
// and a curated stablecoin (USDC, USDT, DAI) falls back to $1.

import { cleanError } from './rpc.mjs';

const lc = (s) => String(s ?? '').toLowerCase();
export const NATIVE = 'native';

export function makePricer({ getJSON, now = Date.now, freshMs = 5 * 60_000, staleMs = 24 * 3600_000, log = () => {} }) {
  const cache = new Map(); // `${chain}:${token}` -> { usd, at }
  const stats = { requests: 0, failures: 0 };

  /** USD prices for `tokens` (curated addresses or NATIVE) on chain `c`. @returns {Promise<Map<string, number>>} */
  async function prices(c, tokens) {
    const want = [...new Set(tokens.map((t) => (t === NATIVE ? NATIVE : lc(t))))].filter((t) => t === NATIVE || c.tokens.has(t));
    const out = new Map();
    const missing = [];
    for (const t of want) {
      const hit = cache.get(`${c.key}:${t}`);
      if (hit && now() - hit.at < freshMs) out.set(t, hit.usd); else missing.push(t);
    }
    if (missing.length) {
      const got = new Map();
      const llamaKey = (t) => (t === NATIVE ? `coingecko:${c.nativeCg}` : `${c.llamaChain}:${t}`);
      const llama = c.llamaChain ? missing : missing.filter((t) => t === NATIVE);
      if (llama.length) {
        try {
          stats.requests++;
          const d = await getJSON(`https://coins.llama.fi/prices/current/${llama.map(llamaKey).join(',')}`);
          for (const t of llama) { const p = d?.coins?.[llamaKey(t)]?.price; if (typeof p === 'number' && p > 0 && Number.isFinite(p)) got.set(t, p); }
        } catch (e) { stats.failures++; log(`prices: DefiLlama failed (${cleanError(e?.message)})`); }
      }
      const left = missing.filter((t) => !got.has(t));
      const erc = left.filter((t) => t !== NATIVE);
      if (left.includes(NATIVE)) {
        try {
          stats.requests++;
          const d = await getJSON(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(c.nativeCg)}&vs_currencies=usd`);
          const p = d?.[c.nativeCg]?.usd;
          if (typeof p === 'number' && p > 0) got.set(NATIVE, p);
        } catch (e) { stats.failures++; log(`prices: CoinGecko failed (${cleanError(e?.message)})`); }
      }
      if (erc.length && c.cgPlatform) {
        try {
          stats.requests++;
          const d = await getJSON(`https://api.coingecko.com/api/v3/simple/token_price/${c.cgPlatform}?contract_addresses=${erc.join(',')}&vs_currencies=usd`);
          for (const [k, v] of Object.entries(d || {})) if (typeof v?.usd === 'number' && v.usd > 0 && erc.includes(lc(k))) got.set(lc(k), v.usd);
        } catch (e) { stats.failures++; log(`prices: CoinGecko failed (${cleanError(e?.message)})`); }
      }
      for (const t of missing) {
        if (got.has(t)) { cache.set(`${c.key}:${t}`, { usd: got.get(t), at: now() }); out.set(t, got.get(t)); continue; }
        const old = cache.get(`${c.key}:${t}`);
        if (old && now() - old.at < staleMs) out.set(t, old.usd);
        else if (t !== NATIVE && c.tokens.get(t)?.stable) out.set(t, 1);
      }
    }
    return out;
  }
  return { prices, stats };
}

/* ---------- token metadata ---------- */

function decodeString(hex) {
  const h = lc(hex).replace(/^0x/, '');
  if (!h || !/^[0-9a-f]*$/.test(h)) return null;
  try {
    let bytes;
    if (h.length >= 128) { // ABI string: offset, length, data
      const off = Number(BigInt('0x' + h.slice(0, 64))) * 2;
      const len = Number(BigInt('0x' + h.slice(off, off + 64)));
      if (!Number.isSafeInteger(len) || len > 256) return null;
      bytes = h.slice(off + 64, off + 64 + len * 2);
    } else bytes = h.slice(0, 64).replace(/(00)+$/, ''); // bytes32 symbol (old tokens)
    const arr = new Uint8Array((bytes.match(/../g) || []).map((b) => parseInt(b, 16)));
    return new TextDecoder('utf-8', { fatal: false }).decode(arr).replace(/\0/g, '') || null;
  } catch { return null; }
}

/**
 * Token info for alert text: curated tokens from the list, others read on-chain (symbol and decimals, cached).
 * The symbol of a non-curated token is attacker-controlled: format.mjs shows it through untrusted().
 */
export function makeTokenInfo({ max = 5000 } = {}) {
  const cache = new Map();
  return async function tokenInfo(c, rpc, address, { withSupply = false } = {}) {
    const a = lc(address);
    const cur = c.tokens.get(a);
    if (cur && !withSupply) return { address: a, symbol: cur.symbol, decimals: cur.decimals, curated: true };
    const key = `${c.key}:${a}:${withSupply ? 1 : 0}`;
    if (cache.has(key)) return cache.get(key);
    const call = (data) => rpc.call('eth_call', [{ to: a, data }, 'latest']).catch(() => null);
    const [sym, dec, supply] = await Promise.all([cur ? null : call('0x95d89b41'), cur ? null : call('0x313ce567'), withSupply ? call('0x18160ddd') : null]);
    let decimals = cur ? cur.decimals : null;
    if (!cur && typeof dec === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(dec)) { const d = Number(BigInt(dec)); if (d <= 36) decimals = d; }
    let totalSupply = null;
    if (typeof supply === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(supply)) totalSupply = BigInt(supply);
    const info = { address: a, symbol: cur ? cur.symbol : decodeString(sym) ?? '?', decimals, curated: !!cur, totalSupply };
    cache.set(key, info);
    if (cache.size > max) cache.delete(cache.keys().next().value);
    return info;
  };
}
