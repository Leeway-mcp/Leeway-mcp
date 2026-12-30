// Test fixture: a JSON-RPC node for Allowance Guard that answers from a recorded set (test/fixtures/allowances/*.json):
// eth_blockNumber, eth_getBlockByNumber, eth_getLogs (filtered by block range, emitter address and topics the way a
// node does), eth_call (recorded answers by `to` + calldata; a recorded contract answers any other read with a zero
// word, as a token answers allowance() for a pair it never saw; no code answers "0x"), eth_getCode. Every answer has
// the shape a real node returns (hex strings, log objects). Nothing leaves this process. Behaviours, by option:
//   addressRequired   a log query without an address filter is refused ("specify an address", base-rpc.publicnode.com)
//   rangeLimit: n     wider ranges are refused with "block range is too large, maximum <n>"
//   archiveBelow: b   logs before block b are refused with HTTP 403 (publicnode's archive limit)
//   down              every call fails ("fetch failed")
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'allowances');
const lc = (s) => String(s ?? '').toLowerCase();
const ZERO_WORD = '0x' + '0'.repeat(64);

/** A recorded fixture: { chain, head, headTime, blockTime, wallet, logs, calls: [{to, data, result}], code: {addr: hex} }. */
export function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(DIR, `${name}.json`), 'utf8'));
}

export function fixtureNode(f, o = {}) {
  const head = Number(BigInt(f.head));
  const stats = { calls: 0, byMethod: {}, getLogs: [], hosts: new Set() };
  const calls = new Map((f.calls || []).map((c) => [`${lc(c.to)}:${lc(c.data)}`, c.result]));
  const contracts = new Set([...Object.keys(f.code || {}).filter((a) => lc(f.code[a]) !== '0x').map(lc), ...(f.calls || []).map((c) => lc(c.to))]);
  const err = (message, extra = {}) => Object.assign(new Error(`RPC error: ${message}`), extra);
  const matchTopic = (want, have) => want == null || (Array.isArray(want) ? want.map(lc).includes(lc(have)) : lc(want) === lc(have));
  const timeOf = (n) => f.headTime - (head - n) * f.blockTime;
  async function rpc(chain, method, params = []) {
    stats.calls++; stats.byMethod[method] = (stats.byMethod[method] || 0) + 1;
    if (o.down) throw Object.assign(new Error('fetch failed'), { name: 'TypeError' });
    if (chain !== f.chain) throw err(`fixture is for ${f.chain}, asked ${chain}`);
    if (method === 'eth_blockNumber') return '0x' + head.toString(16);
    if (method === 'eth_getBlockByNumber') {
      const n = params[0] === 'latest' ? head : Number(BigInt(params[0]));
      if (n > head || n < 0) return null;
      return { number: '0x' + n.toString(16), timestamp: '0x' + timeOf(n).toString(16), hash: '0x' + n.toString(16).padStart(64, '0'), transactions: [] };
    }
    if (method === 'eth_getCode') return f.code?.[lc(params[0])] ?? '0x';
    if (method === 'eth_call') {
      const q = params[0] ?? {};
      const k = `${lc(q.to)}:${lc(q.data)}`;
      if (calls.has(k)) { const r = calls.get(k); if (r && typeof r === 'object' && r.error) throw err(r.error, { code: 3 }); return r; }
      if (!contracts.has(lc(q.to))) return '0x';
      // Permit2 allowance(owner, token, spender) answers three words
      if (lc(q.data).startsWith('0x927da105')) return '0x' + '0'.repeat(192);
      return ZERO_WORD;
    }
    if (method !== 'eth_getLogs') throw err(`method ${method} not found`, { code: -32601 });
    const q = params[0] ?? {};
    const from = Number(BigInt(q.fromBlock)), to = Number(BigInt(q.toBlock));
    stats.getLogs.push({ from, to, address: q.address ?? null, topics0: q.topics?.[0] ?? null });
    if (o.addressRequired && !q.address) throw err('please specify an address in your request', { code: -32701 });
    if (o.rangeLimit && to - from + 1 > o.rangeLimit) throw err(`block range is too large, maximum ${o.rangeLimit}`, { code: -32602 });
    if (o.archiveBelow != null && from < o.archiveBelow) throw Object.assign(new Error('api.example responded 403'), { status: 403 });
    const addrs = q.address ? (Array.isArray(q.address) ? q.address : [q.address]).map(lc) : null;
    return (f.logs || []).filter((l) => {
      const b = Number(BigInt(l.blockNumber));
      if (b < from || b > to) return false;
      if (addrs && !addrs.includes(lc(l.address))) return false;
      return (q.topics ?? []).every((t, i) => matchTopic(t, l.topics?.[i]));
    }).map((l) => ({ ...l, topics: [...l.topics] }));
  }
  return { rpc, stats };
}

/** A price source in the recorded DefiLlama / CoinGecko answer shapes: { 'chain:token': usd }. */
export function fixturePrices(table = {}) {
  const asked = [];
  async function getJSON(url) {
    const u = new URL(url);
    asked.push(u.host);
    if (u.host === 'coins.llama.fi') {
      const keys = decodeURIComponent(u.pathname.replace('/prices/current/', '')).split(',');
      const coins = {};
      for (const k of keys) if (table[lc(k)] != null) coins[k] = { decimals: 6, symbol: 'X', price: table[lc(k)], timestamp: 1767000000, confidence: 0.99 };
      return { coins };
    }
    if (u.host === 'api.coingecko.com') return {};
    throw new Error(`unexpected host ${u.host}`);
  }
  return { getJSON, asked };
}
