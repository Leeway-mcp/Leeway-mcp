// Leeway Crew Pass holding check: the LOWEST COMBINED balance of a member's linked wallets over the trailing window
// (72 hours by default), from public $LEEWAY Transfer logs plus a current balanceOf. Read-only.
//
// Why the minimum over a window: if only the balance at linking time counted, one bag of tokens could be passed from
// wallet to wallet to activate many passes. Here the tokens must stay put for the whole window.
//
// Method (all reads pinned to one head block per snapshot):
//   1. Only the members' own wallets are read: eth_getLogs for the token's Transfer topic with topic1 (from) or topic2
//      (to) set to a batch of linked wallets, over [windowStartBlock - margin, head]. Batches stay inside the RPC's
//      topic limits; a node that refuses a range or a batch gets it halved. Nobody else's transfers are fetched, so
//      Transfer spam aimed at the token (anyone can send zero-value transfers) never reaches this process.
//   2. Logs are cached per wallet in SQLite (the crew.db of the service, or holding.db in a cache directory), with the
//      confirmed block range each wallet is complete for. Zero-value and from == to logs are dropped at ingest (they
//      cannot change a balance). Rows older than the window plus the margin are pruned, and so are wallets nobody
//      links any more. Nothing is held in memory beyond one RPC page: the walk below streams rows from SQLite.
//      Only blocks after the cached range are fetched; an empty fetch writes nothing.
//   3. The window start block: the first block whose timestamp is at or after now - window (search, cached times).
//   4. For a member's wallets W: current = sum of balanceOf(w) at the head block. Walking the window's transfers
//      backwards from there gives every combined balance the wallets had in the window; the lowest is windowMin.
//      Transfers are netted per transaction, so a router that takes and gives back tokens in one transaction does not
//      count as a dip, and a transfer between two of the member's own wallets changes nothing.
//   5. heldSince: when the current run at or above the threshold began (for the countdown to active).
//      dipAt: the first moment inside the window the combined balance was below the threshold (grace is anchored to
//      it, so a re-check that comes late, after an RPC outage, never stretches the grace period).
// Exclusions: an excluded wallet counts as zero. A stale chain head (older than maxHeadLagSeconds) fails the snapshot.
// Alarms (o.alarm, the owner's Telegram chat): a wallet with more than LIMITS.alarmLogsPerWallet logs in the window,
// or more than LIMITS.alarmTotalLogs cached rows, at most once per LIMITS.alarmEveryMs each. Counts only.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { httpRpc } from '../../rewards/indexer.mjs';
import { TRANSFER_TOPIC } from '../../rewards/lib.mjs';
import { lc } from './config.mjs';
import { classify } from './watch/rpc.mjs';

const hex = (n) => '0x' + BigInt(n).toString(16);
const pad = (a) => '0x' + lc(a).replace(/^0x/, '').padStart(64, '0');
const chunk = (xs, n) => { const out = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };
const errText = (e) => `${String(e?.details || '')} ${String(e?.shortMessage || e?.message || e)}`;
export { httpRpc };

export const LIMITS = Object.freeze({
  marginMs: 3600_000, // rows kept (and fetched) before the window start, so a moving window never needs a re-fetch
  walletsPerQuery: 400, // topic values per filter: the Robinhood RPC allows 1,000 per position
  maxRange: 5_000_000, // first block range per query; halved when the node refuses (remembered)
  alarmLogsPerWallet: 20_000,
  alarmTotalLogs: 500_000,
  alarmEveryMs: 6 * 3600_000,
});

/** Tables of the per-wallet Transfer-log cache (the crew store creates them too, so /delete and unlink prune them). */
export const HOLDING_SCHEMA = `
CREATE TABLE IF NOT EXISTS holding_logs(
  wallet TEXT NOT NULL, block INTEGER NOT NULL, log_index INTEGER NOT NULL, tx TEXT NOT NULL,
  from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY(wallet, block, log_index)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS holding_logs_block ON holding_logs(block);
CREATE TABLE IF NOT EXISTS holding_ranges(wallet TEXT PRIMARY KEY, from_block INTEGER NOT NULL, to_block INTEGER NOT NULL);
`;

