// Leeway Crew Pass holding check: the LOWEST COMBINED balance of a member's linked wallets over the trailing window
// (72 hours by default), from public $LEEWAY Transfer logs plus a current balanceOf. Read-only.
//
// Why the minimum over a window: if only the balance at linking time counted, one bag of tokens could be passed from
// wallet to wallet to activate many passes. Here the tokens must stay put for the whole window.
//
// Method (all reads pinned to one head block per snapshot):
//   1. Transfer logs: the rewards indexer (community/rewards/indexer.mjs) keeps every $LEEWAY Transfer up to
//      head - confirmations in an on-disk cache, so hourly re-checks only fetch new blocks; the last few unconfirmed
//      blocks are fetched live on every snapshot and never cached.
//   2. The window start block: the first block whose timestamp is at or after now - window (search, cached times).
//   3. For a member's wallets W: current = sum of balanceOf(w) at the head block. Walking the window's transfers
//      backwards from there gives every combined balance the wallets had in the window; the lowest is windowMin.
//      Transfers are netted per transaction, so a router that takes and gives back tokens in one transaction does not
//      count as a dip, and a transfer between two of the member's own wallets changes nothing.
//   4. heldSince: when the current run at or above the threshold began (for the countdown to active).
// Exclusions: an excluded wallet counts as zero. A stale chain head (older than maxHeadLagSeconds) fails the snapshot.
import { createIndexer, httpRpc } from '../../rewards/indexer.mjs';
import { TRANSFER_TOPIC, decodeTransfer, sortLogs } from '../../rewards/lib.mjs';
import { lc } from './config.mjs';

const hex = (n) => '0x' + BigInt(n).toString(16);
export { httpRpc };

/**
 * @param {object} o
 * @param {{request: Function}} o.rpc   JSON-RPC client ({ request({ method, params }) }): httpRpc(url) or a test fixture
 * @param {object} o.cfg                normalised crew config
 * @param {string|null} o.cacheDir      Transfer-log cache directory (null: memory only)
 */
