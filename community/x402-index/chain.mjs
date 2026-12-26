#!/usr/bin/env node
// x402 Endpoint Facts, step 3 of 4: read-only public chain facts for each pay-to address (Base first).
//
// For every distinct payTo that a probed endpoint advertised on Base (eip155:8453), from a public JSON-RPC endpoint:
//   - payers_24h / transfers_24h: distinct senders and number of USDC Transfer logs TO the payTo in the last 24 hours,
//     read in ascending chunks of at most 50,000 blocks (the public node's eth_getLogs limit; halved on a range error);
//   - age, by checkpoints: the payTo's USDC balance and nonce at the blocks 30, 7 and 1 day(s) back (oldest
//     first, stopping at the first checkpoint where either is above zero). In use at a checkpoint: it existed then, so
//     age_days is a LOWER BOUND from that checkpoint (older_than_at). In use at none of them: the earliest USDC
//     Transfer it received in the last 24 hours (from the payer scan) is its first_seen_block, exact. Neither: unknown;
//   - is_contract: whether the payTo has code now.
// Why checkpoints and not a full log scan: Base makes a block every 0.2 s (432,000 a day) and public nodes answer
// eth_getLogs for at most 50,000 blocks, so scanning 30 days of logs would cost about 260 calls per address. The
// checkpoint method can only make an address look YOUNGER than it is (a lower bound, or an address that held USDC
// before a checkpoint, emptied it through signed authorizations and never sent a transaction itself), never older.
// Checkpoint blocks are found by timestamp (secant search, within 2 minutes) once per run and shared by all addresses.
// The public node keeps about 13 million blocks of state (roughly a month), so the oldest checkpoint is 30 days; a
// checkpoint it cannot answer is skipped and noted.
//
// RPC cost, bounded and counted: per run at most 4 + 3 x 16 = 52 calls (chain id, latest block and its time, a rate
// sample, then the search for the three checkpoints; the 1-day checkpoint is also the start of the 24-hour window);
// per new address at most 1 (code) + 6 (checkpoints) + 9 (24-hour window at 0.2 s blocks) + 1 (first-seen time) = 17;
// per address already in the index 9 plus 2 per checkpoint older than its known lower bound. Hard caps: --max-calls per run (default 1500)
// and 30 per address; at least 250 ms between calls. When a cap is hit, the facts it would have read are null.
//
// Usage: node community/x402-index/chain.mjs [--rpc https://base-rpc.publicnode.com] [--max-calls 1500]
//                                           [--probe work/probe.json] [--index site/x402-index/index.json] [--out work/chain.json]
import path from 'node:path';
import { args, readJson, writeJson, isMain, sleep, lc, isAddress, isBurnPayTo, isBaseNetwork, padTopic, topicAddress, BASE, TRANSFER_TOPIC, WORK_DIR, SITE_DIR, UA, METHOD_VERSION } from './lib.mjs';

export const DEFAULTS = {
  maxCalls: 1500, perAddressCalls: 30, chunk: 50_000, minChunk: 1000, minIntervalMs: 250,
  windowHours: 24, checkpointsDays: [30, 7, 1], searchTolS: 120, searchIter: 16,
};
const hex = (n) => '0x' + n.toString(16);

/** JSON-RPC client: counts every call, refuses past the budget, spaces calls by minIntervalMs. */
export function rpcClient({ url = BASE.defaultRpc, fetchImpl = globalThis.fetch, maxCalls = DEFAULTS.maxCalls, minIntervalMs = DEFAULTS.minIntervalMs, wait = sleep, clock = Date.now } = {}) {
  let calls = 0, last = null, id = 0;
  const byMethod = {};
  async function call(method, params) {
    if (calls >= maxCalls) throw Object.assign(new Error(`RPC call budget of ${maxCalls} exhausted`), { code: 'EBUDGET' });
    const t = clock();
    if (last != null && last + minIntervalMs > t) await wait(last + minIntervalMs - t);
    last = clock();
    calls++;
    byMethod[method] = (byMethod[method] ?? 0) + 1;
    const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(20_000) });
    const text = await r.text();
    let j;
    try { j = JSON.parse(text); } catch { throw new Error(`rpc ${method}: HTTP ${r.status}`); }
    if (j.error) throw Object.assign(new Error(`rpc ${method}: ${String(j.error.message ?? 'error').slice(0, 160)}`), { rpcCode: j.error.code });
    return j.result;
  }
  return { call, get calls() { return calls; }, byMethod, maxCalls, url };
}