/** A raw Transfer log -> { block, logIndex, tx, from, to, value } or null (removed, other contract, malformed, no-op). */
export function ingestTransfer(l, token) {
  if (!l || l.removed || lc(l.address) !== lc(token) || !Array.isArray(l.topics) || l.topics.length !== 3 || lc(l.topics[0]) !== TRANSFER_TOPIC) return null;
  const t1 = lc(l.topics[1]); const t2 = lc(l.topics[2]);
  if (!/^0x0{24}[0-9a-f]{40}$/.test(t1) || !/^0x0{24}[0-9a-f]{40}$/.test(t2)) return null;
  const data = lc(l.data ?? '0x');
  if (!/^0x[0-9a-f]{0,64}$/.test(data)) return null;
  let value; let block; let logIndex;
  try { value = BigInt(data === '0x' ? 0 : data); block = Number(BigInt(l.blockNumber)); logIndex = Number(BigInt(l.logIndex)); } catch { return null; }
  const from = '0x' + t1.slice(26); const to = '0x' + t2.slice(26);
  if (value === 0n || from === to) return null; // cannot change any balance: never stored
  const tx = lc(l.transactionHash);
  if (!/^0x[0-9a-f]{64}$/.test(tx) || !Number.isSafeInteger(block) || !Number.isSafeInteger(logIndex)) return null;
  return { block, logIndex, tx, from, to, value };
}

function openCacheDb(cacheDir) {
  if (!cacheDir) return new DatabaseSync(':memory:');
  fs.mkdirSync(cacheDir, { recursive: true });
  const file = path.join(cacheDir, 'holding.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;');
  for (const f of [file, `${file}-wal`, `${file}-shm`]) try { fs.chmodSync(f, 0o600); } catch { /* not on this OS */ }
  return db;
}

/**
 * @param {object} o
 * @param {{request: Function}} o.rpc   JSON-RPC client ({ request({ method, params }) }): httpRpc(url) or a test fixture
 * @param {object} o.cfg                normalised crew config
 * @param {object} [o.db]               a node:sqlite database to keep the cache in (the crew store's db, so /delete
 *                                      and its VACUUM cover it)
 * @param {string|null} [o.cacheDir]    otherwise a directory for holding.db (null: in memory)
 * @param {Function} [o.alarm]          (text) => void: owner alarm (log spam, cache size); counts only, no addresses
 */