export function createHolding({ rpc, cfg, cacheDir = null, now = Date.now, log = () => {}, snapshotMaxAgeMs = 30_000 }) {
  const ix = createIndexer({ rpc, config: { token: cfg.token, chainId: cfg.chainId, deployBlock: cfg.deployBlock, confirmations: cfg.confirmations }, cacheDir, log });
  const times = new Map(); // block -> seconds (bounded)
  let verified = false; let lastStart = cfg.deployBlock; let snap = null; let inflight = null;

  async function call(method, params = []) {
    let err;
    for (let i = 0; i < 2; i++) {
      try { return await rpc.request({ method, params }); } catch (e) { err = e; if (i === 0) await new Promise((r) => setTimeout(r, 300)); }
    }
    throw new Error(`rpc ${method}: ${String(err?.shortMessage || err?.message || err).split('\n')[0].slice(0, 120)}`);
  }
  async function blockTime(n) {
    if (times.has(n)) return times.get(n);
    const b = await call('eth_getBlockByNumber', [hex(n), false]);
    if (!b || b.timestamp === undefined) throw new Error(`block ${n} not found`);
    const t = Number(BigInt(b.timestamp));
    if (times.size > 4096) times.delete(times.keys().next().value);
    times.set(n, t);
    return t;
  }
  /** First block in [deployBlock, head] with timestamp >= ts (interpolation and bisection, alternately). */
  async function blockAtOrAfter(ts, head, headTime) {
    if (headTime < ts) return head + 1;
    let lo = Math.min(Math.max(cfg.deployBlock, lastStart), head);
    let tLo = await blockTime(lo);
    if (tLo >= ts && lo > cfg.deployBlock) { lo = cfg.deployBlock; tLo = await blockTime(lo); }
    if (tLo >= ts) return lo;
    let hi = head; let tHi = headTime; let step = 0;
    while (hi - lo > 1) { // invariant: t(lo) < ts <= t(hi)
      let mid = step++ % 2 === 0 && tHi > tLo ? lo + Math.floor(((ts - tLo) / (tHi - tLo)) * (hi - lo)) : Math.floor((lo + hi) / 2);
      mid = Math.min(hi - 1, Math.max(lo + 1, mid));
      const tm = await blockTime(mid);
      if (tm >= ts) { hi = mid; tHi = tm; } else { lo = mid; tLo = tm; }
    }
    lastStart = hi;
    return hi;
  }

  async function build() {
    if (!verified) {
      const cid = Number(BigInt(await call('eth_chainId')));
      if (cid !== cfg.chainId) throw new Error(`RPC chain id ${cid} is not ${cfg.chainId}`);
      verified = true;
    }
    const head = Number(BigInt(await call('eth_blockNumber')));
    const headTime = await blockTime(head);
    const t = now();
    const lag = Math.floor(t / 1000) - headTime;
    if (lag > cfg.maxHeadLagSeconds) throw new Error(`the chain head is ${lag} s old (stale RPC)`);
    const safe = head - cfg.confirmations;
    if (safe >= cfg.deployBlock) await ix.syncLogs(safe);
    const from = Math.max(cfg.deployBlock, ix.indexedTo() + 1);
    const tailRaw = from <= head ? await call('eth_getLogs', [{ address: cfg.token, topics: [TRANSFER_TOPIC], fromBlock: hex(from), toBlock: hex(head) }]) : [];
    if (!Array.isArray(tailRaw)) throw new Error('eth_getLogs: bad result');
    const tail = tailRaw.filter((l) => !l.removed && lc(l.address) === cfg.token).map(decodeTransfer);
    const windowStartTs = Math.floor(t / 1000) - Math.round(cfg.windowMs / 1000);
    const windowStartBlock = await blockAtOrAfter(windowStartTs, head, headTime);
    const logs = sortLogs([...ix.logs().filter((l) => l.block >= windowStartBlock && l.block < from), ...tail.filter((l) => l.block >= windowStartBlock && l.block <= head)]);
    snap = { at: t, head, headTime, windowStartBlock, windowStartTs, logs, balances: new Map() };
    return snap;
  }
  /** One consistent view of the chain, reused for maxAgeMs (single flight: concurrent callers share one build). */
  function snapshot({ maxAgeMs = snapshotMaxAgeMs } = {}) {
    if (snap && now() - snap.at <= maxAgeMs) return Promise.resolve(snap);
    if (!inflight) inflight = build().finally(() => { inflight = null; });
    return inflight;
  }
  async function balanceAt(s, a) {
    if (s.balances.has(a)) return s.balances.get(a);
    const res = await call('eth_call', [{ to: cfg.token, data: '0x70a08231' + a.slice(2).padStart(64, '0') }, hex(s.head)]);
    if (typeof res !== 'string' || !/^0x[0-9a-fA-F]*$/.test(res)) throw new Error('balanceOf: bad result');
    const v = BigInt(res === '0x' ? 0 : res);
    s.balances.set(a, v);
    return v;
  }

  /**
   * -> { current, windowMin, heldSince (ms | null), eligible, wallets, head, windowStartBlock }
   *    eligible: a threshold is set, at least one wallet counts, and windowMin >= threshold.
   *    heldSince: start of the current run at or above the threshold inside the window (null when below now, or when
   *    the run began before the window: then eligible is true).
   */
  async function measure(wallets, { excluded = new Set(), snap: given = null } = {}) {
    const s = given || await snapshot();
    const W = [...new Set(wallets.map(lc))].filter((a) => !excluded.has(a));
    const T = cfg.thresholdWei;
    let current = 0n;
    for (const a of W) current += await balanceAt(s, a);
    const mine = new Set(W);
    const deltas = [];
    for (const l of s.logs) {
      const d = (mine.has(l.to) ? l.value : 0n) - (mine.has(l.from) ? l.value : 0n);
      if (mine.has(l.to) || mine.has(l.from)) {
        const last = deltas[deltas.length - 1];
        if (last && last.tx === l.tx) last.delta += d; else deltas.push({ tx: l.tx, block: l.block, delta: d });
      }
    }
    let b = current; let min = current; let crossBlock = null;
    for (let i = deltas.length - 1; i >= 0; i--) {
      if (deltas[i].delta === 0n) continue;
      const before = b - deltas[i].delta;
      if (T !== null && crossBlock === null && current >= T && before < T) crossBlock = deltas[i].block;
      b = before;
      if (b < min) min = b;
    }
    if (min < 0n) min = 0n;
    const heldSince = T !== null && current >= T && crossBlock !== null ? (await blockTime(crossBlock)) * 1000 : null;
    return { current, windowMin: min, heldSince, eligible: T !== null && W.length > 0 && min >= T, wallets: W.length, head: s.head, windowStartBlock: s.windowStartBlock };
  }

  return { snapshot, measure, blockTime, indexer: ix };
}
