// In-memory JSON-RPC that serves a synthetic chain from a fixture file. Used by the tests and by
// `compute.mjs --offline-fixture`, so the exact same indexer/compute code path runs with no network.
//
// Fixture shape:
// {
//   "chainId": 4663, "head": 1000, "genesisTime": 1767225600, "blockTime": 1,
//   "timestamps": { "<block>": <unix seconds> }        optional overrides
//   "logs": [ { "block": 10, "logIndex": 0, "from": "0x..", "to": "0x..", "value": "123" } ],
//   "code": { "0xaddr": "0x6080..." },                  addresses with bytecode (others are EOAs)
//   "config": { ...overrides merged over rewards/config.json }
// }
import { TRANSFER_TOPIC, ZERO, lc } from './lib.mjs';

const hex = (n) => '0x' + BigInt(n).toString(16);
const pad = (a) => '0x' + '0'.repeat(24) + lc(a).slice(2);

export function fixtureRpc(fx, { token } = {}) {
  const tokenAddr = lc(token || fx.config?.token || '0x5be29ba60b02e87e50c50b7a75b28cba204ab986');
  const ts = (n) => (fx.timestamps?.[n] ?? fx.genesisTime + n * (fx.blockTime ?? 1));
  const logs = (fx.logs || []).map((l) => ({ ...l, from: lc(l.from), to: lc(l.to), value: BigInt(l.value) }));
  const calls = { count: 0, byMethod: {} };
  const num = (b) => (b === 'latest' || b === undefined ? fx.head : Number(BigInt(b)));
  const handlers = {
    eth_chainId: () => hex(fx.chainId ?? 4663),
    eth_blockNumber: () => hex(fx.head),
    eth_getBlockByNumber: ([b]) => { const n = num(b); return n > fx.head ? null : { number: hex(n), timestamp: hex(ts(n)) }; },
    eth_getLogs: ([f]) => {
      const from = Number(BigInt(f.fromBlock)); const to = Number(BigInt(f.toBlock));
      if (fx.maxLogRange && to - from + 1 > fx.maxLogRange) throw new Error('query exceeds max block range');
      if (lc(f.address) !== tokenAddr || (f.topics?.[0] && lc(f.topics[0]) !== TRANSFER_TOPIC)) return [];
      return logs.filter((l) => l.block >= from && l.block <= to).map((l) => ({
        address: tokenAddr, blockNumber: hex(l.block), logIndex: hex(l.logIndex),
        transactionHash: '0x' + (l.tx || `${l.block}`.padStart(8, '0') + `${l.logIndex}`.padStart(8, '0')).replace(/^0x/, '').padEnd(64, '0'),
        topics: [TRANSFER_TOPIC, pad(l.from), pad(l.to)], data: hex(l.value), removed: false,
      }));
    },
    eth_getCode: ([a]) => fx.code?.[lc(a)] ?? Object.entries(fx.code || {}).find(([k]) => lc(k) === lc(a))?.[1] ?? '0x',
    eth_call: ([c, b]) => {
      if (lc(c.to) === tokenAddr && c.data === '0x18160ddd') {
        const n = num(b); let s = 0n;
        for (const l of logs) if (l.block <= n) { if (l.from === ZERO) s += l.value; if (l.to === ZERO) s -= l.value; }
        return '0x' + s.toString(16).padStart(64, '0');
      }
      throw new Error('execution reverted');
    },
  };
  return {
    calls,
    async request({ method, params = [] }) {
      calls.count++; calls.byMethod[method] = (calls.byMethod[method] || 0) + 1;
      const h = handlers[method];
      if (!h) throw new Error(`fixture rpc: unsupported method ${method}`);
      return h(params);
    },
  };
}
