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
//
// Availability (red team AO P1-1): a node that refuses a query for returning too many logs gets the WALLET BATCH split
// first (a busy wallet ends up on its own), and only a single wallet's block range is then halved. That range is
// remembered per wallet and grows back after successful pages, so transfer spam aimed at one linked wallet never slows
// down anyone else. A node's own block-range limit ("spans N blocks, only M allowed") shrinks the shared range, which
// also grows back. Timeouts are retried with backoff, never read as "too large". holding_ranges.to_block is saved after
// every page, so a long fill resumes where it stopped. Each snapshot gives every wallet a request budget
// (LIMITS.walletRequestBudget eth_getLogs); a wallet that uses it up is "busy": its member's pass stays as it was
// (measure() throws kind 'busy'), the owner is alarmed (counts only), and the next check continues from the saved
// block. Syncs lock per wallet, so one member's long fill never holds up another member's check.
//
// Completeness (red team AO P2-2: a load-balanced RPC whose eth_getLogs node lags behind its eth_call node answers []
// for the newest blocks, without an error): only blocks older than LIMITS.cacheDepthMs (15 minutes at least) and
// `confirmations` are cached; everything newer is read again for every snapshot. Every measure reconciles each wallet:
// the balance stored at the last cached block, plus the cached transfers since, plus the newest transfers, must equal
// balanceOf at the head; on a first fill, balanceOf just before the cached range plus the cached transfers must equal
// the balance at the last cached block (where the node still has that state). A mismatch drops the wallet's cache and
// fails the measure (kind 'mismatch': nothing changes, and the member needs a fresh pair of consistent reads before
// the pass can turn active, see recheck.mjs).
// Alarms (o.alarm, the owner's Telegram chat): a wallet with more than LIMITS.alarmLogsPerWallet logs in the window,
// or more than LIMITS.alarmTotalLogs cached rows, at most once per LIMITS.alarmEveryMs each. Counts only.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { httpRpc } from '../../rewards/indexer.mjs';
import { TRANSFER_TOPIC } from '../../rewards/lib.mjs';
import { lc } from './config.mjs';
import { TIMEOUT_RE, classify } from './watch/rpc.mjs';

const hex = (n) => '0x' + BigInt(n).toString(16);
const pad = (a) => '0x' + lc(a).replace(/^0x/, '').padStart(64, '0');
const chunk = (xs, n) => { const out = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };
const errText = (e) => `${String(e?.details || '')} ${String(e?.shortMessage || e?.message || e)}`;
export { httpRpc };

export const LIMITS = Object.freeze({
  marginMs: 3600_000, // rows kept (and fetched) before the window start, so a moving window never needs a re-fetch
  walletsPerQuery: 400, // topic values per filter: the Robinhood RPC allows 1,000 per position
  maxRange: 5_000_000, // first block range per query; a node's own range limit shrinks it (it grows back)
  growAfter: 4, // successful pages before a reduced range (per wallet) doubles again
  sharedGrowAfter: 32, // the same for the shared range and batch size (a node limit: grow back slowly)
  timeoutRetries: 4, // a timed-out eth_getLogs is retried this often, with backoff (never split as "too large")
  walletRequestBudget: 200, // eth_getLogs per wallet per snapshot (a request for k wallets counts 1/k for each)
  cacheDepthMs: 15 * 60_000, // only blocks at least this old are cached (never less than 15 minutes)
  alarmLogsPerWallet: 20_000,
  alarmTotalLogs: 500_000,
  alarmEveryMs: 6 * 3600_000,
});
const MIN_CACHE_DEPTH_MS = 15 * 60_000;

/** Tables of the per-wallet Transfer-log cache (the crew store creates them too, so /delete and unlink prune them). */
export const HOLDING_SCHEMA = `
CREATE TABLE IF NOT EXISTS holding_logs(
  wallet TEXT NOT NULL, block INTEGER NOT NULL, log_index INTEGER NOT NULL, tx TEXT NOT NULL,
  from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY(wallet, block, log_index)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS holding_logs_block ON holding_logs(block);
CREATE TABLE IF NOT EXISTS holding_ranges(wallet TEXT PRIMARY KEY, from_block INTEGER NOT NULL, to_block INTEGER NOT NULL, bal TEXT, bal_block INTEGER);
`;
/** Adds the reconciliation columns to a holding_ranges table made by an older version. */
export function migrateHolding(db) {
  const cols = new Set(db.prepare("SELECT name FROM pragma_table_info('holding_ranges')").all().map((r) => r.name));
  if (!cols.has('bal')) db.exec('ALTER TABLE holding_ranges ADD COLUMN bal TEXT');
  if (!cols.has('bal_block')) db.exec('ALTER TABLE holding_ranges ADD COLUMN bal_block INTEGER');
}