export function createHolding({ rpc, cfg, db: givenDb = null, cacheDir = null, now = Date.now, log = () => {}, alarm = () => {}, snapshotMaxAgeMs = 30_000, limits = {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const L = { ...LIMITS, ...limits };
  const db = givenDb || openCacheDb(cacheDir);
  db.exec(HOLDING_SCHEMA);
  const q = (sql) => db.prepare(sql);
  const tx = (fn) => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  const tuning = { walletsPerQuery: L.walletsPerQuery, maxRange: L.maxRange };
  const stats = { requests: 0, fetched: 0, dropped: 0, stored: 0, pruned: 0 };
  const times = new Map(); // block -> seconds (bounded)
  const alarmed = new Map(); // kind -> last time
  let verified = false; let lastStart = cfg.deployBlock; let snap = null; let inflight = null; let syncing = Promise.resolve(); let prunedAt = -Infinity;

  const raise = (kind, text) => {
    const t = now();
    if (t - (alarmed.get(kind) ?? -Infinity) < L.alarmEveryMs) return;
    alarmed.set(kind, t);
    log(`alarm: ${text}`);
    try { alarm(text); } catch { /* best effort */ }
  };

  async function call(method, params = []) {
    let err;
    for (let i = 0; i < 2; i++) {
      try { stats.requests++; return await rpc.request({ method, params }); } catch (e) { err = e; if (i === 0) await sleep(300); }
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

  /* ---------- eth_getLogs for a set of wallets, adaptive ---------- */
  async function getLogs(topics, from, to) {
    for (let attempt = 0; ; attempt++) {
      try {
        stats.requests++;
        const r = await rpc.request({ method: 'eth_getLogs', params: [{ address: cfg.token, topics, fromBlock: hex(from), toBlock: hex(to) }] });
        if (!Array.isArray(r)) throw Object.assign(new Error('eth_getLogs: bad result'), { kind: 'malformed' });
        return r;
      } catch (e) {
        if (e.kind === 'malformed') throw e;
        const kind = classify({ status: e?.status ?? null, code: typeof e?.code === 'number' ? e.code : null, message: errText(e) });
        if (kind === 'too_large' || kind === 'too_many_selectors') throw Object.assign(new Error(errText(e).trim().slice(0, 160)), { kind });
        if (attempt >= 3) throw new Error(`rpc eth_getLogs: ${errText(e).trim().split('\n')[0].slice(0, 120)}`);
        await sleep(300 * 2 ** attempt);
      }
    }
  }
  /**
   * Every non-trivial Transfer from or to `wallets` in [from, to], handed to onPage(rows) one RPC page at a time (rows:
   * [{ wallet, block, logIndex, tx, from, to, value }], one row per involved wallet of the set). Never accumulates.
   */
  async function fetchWallets(wallets, from, to, onPage) {
    const set = new Set(wallets);
    const ingest = (raw) => {
      const rows = [];
      for (const l of raw) {
        const t = ingestTransfer(l, cfg.token);
        if (!t) { stats.dropped++; continue; }
        let hit = false;
        for (const w of new Set([t.from, t.to])) if (set.has(w)) { rows.push({ wallet: w, ...t }); hit = true; }
        if (!hit) stats.dropped++;
      }
      stats.fetched += rows.length;
      if (rows.length) onPage(rows);
    };
    async function run(ws, pos, a, b) {
      const list = ws.map(pad);
      const topics = pos === 1 ? [TRANSFER_TOPIC, list] : [TRANSFER_TOPIC, null, list];
      let raw;
      try { raw = await getLogs(topics, a, b); } catch (e) {
        if (e.kind === 'too_large' && b > a) {
          const mid = a + Math.floor((b - a) / 2);
          tuning.maxRange = Math.max(1, Math.min(tuning.maxRange, mid - a + 1));
          log(`holding: node refused ${b - a + 1} blocks, range -> ${tuning.maxRange}`);
          await run(ws, pos, a, mid); await run(ws, pos, mid + 1, b);
          return;
        }
        if ((e.kind === 'too_many_selectors' || e.kind === 'too_large') && ws.length > 1) {
          tuning.walletsPerQuery = Math.max(1, Math.min(tuning.walletsPerQuery, Math.ceil(ws.length / 2)));
          log(`holding: node refused ${ws.length} wallets per query, batch -> ${tuning.walletsPerQuery}`);
          for (const part of chunk(ws, Math.ceil(ws.length / 2))) await run(part, pos, a, b);
          return;
        }
        throw e;
      }
      ingest(raw);
    }
    for (const batch of chunk([...set], tuning.walletsPerQuery)) {
      for (let a = from; a <= to;) {
        const b = Math.min(to, a + tuning.maxRange - 1);
        await run(batch, 1, a, b);
        await run(batch, 2, a, b);
        a = b + 1;
      }
    }
  }

  /* ---------- the per-wallet cache ---------- */
  const storeRows = (rows) => {
    const ins = q('INSERT OR IGNORE INTO holding_logs(wallet, block, log_index, tx, from_addr, to_addr, value) VALUES (?, ?, ?, ?, ?, ?, ?)');
    let n = 0;
    tx(() => { for (const r of rows) n += ins.run(r.wallet, r.block, r.logIndex, r.tx, r.from, r.to, r.value.toString()).changes; });
    stats.stored += n;
  };
  const rangeOf = (w) => q('SELECT from_block, to_block FROM holding_ranges WHERE wallet = ?').get(w) || null;

  /** Brings the cache of `wallets` up to s.safe (confirmed blocks), from s.lo at the earliest. Serialised. */
  function sync(s, wallets) {
    const run = syncing.then(async () => {
      const groups = new Map(); // start block -> wallets
      for (const w of wallets) {
        const r = rangeOf(w);
        let start;
        if (!r || r.from_block > s.windowStartBlock || r.to_block < s.lo - 1) {
          // new wallet, a cache that does not reach back to the window start, or one too old to extend: refill
          tx(() => { q('DELETE FROM holding_logs WHERE wallet = ?').run(w); q('INSERT OR REPLACE INTO holding_ranges(wallet, from_block, to_block) VALUES (?, ?, ?)').run(w, s.lo, s.lo - 1); });
          start = s.lo;
        } else start = r.to_block + 1;
        if (start > s.safe) continue;
        if (!groups.has(start)) groups.set(start, []);
        groups.get(start).push(w);
      }
      for (const [start, ws] of groups) {
        await fetchWallets(ws, start, s.safe, storeRows);
        const up = q('UPDATE holding_ranges SET to_block = MAX(to_block, ?) WHERE wallet = ?');
        tx(() => { for (const w of ws) up.run(s.safe, w); });
      }
    });
    syncing = run.catch(() => {});
    return run;
  }
  /** Unconfirmed tail (s.safe, s.head] for wallets not read yet in this snapshot: memory only, never cached. */
  async function tailFor(s, wallets) {
    const missing = wallets.filter((w) => !s.tail.has(w));
    if (!missing.length) return;
    if (s.head <= s.safe) { for (const w of missing) s.tail.set(w, []); return; }
    const got = new Map(missing.map((w) => [w, []]));
    await fetchWallets(missing, s.safe + 1, s.head, (rows) => { for (const r of rows) got.get(r.wallet).push(r); });
    for (const [w, rows] of got) s.tail.set(w, rows);
  }
  /** The confirmed cache and the unconfirmed tail of `wallets`, up to date for snapshot s (no-op when they are). */
  async function prepare(s, wallets) {
    const W = [...new Set(wallets.map(lc))];
    if (!W.length) return;
    await sync(s, W);
    await tailFor(s, W);
  }

  /** Drops rows older than the window plus the margin (at most once an hour unless forced). -> rows removed */
  function pruneOld(s, { force = false } = {}) {
    if (!force && s.at - prunedAt < 3600_000) return 0;
    prunedAt = s.at;
    const n = tx(() => {
      const k = q('DELETE FROM holding_logs WHERE block < ?').run(s.lo).changes;
      q('UPDATE holding_ranges SET from_block = ? WHERE from_block < ?').run(s.lo, s.lo);
      return k;
    });
    stats.pruned += n;
    return n;
  }
  /** Forgets every wallet not in `keep` (a Set of lowercase addresses): unlinked, moved away, deleted. -> wallets */
  function forget(keep) {
    const gone = q('SELECT wallet FROM holding_ranges').all().map((r) => r.wallet).filter((w) => !keep.has(w));
    if (!gone.length) return 0;
    tx(() => { for (const w of gone) { q('DELETE FROM holding_logs WHERE wallet = ?').run(w); q('DELETE FROM holding_ranges WHERE wallet = ?').run(w); } });
    return gone.length;
  }
  function checkAlarms() {
    const total = Number(q('SELECT COUNT(*) AS n FROM holding_logs').get().n);
    if (total > L.alarmTotalLogs) raise('total', `Crew holding cache: ${total.toLocaleString('en-US')} Transfer logs cached (alarm above ${L.alarmTotalLogs.toLocaleString('en-US')}). Someone may be spamming linked wallets with token transfers. Check the service's memory (docs/OPS-DEPLOY.md, "Crew alarms").`);
    const busy = Number(q('SELECT COUNT(*) AS n FROM (SELECT wallet FROM holding_logs GROUP BY wallet HAVING COUNT(*) > ?)').get(L.alarmLogsPerWallet).n);
    if (busy) raise('wallet', `Crew holding cache: ${busy} linked wallet(s) have more than ${L.alarmLogsPerWallet.toLocaleString('en-US')} Transfer logs in the holding window (transfer spam?). Re-checks stay correct but get slower (docs/OPS-DEPLOY.md, "Crew alarms").`);
    return { total, busy };
  }

  async function build(wallets) {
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
    const safe = Math.max(cfg.deployBlock - 1, head - cfg.confirmations);
    const windowStartTs = Math.floor(t / 1000) - Math.round(cfg.windowMs / 1000);
    const lo = Math.max(cfg.deployBlock, Math.min(head + 1, await blockAtOrAfter(windowStartTs - Math.round(L.marginMs / 1000), head, headTime)));
    const windowStartBlock = Math.max(lo, await blockAtOrAfter(windowStartTs, head, headTime));
    const s = { at: t, head, headTime, safe, lo, windowStartBlock, windowStartTs, tail: new Map(), balances: new Map() };
    if (wallets.length) await prepare(s, wallets);
    pruneOld(s);
    if (wallets.length) checkAlarms();
    snap = s;
    return s;
  }
  /**
   * One consistent view of the chain, reused for maxAgeMs (single flight: concurrent callers share one build).
   * wallets: linked wallets to bring up to date in one batched read (the hourly re-check passes all of them).
   */
  function snapshot({ maxAgeMs = snapshotMaxAgeMs, wallets = [] } = {}) {
    if (snap && now() - snap.at <= maxAgeMs) return Promise.resolve(snap);
    if (!inflight) inflight = build([...new Set(wallets.map(lc))]).finally(() => { inflight = null; });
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
  /** Rows of `W` in the window, newest first: the unconfirmed tail, then the cache (streamed, deduplicated). */
  function* windowRows(s, W) {
    const seen = new Set();
    const tail = W.flatMap((w) => s.tail.get(w) || []).filter((r) => r.block >= s.windowStartBlock && r.block <= s.head)
      .sort((a, b) => b.block - a.block || b.logIndex - a.logIndex);
    for (const r of tail) { const k = `${r.block}:${r.logIndex}`; if (seen.has(k)) continue; seen.add(k); yield r; }
    const marks = W.map(() => '?').join(',');
    const it = q(`SELECT DISTINCT block, log_index, tx, from_addr, to_addr, value FROM holding_logs WHERE wallet IN (${marks}) AND block >= ? AND block <= ? ORDER BY block DESC, log_index DESC`)
      .iterate(...W, s.windowStartBlock, s.safe);
    for (const r of it) yield { block: r.block, logIndex: r.log_index, tx: r.tx, from: r.from_addr, to: r.to_addr, value: BigInt(r.value) };
  }

  /**
   * -> { current, windowMin, heldSince (ms | null), dipAt (ms | null), eligible, wallets, head, windowStartBlock, logs }
   *    eligible: a threshold is set, at least one wallet counts, and windowMin >= threshold.
   *    heldSince: start of the current run at or above the threshold inside the window (null when below now, or when
   *    the run began before the window: then eligible is true).
   *    dipAt: when the combined balance first fell below the threshold inside the window (the window start when it
   *    was already below then); null when it never was.
   */
  async function measure(wallets, { excluded = new Set(), snap: given = null } = {}) {
    const W = [...new Set(wallets.map(lc))].filter((a) => !excluded.has(a));
    const s = given || await snapshot({ wallets: W });
    await prepare(s, W);
    const T = cfg.thresholdWei;
    let current = 0n;
    for (const a of W) current += await balanceAt(s, a);
    const mine = new Set(W);
    let b = current; let min = current; let crossBlock = null; let dipBlock = null; let rows = 0; let group = null;
    const step = (g) => {
      if (g.delta === 0n) return;
      if (T !== null && b < T) dipBlock = g.block; // right after this transaction the balance was below the threshold
      const before = b - g.delta;
      if (T !== null && crossBlock === null && current >= T && before < T) crossBlock = g.block;
      b = before;
      if (b < min) min = b;
    };
    if (W.length) {
      for (const l of windowRows(s, W)) {
        rows++;
        const d = (mine.has(l.to) ? l.value : 0n) - (mine.has(l.from) ? l.value : 0n);
        if (group && group.tx === l.tx) group.delta += d;
        else { if (group) step(group); group = { tx: l.tx, block: l.block, delta: d }; }
      }
      if (group) step(group);
    }
    if (min < 0n) min = 0n;
    const heldSince = T !== null && current >= T && crossBlock !== null ? (await blockTime(crossBlock)) * 1000 : null;
    let dipAt = null;
    if (T !== null && min < T) dipAt = b < T || dipBlock === null ? s.windowStartTs * 1000 : (await blockTime(dipBlock)) * 1000;
    return { current, windowMin: min, heldSince, dipAt, eligible: T !== null && W.length > 0 && min >= T, wallets: W.length, head: s.head, windowStartBlock: s.windowStartBlock, logs: rows };
  }

  return {
    snapshot, prepare, measure, blockTime, forget, stats, tuning, checkAlarms,
    /** Cached rows and wallets (for /crewstats and the alarms). */
    cacheStats: () => ({ rows: Number(q('SELECT COUNT(*) AS n FROM holding_logs').get().n), wallets: Number(q('SELECT COUNT(*) AS n FROM holding_ranges').get().n) }),
    close: () => { if (!givenDb) try { db.close(); } catch { /* already closed */ } },
  };
}
