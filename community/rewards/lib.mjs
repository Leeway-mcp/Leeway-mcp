// Shared, pure helpers for the reference epoch engine and the payout runner (no holder rewards are paid).
// Everything that touches amounts or weights is BigInt. No floats, no clocks, no randomness:
// the same inputs always produce the same bytes.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { getAddress } from 'viem';

export const GENESIS = '0'.repeat(64);
export const ZERO = '0x' + '0'.repeat(40);
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const HERE = path.dirname(fileURLToPath(import.meta.url));
/** True when the module at `url` is the script node was started with. */
export const isMain = (url) => { if (!process.argv[1]) return false; const n = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p)); return n(process.argv[1]) === n(fileURLToPath(url)); };

/* ---------- canonical JSON + manifest (same scheme as server/src/policy.js) ---------- */
export const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : JSON.stringify(v));
export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const manifestOf = ({ manifest, ...rest }) => sha256(canonical(rest));
export const withManifest = (obj) => ({ ...obj, manifest: manifestOf(obj) });

/** Stable on-disk form: canonical key order, 2-space indent, trailing newline. */
export const sortKeys = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]))
  : Array.isArray(v) ? v.map(sortKeys) : v);
export const stableJson = (v) => JSON.stringify(sortKeys(v), null, 2) + '\n';

export const writeFileAtomic = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
};

/* ---------- small utils ---------- */
export const lc = (a) => String(a).toLowerCase();
export const checksum = (a) => getAddress(lc(a));
export const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a));
export const byAddr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export const toUnits = (whole, decimals) => {
  const s = String(whole).trim();
  if (!/^\d+$/.test(s)) throw new Error(`expected a whole number of tokens, got "${whole}"`);
  return BigInt(s) * 10n ** BigInt(decimals);
};
export const isoToSec = (iso) => {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || !/Z$/.test(String(iso))) throw new Error(`expected an ISO UTC time ending in Z, got "${iso}"`);
  if (ms % 1000) throw new Error(`epoch boundaries must be whole seconds: ${iso}`);
  return ms / 1000;
};
export const fmtUnits = (wei, decimals = 18, places = 4) => {
  const neg = wei < 0n; const v = neg ? -wei : wei;
  const base = 10n ** BigInt(decimals);
  const int = v / base; const frac = (v % base).toString().padStart(decimals, '0').slice(0, places);
  return `${neg ? '-' : ''}${int.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${places ? '.' + frac : ''}`;
};