const RANGE_ERR = /range|too (many|large|big)|exceed|limited to|more than \d+ (results|logs)|response size/i;
/**
 * eth_getLogs over [from, to] in ascending windows of `chunk` blocks (halved on a range error, down to minChunk).
 * `budget.left` counts this address's calls.
 * @returns {{logs: object[], complete: boolean}}
 */
export async function scanLogs(rpc, filter, from, to, { chunk = DEFAULTS.chunk, minChunk = DEFAULTS.minChunk, budget } = {}) {
  const logs = [];
  let size = chunk, b = from;
  while (b <= to) {
    if (budget && budget.left <= 0) return { logs, complete: false };
    const e = Math.min(to, b + size - 1);
    let res;
    try {
      if (budget) budget.left--;
      res = await rpc.call('eth_getLogs', [{ ...filter, fromBlock: hex(b), toBlock: hex(e) }]);
    } catch (err) {
      if (err.code === 'EBUDGET') return { logs, complete: false };
      if (RANGE_ERR.test(err.message) && size > minChunk) { size = Math.max(minChunk, Math.floor(size / 2)); continue; }
      throw err;
    }
    if (!Array.isArray(res)) throw new Error('eth_getLogs returned no list');
    logs.push(...res);
    b = e + 1;
  }
  return { logs, complete: true };
}

/**
 * The block closest to unix time `target` (seconds): first a block older than the target is found (a guess from the
 * block rate near the head, going further back if needed, or toward the head when the node does not keep that
 * history), then the bracket is narrowed by interpolation, with a bisection step whenever one side stops moving (the
 * block time changed over the years, so interpolation alone can crawl). At most `iter` timestamp reads; stops within
 * `tolS` seconds. @returns {Promise<{block: number, ts: number}>}
 */
export async function blockAtTime(tsOf, target, { latest, latestTs, rate, iter = DEFAULTS.searchIter, tolS = DEFAULTS.searchTolS } = {}) {
  let hi = { block: latest, ts: latestTs }, lo = null;
  if (target >= latestTs) return hi;
  let g = Math.max(0, Math.round(latest - (latestTs - target) * rate));
  let i = 0, oldest = 0; // `oldest`: blocks below it are not served by this node
  const read = async (b) => { try { return await tsOf(b); } catch (e) { if (e.code === 'EBUDGET') throw e; return null; } };
  for (; i < iter && !lo; i++) {
    const t = await read(g);
    if (t == null) { oldest = g + 1; g = Math.round((g + hi.block) / 2); continue; }
    if (Math.abs(t - target) <= tolS) return { block: g, ts: t };
    if (t < target) lo = { block: g, ts: t };
    else { hi = { block: g, ts: t }; if (g <= oldest) break; g = Math.max(oldest, Math.round(g - Math.max(1, (t - target) * rate * 2))); }
  }
  if (!lo) return hi;
  let lastSide = null, same = 0;
  for (; i < iter && hi.block - lo.block > 1; i++) {
    let m = Math.round(lo.block + (target - lo.ts) * (hi.block - lo.block) / Math.max(1, hi.ts - lo.ts));
    if (same >= 2 || m <= lo.block || m >= hi.block) { m = Math.round((lo.block + hi.block) / 2); same = 0; }
    const t = await read(m);
    if (t == null) break;
    if (Math.abs(t - target) <= tolS) return { block: m, ts: t };
    const side = t < target ? 'lo' : 'hi';
    same = side === lastSide ? same + 1 : 0;
    lastSide = side;
    if (side === 'lo') lo = { block: m, ts: t }; else hi = { block: m, ts: t };
  }
  return Math.abs(lo.ts - target) <= Math.abs(hi.ts - target) ? lo : hi;
}

const blockOf = (l) => parseInt(l.blockNumber, 16);

/** Distinct Base pay-to addresses advertised by probed endpoints, in probe order. A burn or zero address is not read. */
export function basePayTos(probeDoc) {
  const out = [];
  for (const r of probeDoc?.results ?? []) for (const o of r.accepts ?? []) if (isBaseNetwork(o.network) && isAddress(o.pay_to) && !isBurnPayTo(o.pay_to) && !out.includes(lc(o.pay_to))) out.push(lc(o.pay_to));
  return out;
}

/**
 * Facts for one address. Never throws: an RPC failure leaves what it could not read null, with a note.
 * `points`: the checkpoints [{days, block, at}] oldest first; `win`: {from, to} block range of the last 24 hours.
 */