/** An error of the holding check with a machine kind: busy | mismatch | incomplete | timeout | too_large | too_many_selectors | malformed. */
export class HoldingError extends Error {
  constructor(kind, message, extra = {}) { super(message); this.name = 'HoldingError'; this.kind = kind; Object.assign(this, extra); }
}
/** Result-cap answers ("query returned more than 10000 results") versus a node's block-range limit. */
const CAP_RE = /query returned more than|more than \d+ (results|logs)|logs matched|exceeds? (the )?limit of|too many (logs|results)|response (size|is too)|log response size/i;
const RANGE_RE = /block range|range (is )?too (large|wide|big)|spans? \d+ blocks|ranges? over \d+ blocks|only \d+ (blocks )?are allowed/i;
const isTimeout = (e, text) => e?.name === 'TimeoutError' || TIMEOUT_RE.test(text);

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
/** What one stored or fetched row changes in the balance of wallet w. */
const deltaFor = (w, r) => (r.to === w ? r.value : 0n) - (r.from === w ? r.value : 0n);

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
 * @param {Function} [o.alarm]          (text) => void: owner alarm (log spam, cache size, busy wallets, mismatches);
 *                                      counts only, no addresses
 */
export function createHolding({ rpc, cfg, db: givenDb = null, cacheDir = null, now = Date.now, log = () => {}, alarm = () => {}, snapshotMaxAgeMs = 30_000, limits = {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const L = { ...LIMITS, ...limits };
  const depthMs = Math.max(MIN_CACHE_DEPTH_MS, L.cacheDepthMs);
  const db = givenDb || openCacheDb(cacheDir);
  db.exec(HOLDING_SCHEMA);
  migrateHolding(db);
  const q = (sql) => db.prepare(sql);
  const tx = (fn) => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  /** Shared tuning (a node's limits). Per-wallet block ranges after result-cap refusals live in perWallet. */
  const tuning = { walletsPerQuery: L.walletsPerQuery, maxRange: L.maxRange, perWallet: new Map() };
  let sharedOk = 0;
  const stats = { requests: 0, fetched: 0, dropped: 0, stored: 0, pruned: 0, timeouts: 0, busy: 0, mismatches: 0, splits: 0 };
  const times = new Map(); // block -> seconds (bounded)
  const alarmed = new Map(); // kind -> last time
  const busyNow = new Map(); // wallet -> since (ms): used up its request budget in the last check
  const locks = new Map(); // wallet -> release promise of the last caller that locked it
  let verified = false; let lastStart = cfg.deployBlock; let snap = null; let inflight = null; let prunedAt = -Infinity; let anchorWarned = false;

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
  async function blockAtOrAfter(ts, head, headTime, { remember = true } = {}) {
    if (headTime < ts) return head + 1;
    let lo = Math.min(Math.max(cfg.deployBlock, remember ? lastStart : cfg.deployBlock), head);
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
    if (remember) lastStart = hi;
    return hi;
  }

  /* ---------- per-wallet locks: one sync per wallet at a time, other wallets never wait ---------- */
  async function withLocks(ws, fn) {
    const waits = [...new Set(ws.map((w) => locks.get(w)).filter(Boolean))];
    let release; const mine = new Promise((r) => { release = r; });
    for (const w of ws) locks.set(w, mine);
    try { await Promise.all(waits); return await fn(); } finally {
      release();
      for (const w of ws) if (locks.get(w) === mine) locks.delete(w);
    }
  }

  /* ---------- tuning ---------- */
  const rangeFor = (w) => tuning.perWallet.get(w)?.range ?? tuning.maxRange;
  function shrinkWallet(w, range) {
    const t = tuning.perWallet.get(w) || { range: tuning.maxRange, ok: 0 };
    t.range = Math.max(1, Math.min(t.range, range)); t.ok = 0;
    tuning.perWallet.set(w, t);
  }
  function walletOk(w) {
    const t = tuning.perWallet.get(w);
    if (!t || ++t.ok < L.growAfter) return;
    t.ok = 0; t.range = Math.min(tuning.maxRange, t.range * 2);
    if (t.range >= tuning.maxRange) tuning.perWallet.delete(w);
  }
  function sharedSuccess() {
    if (tuning.maxRange >= L.maxRange && tuning.walletsPerQuery >= L.walletsPerQuery) return;
    if (++sharedOk < L.sharedGrowAfter) return;
    sharedOk = 0;
    tuning.maxRange = Math.min(L.maxRange, tuning.maxRange * 2);
    tuning.walletsPerQuery = Math.min(L.walletsPerQuery, tuning.walletsPerQuery * 2);
  }

  /* ---------- eth_getLogs for a set of wallets, adaptive ---------- */
  /**
   * One eth_getLogs, charged to the snapshot's per-wallet budget (ctx.used) before it is sent. Timeouts and transient
   * errors are retried with backoff; refusals come back as HoldingError too_large / too_many_selectors.
   */
  async function getLogs(ctx, ws, topics, from, to) {
    for (let attempt = 0; ; attempt++) {
      for (const w of ws) {
        const n = (ctx.used.get(w) || 0) + 1 / ws.length;
        ctx.used.set(w, n);
        if (n > L.walletRequestBudget) throw new HoldingError('busy', 'wallet request budget used up', { wallet: w });
      }
      try {
        stats.requests++;
        const r = await rpc.request({ method: 'eth_getLogs', params: [{ address: cfg.token, topics, fromBlock: hex(from), toBlock: hex(to) }] });
        if (!Array.isArray(r)) throw new HoldingError('malformed', 'eth_getLogs: bad result');
        return r;
      } catch (e) {
        if (e instanceof HoldingError) throw e;
        const text = errText(e);
        if (isTimeout(e, text)) {
          stats.timeouts++;
          if (attempt >= L.timeoutRetries) throw new HoldingError('timeout', `rpc eth_getLogs: timed out ${attempt + 1} times`);
          await sleep(500 * 2 ** attempt);
          continue;
        }
        const kind = classify({ status: e?.status ?? null, code: typeof e?.code === 'number' ? e.code : null, message: text });
        if (kind === 'too_large' || kind === 'too_many_selectors') throw new HoldingError(kind, text.trim().slice(0, 160), { rangeLimit: kind === 'too_large' && RANGE_RE.test(text) && !CAP_RE.test(text) });
        if (attempt >= 3) throw new Error(`rpc eth_getLogs: ${text.trim().split('\n')[0].slice(0, 120)}`);
        await sleep(300 * 2 ** attempt);
      }
    }
  }

  /**
   * Every non-trivial Transfer from or to `wallets` in [from, to], handed to onPage(rows) one RPC page at a time (rows:
   * [{ wallet, block, logIndex, tx, from, to, value }], one row per involved wallet of the set). Never accumulates.
   * onProgress(wallets, block): those wallets are complete up to `block` (both topic positions read).
   * Wallets that use up their budget are added to ctx.busy and dropped; the others go on.
   */
  async function fetchWallets(ctx, wallets, from, to, onPage, onProgress = () => {}) {
    const ingest = (set, raw) => {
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
    /** One page [a, b] for wallets ws at one topic position; splits wallets first, then a single wallet's range. */
    async function page(ws, pos, a, b) {
      const list = ws.map(pad);
      const topics = pos === 1 ? [TRANSFER_TOPIC, list] : [TRANSFER_TOPIC, null, list];
      let raw;
      try { raw = await getLogs(ctx, ws, topics, a, b); } catch (e) {
        if (e.kind === 'too_many_selectors' && ws.length > 1) {
          tuning.walletsPerQuery = Math.max(1, Math.min(tuning.walletsPerQuery, Math.ceil(ws.length / 2))); sharedOk = 0;
          log(`holding: node refused ${ws.length} wallets per query, batch -> ${tuning.walletsPerQuery}`);
          for (const part of chunk(ws, Math.ceil(ws.length / 2))) await page(part, pos, a, b);
          return;
        }
        if (e.kind === 'too_large' && e.rangeLimit && b > a) {
          // the node's own block-range limit: the shared range shrinks (it grows back after successes); the unit is
          // planned again with it, so every smaller page is saved as it completes
          tuning.maxRange = Math.max(1, Math.min(tuning.maxRange, Math.floor((b - a + 1) / 2))); sharedOk = 0;
          log(`holding: node refused ${b - a + 1} blocks, shared range -> ${tuning.maxRange}`);
          throw new HoldingError('replan', 'range shrunk');
        }
        if (e.kind === 'too_large' && ws.length > 1) {
          // too many logs: find the busy wallet(s) first, so nobody else's range shrinks
          stats.splits++;
          for (const part of chunk(ws, Math.ceil(ws.length / 2))) await page(part, pos, a, b);
          return;
        }
        if (e.kind === 'too_large' && b > a) {
          // one wallet with too many logs in this range: its own range halves; planned again (it goes alone now)
          shrinkWallet(ws[0], Math.floor((b - a + 1) / 2));
          stats.splits++;
          throw new HoldingError('replan', 'wallet range shrunk');
        }
        throw e;
      }
      sharedSuccess();
      ingest(new Set(ws), raw);
    }
    // units: wallets at full range go in batches; a wallet with a reduced range goes alone
    let queue = [];
    const plan = (ws, a) => {
      const normal = ws.filter((w) => !tuning.perWallet.has(w));
      for (const part of chunk(normal, tuning.walletsPerQuery)) queue.push({ ws: part, a });
      for (const w of ws) if (tuning.perWallet.has(w)) queue.push({ ws: [w], a });
    };
    plan([...new Set(wallets)], from);
    while (queue.length) {
      const u = queue.shift();
      if (!u.ws.length || u.a > to) continue;
      const range = Math.min(...u.ws.map(rangeFor));
      const b = Math.min(to, u.a + range - 1);
      try {
        await page(u.ws, 1, u.a, b);
        await page(u.ws, 2, u.a, b);
      } catch (e) {
        if (e.kind === 'replan') { const before = queue; queue = []; plan(u.ws, u.a); queue.push(...before); continue; }
        if (e.kind !== 'busy') throw e;
        ctx.busy.add(e.wallet);
        const others = u.ws.filter((w) => w !== e.wallet);
        if (others.length) queue.unshift({ ws: others, a: u.a }); // the same page again without it (rows are idempotent)
        continue;
      }
      onProgress(u.ws, b);
      if (u.ws.length === 1) walletOk(u.ws[0]);
      if (b < to) {
        const before = queue; queue = [];
        plan(u.ws, b + 1);
        queue.push(...before);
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
  const rangeOf = (w) => q('SELECT from_block, to_block, bal, bal_block FROM holding_ranges WHERE wallet = ?').get(w) || null;
  const dropWallet = (w) => tx(() => { q('DELETE FROM holding_logs WHERE wallet = ?').run(w); q('DELETE FROM holding_ranges WHERE wallet = ?').run(w); });
  const newCtx = () => ({ used: new Map(), busy: new Set() });

  /** Brings the cache of `ws` (locked) up to s.safe, from s.lo at the earliest; to_block is saved after every page. */
  async function syncLocked(s, ws) {
    const groups = new Map(); // start block -> wallets
    for (const w of ws) {
      if (s.ctx.busy.has(w)) continue;
      const r = rangeOf(w);
      let start;
      if (!r || r.from_block > s.windowStartBlock || r.to_block < s.lo - 1) {
        // new wallet, a cache that does not reach back to the window start, or one too old to extend: refill
        tx(() => { q('DELETE FROM holding_logs WHERE wallet = ?').run(w); q('INSERT OR REPLACE INTO holding_ranges(wallet, from_block, to_block, bal, bal_block) VALUES (?, ?, ?, NULL, NULL)').run(w, s.lo, s.lo - 1); });
        start = s.lo;
      } else start = r.to_block + 1;
      if (start > s.safe) continue;
      if (!groups.has(start)) groups.set(start, []);
      groups.get(start).push(w);
    }
    const up = q('UPDATE holding_ranges SET to_block = MAX(to_block, ?) WHERE wallet = ?');
    for (const [start, g] of groups) {
      await fetchWallets(s.ctx, g, start, s.safe, storeRows, (done, b) => tx(() => { for (const w of done) up.run(b, w); }));
    }
  }
  function sync(s, wallets) {
    return (async () => { for (const batch of chunk(wallets, Math.max(1, tuning.walletsPerQuery))) await withLocks(batch, () => syncLocked(s, batch)); })();
  }
  /** Newest blocks (s.safe, s.head] for wallets not read yet in this snapshot: memory only, never cached. */
  async function tailFor(s, wallets) {
    const missing = wallets.filter((w) => !s.tail.has(w) && !s.ctx.busy.has(w));
    if (!missing.length) return;
    if (s.head <= s.safe) { for (const w of missing) s.tail.set(w, []); return; }
    const got = new Map(missing.map((w) => [w, []]));
    const seen = new Set(); // a log between two wallets of the batch comes back at both topic positions: once per wallet
    await fetchWallets(s.ctx, missing, s.safe + 1, s.head, (rows) => { for (const r of rows) { const k = `${r.wallet}:${r.block}:${r.logIndex}`; if (!seen.has(k)) { seen.add(k); got.get(r.wallet).push(r); } } });
    for (const [w, rows] of got) if (!s.ctx.busy.has(w)) s.tail.set(w, rows);
  }
  /**
   * The cache and the newest blocks of `wallets`, up to date for snapshot s (no-op when they are). Busy wallets are
   * left as far as they got (measure() refuses them); the owner is alarmed.
   */
  async function prepare(s, wallets) {
    const W = [...new Set(wallets.map(lc))];
    if (!W.length) return;
    const busyBefore = s.ctx.busy.size;
    await sync(s, W);
    await tailFor(s, W);
    for (const w of W) if (!s.ctx.busy.has(w)) busyNow.delete(w);
    if (s.ctx.busy.size > busyBefore) {
      for (const w of s.ctx.busy) if (!busyNow.has(w)) busyNow.set(w, now());
      stats.busy += s.ctx.busy.size - busyBefore;
      raise('busy', `Crew holding check: ${busyNow.size} linked wallet(s) need more than ${L.walletRequestBudget} log requests in one check (token-transfer spam?). Their members' passes stay as they were; each check continues from the last block it read. docs/OPS-DEPLOY.md, "Crew alarms".`);
    }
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
    for (const w of [...tuning.perWallet.keys(), ...busyNow.keys()]) if (!keep.has(w)) { tuning.perWallet.delete(w); busyNow.delete(w); }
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

  /** The chain view: head, the cached boundary (old enough AND confirmed), the window. Reads no logs. */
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
    const windowStartTs = Math.floor(t / 1000) - Math.round(cfg.windowMs / 1000);
    const lo = Math.max(cfg.deployBlock, Math.min(head + 1, await blockAtOrAfter(windowStartTs - Math.round(L.marginMs / 1000), head, headTime)));
    const windowStartBlock = Math.max(lo, await blockAtOrAfter(windowStartTs, head, headTime));
    // cached: blocks at least depthMs old (by their timestamp) and at least `confirmations` deep
    const oldEnough = (await blockAtOrAfter(Math.floor(t / 1000) - Math.round(depthMs / 1000), head, headTime, { remember: false })) - 1;
    const safe = Math.max(cfg.deployBlock - 1, Math.min(head - cfg.confirmations, oldEnough));
    const s = { at: t, head, headTime, safe, lo, windowStartBlock, windowStartTs, tail: new Map(), balances: new Map(), ctx: newCtx() };
    pruneOld(s);
    snap = s;
    return s;
  }
  /**
   * One consistent view of the chain, reused for maxAgeMs (single flight: concurrent callers share one build). It
   * reads no logs: callers prepare() the wallets they need (the hourly re-check passes all of them at once).
   */
  function snapshot({ maxAgeMs = snapshotMaxAgeMs } = {}) {
    if (snap && now() - snap.at <= maxAgeMs) return Promise.resolve(snap);
    if (!inflight) inflight = build().finally(() => { inflight = null; });
    return inflight;
  }
  async function balanceAt(s, a, block = s.head) {
    if (block === s.head && s.balances.has(a)) return s.balances.get(a);
    const res = await call('eth_call', [{ to: cfg.token, data: '0x70a08231' + a.slice(2).padStart(64, '0') }, hex(block)]);
    if (typeof res !== 'string' || !/^0x[0-9a-fA-F]*$/.test(res)) throw new Error('balanceOf: bad result');
    const v = BigInt(res === '0x' ? 0 : res);
    if (block === s.head) s.balances.set(a, v);
    return v;
  }
  /** Sum of a wallet's cached deltas in (from, to]. */
  function cachedDelta(w, from, to) {
    let d = 0n;
    for (const r of q('SELECT from_addr, to_addr, value FROM holding_logs WHERE wallet = ? AND block > ? AND block <= ?').iterate(w, from, to)) d += deltaFor(w, { from: r.from_addr, to: r.to_addr, value: BigInt(r.value) });
    return d;
  }
  /**
   * Balance reconciliation of one wallet for snapshot s (red team AO P2-2). -> null when consistent, else a reason.
   * Stores the balance at s.safe on success.
   */
  async function reconcile(s, w) {
    const r = rangeOf(w);
    if (!r || r.to_block < s.safe) return 'incomplete';
    const tail = (s.tail.get(w) || []).reduce((d, row) => d + deltaFor(w, row), 0n);
    const atSafe = (await balanceAt(s, w)) - tail;
    if (r.bal !== null && r.bal_block !== null) {
      const bal = BigInt(r.bal);
      const ok = r.bal_block <= s.safe ? bal + cachedDelta(w, r.bal_block, s.safe) === atSafe : bal - cachedDelta(w, s.safe, r.bal_block) === atSafe;
      if (!ok) return 'balance';
    } else {
      // first fill: the balance just before the cached range, where the node still has that state
      let before = null;
      if (r.from_block - 1 < cfg.deployBlock) before = 0n;
      else {
        try { before = await balanceAt(s, w, r.from_block - 1); } catch (e) {
          if (!anchorWarned) { anchorWarned = true; log(`holding: no historical balance at the range start (${String(e.message).slice(0, 80)}); first fills are checked from the next snapshot on`); }
        }
      }
      if (before !== null && before + cachedDelta(w, r.from_block - 1, s.safe) !== atSafe) return 'anchor';
    }
    if (r.bal_block === null || r.bal_block < s.safe) q('UPDATE holding_ranges SET bal = ?, bal_block = ? WHERE wallet = ?').run(atSafe.toString(), s.safe, w);
    return null;
  }
  /** Rows of `W` in the window, newest first: the newest blocks, then the cache (streamed, deduplicated). */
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
   * Throws HoldingError 'busy' (a wallet used up its request budget), 'mismatch' (the balances do not reconcile: the
   * wallet's cache is dropped) or 'incomplete'.
   */
  async function measure(wallets, { excluded = new Set(), snap: given = null } = {}) {
    const W = [...new Set(wallets.map(lc))].filter((a) => !excluded.has(a));
    const s = given || await snapshot();
    await prepare(s, W);
    const busy = W.filter((w) => s.ctx.busy.has(w));
    if (busy.length) throw new HoldingError('busy', `${busy.length} wallet(s) have too many transfers to read in one check`, { wallets: busy });
    const bad = [];
    for (const w of W) { const why = await reconcile(s, w); if (why) bad.push([w, why]); }
    if (bad.length) {
      if (bad.some(([, why]) => why === 'incomplete')) throw new HoldingError('incomplete', 'the log cache is not complete for this snapshot');
      for (const [w] of bad) { dropWallet(w); s.tail.delete(w); }
      stats.mismatches += bad.length;
      raise('mismatch', `Crew holding check: the Transfer logs of ${bad.length} linked wallet(s) did not add up to their balance (an RPC node behind the others?). Their cache was dropped and those passes did not change; they are read again from scratch at the next check. If this repeats, check CREW_RPC_URL (docs/OPS-DEPLOY.md, "Crew alarms").`);
      throw new HoldingError('mismatch', `${bad.length} wallet(s): logs and balance do not reconcile (${bad.map(([, why]) => why).join(', ')})`, { wallets: bad.map(([w]) => w) });
    }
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
      if (!s.alarmsChecked) { s.alarmsChecked = true; checkAlarms(); }
    }
    if (min < 0n) min = 0n;
    const heldSince = T !== null && current >= T && crossBlock !== null ? (await blockTime(crossBlock)) * 1000 : null;
    let dipAt = null;
    if (T !== null && min < T) dipAt = b < T || dipBlock === null ? s.windowStartTs * 1000 : (await blockTime(dipBlock)) * 1000;
    return { current, windowMin: min, heldSince, dipAt, eligible: T !== null && W.length > 0 && min >= T, wallets: W.length, head: s.head, windowStartBlock: s.windowStartBlock, logs: rows };
  }

  return {
    snapshot, prepare, measure, blockTime, forget, stats, tuning, checkAlarms,
    /** Wallets that used up their request budget in the last check they were in (count for /crewstats). */
    busyWallets: () => busyNow.size,
    /** Cached rows and wallets (for /crewstats and the alarms). */
    cacheStats: () => ({ rows: Number(q('SELECT COUNT(*) AS n FROM holding_logs').get().n), wallets: Number(q('SELECT COUNT(*) AS n FROM holding_ranges').get().n), busy: busyNow.size }),
    close: () => { if (!givenDb) try { db.close(); } catch { /* already closed */ } },
  };
}