/* ---------- config ---------- */
export const DEFAULT_CONFIG = path.join(HERE, 'config.json');
export function loadConfig(file = DEFAULT_CONFIG) {
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  return normalizeConfig(cfg);
}
export function normalizeConfig(cfg) {
  const need = ['token', 'chainId', 'deployBlock', 'decimals', 'epochs', 'minTwabTokens', 'maxShareBps', 'treasury'];
  for (const k of need) if (cfg[k] === undefined) throw new Error(`config: missing "${k}"`);
  if (!isAddr(cfg.token)) throw new Error('config: token is not an address');
  if (!(cfg.maxShareBps > 0 && cfg.maxShareBps <= 10000 && Number.isInteger(cfg.maxShareBps))) throw new Error('config: maxShareBps must be an integer in 1..10000');
  const ids = new Set();
  for (const e of cfg.epochs) {
    if (ids.has(String(e.id))) throw new Error(`config: duplicate epoch id ${e.id}`);
    ids.add(String(e.id));
    if (isoToSec(e.end) <= isoToSec(e.start)) throw new Error(`config: epoch ${e.id} ends before it starts`);
    toUnits(e.poolTokens, cfg.decimals);
  }
  if (!isAddr(cfg.treasury) && !/^TODO/.test(String(cfg.treasury))) throw new Error('config: treasury must be an address (or a "TODO…" placeholder until the owner sets it)');
  for (const x of cfg.exclude || []) if (!isAddr(x.address)) throw new Error(`config: bad exclude address ${x.address}`);
  for (const a of cfg.includeContracts || []) if (!isAddr(typeof a === 'string' ? a : a.address)) throw new Error(`config: bad includeContracts address ${JSON.stringify(a)}`);
  return {
    confirmations: 1200, excludeContracts: true, includeContracts: [], exclude: [], ...cfg,
    token: lc(cfg.token),
  };
}
/** The treasury address (lowercase). Throws while config.treasury is still a TODO placeholder. */
export const requireTreasury = (cfg) => {
  if (!isAddr(cfg.treasury)) throw new Error('config.treasury is not set yet (still a placeholder): the owner must set the treasury address first');
  return lc(cfg.treasury);
};
export const DEAD = '0x000000000000000000000000000000000000dead';
/** Addresses that must never receive a payout: treasury, zero, dEaD, the token and every config exclusion. */
export const rejectList = (cfg) => {
  const m = new Map([[ZERO, 'zero address'], [DEAD, 'burn address'], [lc(cfg.token), 'the token contract']]);
  for (const x of cfg.exclude || []) m.set(lc(x.address), x.reason || 'excluded by config');
  if (isAddr(cfg.treasury)) m.set(lc(cfg.treasury), 'the treasury');
  return m;
};
export const findEpoch = (cfg, id) => {
  const i = cfg.epochs.findIndex((e) => String(e.id) === String(id));
  if (i < 0) throw new Error(`epoch ${id} is not in config.epochs`);
  return { epoch: cfg.epochs[i], prev: i > 0 ? cfg.epochs[i - 1] : null, index: i };
};

/* ---------- log normalisation ---------- */
/** Raw eth_getLogs entry -> {block, logIndex, tx, from, to, value} (lowercase addresses, BigInt value). */
export const decodeTransfer = (l) => ({
  block: Number(BigInt(l.blockNumber)),
  logIndex: Number(BigInt(l.logIndex)),
  tx: lc(l.transactionHash),
  from: '0x' + lc(l.topics[1]).slice(26),
  to: '0x' + lc(l.topics[2]).slice(26),
  value: BigInt(l.data === '0x' ? 0 : l.data),
});
export const sortLogs = (logs) => [...logs].sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);

/** Replay balances up to and including `uptoBlock`. The zero address is the mint source and the
 *  burn sink, so it is never given a balance: sum(balances) == minted - burned == totalSupply. */
export function replayBalances(logs, uptoBlock = Infinity) {
  const bal = new Map();
  const add = (a, v) => { if (a === ZERO) return; const n = (bal.get(a) || 0n) + v; if (n === 0n) bal.delete(a); else bal.set(a, n); };
  for (const l of sortLogs(logs)) {
    if (l.block > uptoBlock) break;
    add(l.from, -l.value); add(l.to, l.value);
  }
  for (const [a, v] of bal) if (v < 0n) throw new Error(`negative balance for ${a} — logs are incomplete or out of order`);
  return bal;
}

/* ---------- TWAB ---------- */
/**
 * Time-weighted balances over [start, end) seconds.
 * A transfer in a block with timestamp t changes the balance from second t onwards.
 * Returns Map(address -> balanceSeconds). twab = balanceSeconds / (end - start).
 */
export function balanceSeconds(logs, blockTime, start, end) {
  const bal = new Map(); const acc = new Map(); const last = new Map();
  const clamp = (t) => (t < start ? start : t > end ? end : t);
  const settle = (a, t) => {
    const b = bal.get(a) || 0n;
    const from = last.get(a) ?? start;
    const dt = BigInt(clamp(t) - clamp(from));
    if (b !== 0n && dt > 0n) acc.set(a, (acc.get(a) || 0n) + b * dt);
    last.set(a, t);
  };
  for (const l of sortLogs(logs)) {
    const t = blockTime(l.block);
    if (t === undefined) throw new Error(`no timestamp for block ${l.block}`);
    if (t >= end) break;
    for (const [a, d] of [[l.from, -l.value], [l.to, l.value]]) {
      if (a === ZERO) continue;
      settle(a, t);
      const n = (bal.get(a) || 0n) + d;
      if (n < 0n) throw new Error(`negative balance for ${a} at block ${l.block}`);
      bal.set(a, n);
    }
  }
  for (const a of bal.keys()) settle(a, end);
  for (const [a, v] of acc) if (v === 0n) acc.delete(a);
  return { seconds: acc, balancesAtEnd: bal };
}