export async function payToFacts(rpc, addr, { points, win, isoOf, cached = null, chunk = DEFAULTS.chunk, perAddressCalls = DEFAULTS.perAddressCalls } = {}) {
  const budget = { left: perAddressCalls };
  const filter = { address: BASE.usdc, topics: [TRANSFER_TOPIC, null, padTopic(addr)] };
  const out = {
    chain: BASE.chain, address: lc(addr), as_of_block: win.to, window_blocks: { from: win.from, to: win.to },
    payers_24h: null, transfers_24h: null, is_contract: cached?.is_contract ?? null,
    first_seen_block: cached?.first_seen_block ?? null, first_seen_at: cached?.first_seen_at ?? null,
    older_than_block: cached?.older_than_block ?? null, older_than_at: cached?.older_than_at ?? null,
    not_in_use_at: cached?.not_in_use_at ?? null, notes: [],
  };
  const startCalls = rpc.calls;
  try {
    const w = await scanLogs(rpc, filter, win.from, win.to, { chunk, budget });
    if (w.complete) {
      out.payers_24h = new Set(w.logs.map((l) => topicAddress(l.topics?.[1] ?? '0x'))).size;
      out.transfers_24h = w.logs.length;
    } else out.notes.push('24-hour window not fully read (call budget)');
    if (out.is_contract == null && budget.left > 0) { budget.left--; const code = await rpc.call('eth_getCode', [addr, hex(win.to)]); out.is_contract = typeof code === 'string' && code !== '0x' && code !== '0x0'; }
    // checkpoints older than what is already known, oldest first; the first one in use gives the lower bound
    const known = out.older_than_at ? Date.parse(out.older_than_at) : out.first_seen_at ? Date.parse(out.first_seen_at) : Infinity;
    let inUse = null, checkedAll = true;
    for (const p of points) {
      if (Date.parse(p.at) >= known) break;
      if (budget.left < 2) { checkedAll = false; out.notes.push('age checkpoints not all read (call budget)'); break; }
      budget.left -= 2;
      let nonce, bal;
      try {
        nonce = BigInt(await rpc.call('eth_getTransactionCount', [addr, hex(p.block)]));
        bal = BigInt(await rpc.call('eth_call', [{ to: BASE.usdc, data: '0x70a08231' + lc(addr).slice(2).padStart(64, '0') }, hex(p.block)]) || '0x0');
      } catch (e) { if (e.code === 'EBUDGET') throw e; checkedAll = false; out.notes.push(`checkpoint ${p.days}d not readable (${String(e.message).slice(0, 80)})`); continue; }
      if (nonce > 0n || bal > 0n) { inUse = p; break; }
      out.not_in_use_at = p.at;
    }
    if (inUse) { out.older_than_block = inUse.block; out.older_than_at = inUse.at; out.first_seen_block = null; out.first_seen_at = null; }
    else if (known === Infinity) {
      if (checkedAll && w.complete && w.logs.length) {
        const first = Math.min(...w.logs.map(blockOf));
        if (budget.left > 0) { budget.left--; out.first_seen_block = first; out.first_seen_at = await isoOf(first); }
        else out.notes.push('first-seen time not read (call budget)');
      } else if (checkedAll && w.complete) out.notes.push('no USDC balance or nonce at any checkpoint and no USDC received in the last 24 hours: age unknown');
    }
  } catch (e) {
    out.notes.push(e.code === 'EBUDGET' ? 'run call budget exhausted' : `rpc error: ${String(e.message).slice(0, 120)}`);
  }
  out.calls = rpc.calls - startCalls;
  if (!out.notes.length) delete out.notes;
  return out;
}

