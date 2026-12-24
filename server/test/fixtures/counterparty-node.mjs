// Test fixture: a JSON-RPC node that answers eth_blockNumber and eth_getLogs from a recorded log set
// (test/fixtures/counterparty/*.json, or logs a test builds), filtering by block range, emitter address and topics the
// way a node does. Nothing leaves this process. Behaviours a real RPC has, by option:
//   rangeLimit: n        ranges wider than n blocks are refused with "block range is too large, maximum <n>"
//   resultLimit: n       an answer with more than n logs is refused with "query returned more than <n> results"
//   addressRequired      a query without an address filter is refused ("specify an address")
//   archiveBelow: b      logs before block b are refused as pruned (HTTP 403, as publicnode answers)
//   delayMs: ms          every answer waits this long; hang: eth_getLogs never answers
//   down                 every call fails ("fetch failed")
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'counterparty');
const lc = (s) => String(s ?? '').toLowerCase();

/** A recorded fixture by name: { chain, head (number), wallet, logs }. */
export function loadFixture(name) {
  const f = JSON.parse(fs.readFileSync(path.join(DIR, `${name}.json`), 'utf8'));
  return { ...f, head: Number(BigInt(f.head)) };
}

export function fixtureNode({ head, logs = [] }, o = {}) {
  const stats = { calls: 0, getLogs: 0, blockNumber: 0, ranges: [], inflight: 0, maxInflight: 0, byWallet: new Map(), maxWallets: 0 };
  const active = new Map(); // wallet topic -> in-flight requests
  const err = (message, extra = {}) => Object.assign(new Error(`RPC error: ${message}`), extra);
  const matchTopic = (want, have) => want == null || (Array.isArray(want) ? want.map(lc).includes(lc(have)) : lc(want) === lc(have));
  async function rpc(chain, method, params = []) {
    stats.calls++;
    if (o.down) throw Object.assign(new Error('fetch failed'), { name: 'TypeError' });
    if (method === 'eth_blockNumber') { stats.blockNumber++; if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs)); return '0x' + head.toString(16); }
    if (method !== 'eth_getLogs') throw err(`method ${method} not found`, { code: -32601 });
    stats.getLogs++;
    const q = params[0] ?? {};
    const key = lc(q.topics?.[1] ?? q.topics?.[2] ?? '');
    active.set(key, (active.get(key) ?? 0) + 1);
    stats.inflight++; stats.maxInflight = Math.max(stats.maxInflight, stats.inflight); stats.maxWallets = Math.max(stats.maxWallets, active.size);
    try {
      if (o.hang) await new Promise(() => {});
      if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
      const from = Number(BigInt(q.fromBlock)), to = Number(BigInt(q.toBlock));
      stats.ranges.push([from, to]);
      if (o.addressRequired && !q.address) throw err('please specify an address in your request');
      if (o.rangeLimit && to - from + 1 > o.rangeLimit) throw err(`block range is too large, maximum ${o.rangeLimit}`, { code: -32602 });
      if (o.archiveBelow != null && from < o.archiveBelow) throw Object.assign(new Error('api.example responded 403'), { status: 403 });
      const addrs = q.address ? (Array.isArray(q.address) ? q.address : [q.address]).map(lc) : null;
      const out = logs.filter((l) => {
        const b = Number(BigInt(l.blockNumber));
        if (b < from || b > to) return false;
        if (addrs && !addrs.includes(lc(l.address))) return false;
        return (q.topics ?? []).every((t, i) => matchTopic(t, l.topics?.[i]));
      });
      if (o.resultLimit && out.length > o.resultLimit) throw err(`query returned more than ${o.resultLimit} results`, { code: -32005 });
      return out.map((l) => ({ ...l, topics: [...l.topics] }));
    } finally {
      stats.inflight--;
      const n = active.get(key) - 1;
      if (n) active.set(key, n); else active.delete(key);
    }
  }
  return { rpc, stats };
}