/* ---------- cap with iterative redistribution ---------- */
/**
 * weights: Map(address -> BigInt > 0). Returns { capped:Set, cap:BigInt, infeasible:boolean, rounds }.
 * A wallet is capped when its proportional share of what is left for uncapped wallets exceeds `cap`.
 * Capping one wallet frees pool for the rest, which can push others over: repeat until stable.
 */
export function solveCaps(weights, pool, maxShareBps) {
  const cap = (pool * BigInt(maxShareBps)) / 10000n;
  const capped = new Set();
  let rounds = 0;
  if (maxShareBps >= 10000) return { capped, cap: pool, infeasible: false, rounds };
  // If n * cap < pool the cap cannot be honoured while paying out the whole pool.
  if (BigInt(weights.size) * cap < pool) return { capped, cap, infeasible: true, rounds };
  for (;;) {
    rounds++;
    const R = pool - BigInt(capped.size) * cap;
    let W = 0n;
    for (const [a, w] of weights) if (!capped.has(a)) W += w;
    const over = [];
    for (const [a, w] of weights) if (!capped.has(a) && w * R > cap * W) over.push(a);
    if (!over.length) return { capped, cap, infeasible: false, rounds };
    for (const a of over) capped.add(a);
  }
}

/**
 * Largest-remainder split of `total` in proportion to weights. Sum of the result == total exactly.
 * Leftover wei go to the largest remainders; ties broken by address ascending.
 */
export function largestRemainder(weights, total) {
  const entries = [...weights].sort((x, y) => byAddr(x[0], y[0]));
  const out = new Map();
  if (!entries.length) return out;
  let W = 0n; for (const [, w] of entries) W += w;
  if (W === 0n) throw new Error('largestRemainder: zero total weight');
  let given = 0n;
  const rems = [];
  for (const [a, w] of entries) {
    const num = w * total;
    const q = num / W;
    out.set(a, q); given += q;
    rems.push([a, num % W]);
  }
  let left = total - given;
  rems.sort((x, y) => (x[1] > y[1] ? -1 : x[1] < y[1] ? 1 : byAddr(x[0], y[0])));
  for (let i = 0; left > 0n; i++, left--) out.set(rems[i][0], out.get(rems[i][0]) + 1n);
  return out;
}

/** Full allocation: caps first, then exact largest-remainder rounding among uncapped wallets. */
export function allocate(weights, pool, maxShareBps) {
  const sol = solveCaps(weights, pool, maxShareBps);
  if (sol.infeasible) {
    // Every wallet would hit the cap: split equally (the limit of capping), still exact to the wei.
    const eq = new Map([...weights.keys()].map((a) => [a, 1n]));
    return { amounts: largestRemainder(eq, pool), ...sol };
  }
  const free = new Map([...weights].filter(([a]) => !sol.capped.has(a)));
  const R = pool - BigInt(sol.capped.size) * sol.cap;
  // When the cap is feasible (n * cap >= pool) at least one wallet always stays uncapped.
  if (!free.size) throw new Error('allocate: every wallet capped with pool left over');
  const amounts = largestRemainder(free, R);
  for (const a of sol.capped) amounts.set(a, sol.cap);
  return { amounts, ...sol };
}