export async function chainFacts({ probeDoc, prevIndex = null, rpc, chunk = DEFAULTS.chunk, perAddressCalls = DEFAULTS.perAddressCalls, checkpointsDays = DEFAULTS.checkpointsDays, windowHours = DEFAULTS.windowHours, now = () => new Date(), log = () => {} } = {}) {
  const addrs = basePayTos(probeDoc);
  const out = { method_version: METHOD_VERSION, chain: BASE.chain, chain_id: BASE.chainId, rpc: rpc.url, generated_at: now().toISOString(), params: { max_calls: rpc.maxCalls, per_address_calls: perAddressCalls, chunk_blocks: chunk, window_hours: windowHours, checkpoints_days: checkpointsDays }, latest_block: null, latest_at: null, checkpoints: [], window: null, addresses: addrs.length, results: {}, error: null, calls: 0 };
  if (!addrs.length) return out;
  const tsCache = new Map();
  const tsOf = async (b) => {
    if (!tsCache.has(b)) { const blk = await rpc.call('eth_getBlockByNumber', [hex(b), false]); tsCache.set(b, parseInt(blk.timestamp, 16)); }
    return tsCache.get(b);
  };
  const isoOf = async (b) => new Date((await tsOf(b)) * 1000).toISOString();
  try {
    const cid = parseInt(await rpc.call('eth_chainId', []), 16);
    if (cid !== BASE.chainId) throw new Error(`RPC chain id ${cid} is not Base (${BASE.chainId})`);
    const latest = parseInt(await rpc.call('eth_blockNumber', []), 16);
    const latestTs = await tsOf(latest);
    out.latest_block = latest;
    out.latest_at = new Date(latestTs * 1000).toISOString();
    const sampleBack = Math.min(latest, 100_000);
    const sampleTs = await tsOf(latest - sampleBack);
    const rate = sampleBack / Math.max(1, latestTs - sampleTs); // blocks per second near the head
    const at = (days) => blockAtTime(tsOf, latestTs - days * 86_400, { latest, latestTs, rate });
    const missed = [];
    for (const d of [...checkpointsDays].sort((a, b) => b - a)) {
      const p = await at(d);
      // a checkpoint the search could not bring within 6 hours of its target (history the node does not keep) is skipped
      if (Math.abs(p.ts - (latestTs - d * 86_400)) > 6 * 3600) { missed.push(d); continue; }
      out.checkpoints.push({ days: d, block: p.block, at: new Date(p.ts * 1000).toISOString() });
    }
    if (missed.length) out.checkpoints_skipped = missed;
    const wp = out.checkpoints.find((p) => p.days === windowHours / 24) ?? await at(windowHours / 24).then((p) => ({ block: p.block, at: new Date(p.ts * 1000).toISOString() }));
    const w = { block: wp.block, at: wp.at };
    out.window = { from: w.block, to: latest, from_at: w.at, to_at: out.latest_at };
    const prev = prevIndex?.pay_to ?? {};
    for (const a of addrs) {
      const c = prev[`base:${a}`];
      const cached = c && typeof c === 'object' ? { is_contract: c.is_contract ?? null, first_seen_block: c.first_seen_block ?? null, first_seen_at: c.first_seen_at ?? null, older_than_block: c.older_than_block ?? null, older_than_at: c.older_than_at ?? null, not_in_use_at: c.not_in_use_at ?? null } : null;
      if (rpc.calls >= rpc.maxCalls) { out.results[a] = { chain: BASE.chain, address: a, ...(cached ?? {}), notes: ['not read: run call budget exhausted'] }; continue; }
      const f = await payToFacts(rpc, a, { points: out.checkpoints, win: { from: w.block, to: latest }, isoOf, cached, chunk, perAddressCalls });
      out.results[a] = f;
      log(`${a}: payers_24h ${f.payers_24h ?? '?'} · transfers_24h ${f.transfers_24h ?? '?'} · ${f.first_seen_block != null ? `first seen ${f.first_seen_at}` : f.older_than_block != null ? `in use at ${f.older_than_at}` : 'age unknown'} · ${f.calls} call(s)${f.notes ? ` · ${f.notes.join('; ')}` : ''}`);
    }
  } catch (e) {
    out.error = String(e.message).slice(0, 200);
  }
  out.calls = rpc.calls;
  out.calls_by_method = { ...rpc.byMethod };
  return out;
}

if (isMain(import.meta.url)) {
  const a = args();
  const probeDoc = readJson(path.resolve(a.probe ?? path.join(WORK_DIR, 'probe.json')));
  if (!probeDoc) { console.error('no probe file: run probe.mjs first (or pass --probe <file>)'); process.exit(2); }
  const prevIndex = readJson(path.resolve(a.index ?? path.join(SITE_DIR, 'index.json')));
  const rpc = rpcClient({ url: a.rpc ?? process.env.X402_INDEX_RPC ?? BASE.defaultRpc, maxCalls: Number(a['max-calls'] ?? DEFAULTS.maxCalls) });
  const out = a.out ? path.resolve(a.out) : path.join(WORK_DIR, 'chain.json');
  const res = await chainFacts({ probeDoc, prevIndex, rpc, log: (l) => console.log(l) });
  writeJson(out, res);
  console.log(`${res.addresses} Base pay-to address(es), ${res.calls} RPC call(s) of ${rpc.maxCalls}${res.error ? ` · error: ${res.error}` : ''} → ${path.relative(process.cwd(), out)}`);
}
