// Test fixture: an eth_simulateV1 answer that models balances, so the balance reads simulateTx appends (0.7.5) see
// what each call moves. `logsFor(call)` returns the logs a node would trace for one call, or { logs, moves } where
// `moves` are balance changes the call makes WITHOUT any event ([asset, from, to, amount]; asset NATIVE for the coin).
// Balances follow the logs (ERC-20 / native Transfer, WETH Withdrawal / Deposit) and the moves, call after call.
// The balance reads are answered from that model:
//   - the native reader (an address given code by stateOverrides: return BALANCE(calldataload(0)))
//   - balanceOf(address) on any address
// Options: balanceReads 'ok' | 'unsupported' (code overrides ignored: the reader answers 0x) | 'revert' (every read
// reverts); noTraceTransfers (a node that ignores traceTransfers: the 0xeeee logs are dropped, balances still move);
// start(account, asset) (opening balance, default 10^30); result(call, logs) (extra fields for a call, e.g. a revert);
// nativeLogs 'eeee' (traceTransfers logs at 0xeeee, the default) | '7708' (EIP-7708 chains: the node reports native
// transfers at the system address 0xff..fe instead) | 'both' (each native transfer reported at both addresses).
// Several blockStateCalls (0.7.5: before-reads, transaction, after-reads) run in order on one state, as a node does;
// noCarryOver makes every block start from its own stateOverrides only (a node that drops state between blocks), and
// numbers 'gap' answers non-consecutive block numbers.
export const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
export const READER_CODE = '0x6000353160005260206000f3';
export const SYSTEM_7708 = '0xfffffffffffffffffffffffffffffffffffffffe';
const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const T_WITHDRAWAL = '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65';
const T_DEPOSIT = '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c';
const lc = (s) => String(s ?? '').toLowerCase();
const word = (n) => '0x' + BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0');
const topicAddr = (t) => '0x' + lc(t).slice(26);
const amountOf = (d) => BigInt(!d || d === '0x' ? 0 : '0x' + lc(d).slice(2, 66));

export function simulateV1Answer(params, logsFor = () => [], { balanceReads = 'ok', noTraceTransfers = false, start = () => 10n ** 30n, result = null, number = '0x10', nativeLogs = 'eeee', noCarryOver = false, numbers = 'consecutive' } = {}) {
  const ovOf = (b) => Object.fromEntries(Object.entries(b.stateOverrides || {}).map(([a, o]) => [lc(a), o || {}]));
  const first = ovOf(params[0].blockStateCalls[0]);
  let ov = first;
  const bal = new Map();
  const key = (a, t) => `${lc(a)} ${lc(t)}`;
  const get = (a, t) => {
    const k = key(a, t);
    if (!bal.has(k)) bal.set(k, lc(t) === NATIVE && first[lc(a)]?.balance != null ? BigInt(first[lc(a)].balance) : start(lc(a), lc(t)));
    return bal.get(k);
  };
  const move = (t, from, to, v) => { if (v <= 0n) return; bal.set(key(from, t), get(from, t) - v); bal.set(key(to, t), get(to, t) + v); };
  const apply = (logs) => {
    for (const l of logs) {
      const t0 = lc(l.topics?.[0]);
      if (t0 === T_TRANSFER && l.topics.length === 3) move(lc(l.address), topicAddr(l.topics[1]), topicAddr(l.topics[2]), amountOf(l.data));
      else if (t0 === T_WITHDRAWAL && l.topics.length === 2) { const s = topicAddr(l.topics[1]); bal.set(key(s, l.address), get(s, l.address) - amountOf(l.data)); }
      else if (t0 === T_DEPOSIT && l.topics.length === 2) { const s = topicAddr(l.topics[1]); bal.set(key(s, l.address), get(s, l.address) + amountOf(l.data)); }
    }
  };
  const show = (logs) => {
    if (!logs) return logs;
    const kept = noTraceTransfers ? logs.filter((l) => lc(l.address) !== NATIVE) : logs;
    if (nativeLogs === 'eeee' || noTraceTransfers) return kept;
    return kept.flatMap((l) => (lc(l.address) !== NATIVE ? [l] : nativeLogs === 'both' ? [l, { ...l, address: SYSTEM_7708 }] : [{ ...l, address: SYSTEM_7708 }]));
  };
  return params[0].blockStateCalls.map((bsc, bi) => {
  ov = noCarryOver || bi === 0 ? (bi === 0 ? first : ovOf(bsc)) : { ...ov, ...ovOf(bsc) };
  return { number: '0x' + (BigInt(number) + BigInt(bi) * (numbers === 'gap' ? 2n : 1n)).toString(16), calls: bsc.calls.map((c) => {
    const to = lc(c.to), d = lc(c.data || c.input || '0x');
    if (ov[to]?.code) {
      if (balanceReads === 'revert') return { status: '0x0', gasUsed: '0x5208', returnData: '0x', logs: [], error: { code: 3, message: 'execution reverted' } };
      if (balanceReads === 'ok' && lc(ov[to].code) === READER_CODE && d.length === 66) return { status: '0x1', gasUsed: '0xa28', returnData: word(get('0x' + d.slice(26), NATIVE)), logs: [] };
      return { status: '0x1', gasUsed: '0x5208', returnData: '0x', logs: [] }; // the override was ignored: an account without code
    }
    if (first[to]?.code) return { status: '0x1', gasUsed: '0x5208', returnData: '0x', logs: [] }; // its code did not carry over: an account without code
    if (d.startsWith('0x70a08231') && d.length === 74) {
      if (balanceReads === 'revert') return { status: '0x0', gasUsed: '0x5208', returnData: '0x', logs: [], error: { code: 3, message: 'execution reverted' } };
      return { status: '0x1', gasUsed: '0x2710', returnData: word(get('0x' + d.slice(34), to)), logs: [] };
    }
    const r = logsFor(c);
    const logs = Array.isArray(r) ? r : r?.logs ?? (r === undefined ? undefined : []);
    if (logs) apply(logs);
    for (const [t, from, dst, v] of (r && !Array.isArray(r) && r.moves) || []) move(lc(t), lc(from), lc(dst), BigInt(v));
    const shown = show(logs);
    return { status: '0x1', gasUsed: '0xc350', returnData: word(1), ...(shown !== undefined && { logs: shown }), ...(result ? result(c, logs) : {}) };
  }) };
  });
}