/* ---------- payout schema ---------- */
/** Every kind the shared payout schema (and rewards/pay.mjs) accepts. */
export const PAYOUT_KINDS = Object.freeze(['rewards', 'contest', 'quests', 'bounty', 'security-round']);
export function validatePayout(doc) {
  const errs = [];
  const req = ['kind', 'id', 'token', 'chainId', 'decimals', 'total', 'recipients', 'meta', 'prevManifest', 'manifest'];
  for (const k of req) if (doc?.[k] === undefined) errs.push(`missing field "${k}"`);
  if (errs.length) return errs;
  if (!PAYOUT_KINDS.includes(doc.kind)) errs.push(`kind must be "rewards", "contest", "quests", "bounty" or "security-round"`);
  if (typeof doc.id !== 'string') errs.push('id must be a string');
  if (!isAddr(doc.token)) errs.push('token is not an address');
  if (!/^\d+$/.test(doc.total)) errs.push('total must be a decimal wei string');
  if (!/^[0-9a-f]{64}$/.test(doc.prevManifest)) errs.push('prevManifest must be 64 hex chars');
  if (!/^[0-9a-f]{64}$/.test(doc.manifest)) errs.push('manifest must be 64 hex chars');
  if (!Array.isArray(doc.recipients)) { errs.push('recipients must be an array'); return errs; }
  const seen = new Set(); let sum = 0n;
  doc.recipients.forEach((r, i) => {
    if (!isAddr(r.address)) errs.push(`recipient ${i}: bad address`);
    else if (seen.has(lc(r.address))) errs.push(`recipient ${i}: duplicate address ${r.address}`);
    else seen.add(lc(r.address));
    if (!/^\d+$/.test(String(r.amount)) || BigInt(r.amount) <= 0n) errs.push(`recipient ${i}: amount must be a positive wei string`);
    else sum += BigInt(r.amount);
  });
  if (/^\d+$/.test(doc.total) && sum !== BigInt(doc.total)) errs.push(`recipients sum ${sum} != total ${doc.total}`);
  return errs;
}

export const parseArgs = (argv) => {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) out[k] = v;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) out[k] = argv[++i];
      else out[k] = true;
    } else out._.push(a);
  }
  return out;
};

/* ---------- exclusive lock files (pay runs, holders store) ---------- */
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
/**
 * Take an exclusive lock by creating `file` with O_EXCL ('wx'). Returns a release function, or throws when another
 * live holder has it. A lock is stale (and taken over) when its process is gone on this host, or it is older than staleMs.
 */
export function acquireLock(file, { staleMs = 86_400_000, now = Date.now } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx');
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), at: new Date(now()).toISOString() })); } finally { fs.closeSync(fd); }
      let released = false;
      return () => { if (released) return; released = true; try { fs.unlinkSync(file); } catch { /* already gone */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let info = {}; try { info = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* half-written or unreadable */ }
      let at = Date.parse(info.at); if (!Number.isFinite(at)) { try { at = fs.statSync(file).mtimeMs; } catch { continue; } }
      const dead = info.host === os.hostname() && Number.isInteger(info.pid) && info.pid !== process.pid && !pidAlive(info.pid);
      if (attempt === 0 && (dead || now() - at > staleMs)) { try { fs.unlinkSync(file); } catch { /* raced */ } continue; }
      throw new Error(`locked: ${file} is held by pid ${info.pid ?? '?'} on ${info.host ?? '?'} since ${info.at ?? '?'}; if no other run is active, delete the lock file`);
    }
  }
  throw new Error(`could not take the lock ${file}`);
}
/** Run fn while holding the lock, waiting up to waitMs for it. */
export async function withLock(file, fn, { waitMs = 30_000, staleMs = 120_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  const until = now() + waitMs; let release;
  for (;;) {
    try { release = acquireLock(file, { staleMs, now }); break; } catch (e) {
      if (!/^locked:/.test(e.message) || now() >= until) throw e;
      await sleep(25);
    }
  }
  try { return await fn(); } finally { release(); }
}
