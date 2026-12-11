// Transfer-log indexer for the $LEEWAY token.
// Reads only public chain data over JSON-RPC, caches it under rewards/cache/ (gitignored) so reruns
// are fast, and never indexes past head - confirmations, so the cache only ever holds data that
// will not be reorganised away. Every cached value is a pure function of the chain, so two people
// with two different caches still compute byte-identical epochs.
//
// Spam: anyone can make the token emit zero-value Transfer logs (and transfers to oneself) for gas
// alone. They cannot change any balance, so they are dropped at ingest and pruned from a cache
// written by an older version (cache format 2). A sync that fetched nothing new does not rewrite
// logs.json: only the small cursor file (the block indexed to) is written.
//
// CLI:  node rewards/indexer.mjs [--config path] [--to <block>]     (syncs logs and prints a summary)
import fs from 'node:fs';
import path from 'node:path';
import { createPublicClient, http } from 'viem';
import {
  HERE, TRANSFER_TOPIC, isMain, decodeTransfer, sortLogs, loadConfig, parseArgs, writeFileAtomic, lc,
} from './lib.mjs';

export const DEFAULT_CACHE = path.join(HERE, 'cache');
const hex = (n) => '0x' + BigInt(n).toString(16);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** viem-backed JSON-RPC client. Retries are done here, not inside viem, so backoff is visible. */
export function httpRpc(url, { timeout = 30_000 } = {}) {
  const client = createPublicClient({ transport: http(url, { retryCount: 0, timeout }) });
  return { request: (args) => client.request(args) };
}

/** Errors that retrying cannot fix: the node has pruned that historical state. */
export const isPrunedStateError = (e) => /historical state|missing trie node|state .*not available|pruned/i.test(String(e?.details || '') + ' ' + String(e?.message || e));

export async function withRetry(fn, { tries = 6, baseMs = 400, log = () => {}, what = 'rpc' } = {}) {
  let err;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) {
      err = e;
      if (isPrunedStateError(e)) throw e;
      if (i < tries - 1) { const ms = baseMs * 2 ** i; log(`  ${what} failed (${short(e)}), retry in ${ms}ms`); await sleep(ms); }
    }
  }
  throw err;
}
const short = (e) => String(e?.shortMessage || e?.message || e).split('\n')[0].slice(0, 120);

async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };
/** Cache format: 2 = no-op transfers (zero value, or from == to) are never stored. */
export const CACHE_FORMAT = 2;
/** A transfer that can change a balance (decoded log, value as bigint or decimal string). */
export const movesTokens = (l) => BigInt(l.value) !== 0n && lc(l.from) !== lc(l.to);

/**
 * @param {object} o
 * @param {{request:Function}} o.rpc       JSON-RPC client (httpRpc or an in-memory fixture)
 * @param {object} o.config                normalised config (lib.loadConfig)
 * @param {string|null} o.cacheDir         directory for the cache, or null for memory only
 */
export function createIndexer({ rpc, config, cacheDir = DEFAULT_CACHE, log = () => {}, concurrency = 4, maxChunk = 5_000_000 }) {
  const dir = cacheDir ? path.join(cacheDir, `${config.chainId}-${lc(config.token)}`) : null;
  const files = dir && { logs: path.join(dir, 'logs.json'), cursor: path.join(dir, 'cursor.json'), blocks: path.join(dir, 'blocks.json'), code: path.join(dir, 'code.json') };
  const call = (method, params = [], what = method) => withRetry(() => rpc.request({ method, params }), { log, what });

  let logsState = (files && readJson(files.logs, null)) || null;
  if (logsState && (logsState.token !== lc(config.token) || logsState.chainId !== config.chainId || logsState.deployBlock !== config.deployBlock)) logsState = null;
  let logsDirty = false;
  if (logsState && logsState.format !== CACHE_FORMAT) {
    // an older cache may hold spam: prune it once, then it is format 2
    const before = logsState.logs.length;
    logsState.logs = logsState.logs.filter(movesTokens);
    logsState.format = CACHE_FORMAT;
    logsDirty = true;
    if (logsState.logs.length !== before) log(`  logs: pruned ${before - logsState.logs.length} no-op transfers from the cache`);
  }
  let savedLogsTo = logsState?.toBlock ?? null; // the toBlock logs.json holds
  if (logsState && files) {
    // the cursor may be ahead of logs.json: blocks after logsToBlock were indexed and held no transfer
    const cur = readJson(files.cursor, null);
    if (cur && cur.logsToBlock === logsState.toBlock && Number.isSafeInteger(cur.toBlock) && cur.toBlock > logsState.toBlock) logsState.toBlock = cur.toBlock;
  }
  const blocks = new Map(Object.entries((files && readJson(files.blocks, {})) || {}).map(([k, v]) => [Number(k), v]));
  const code = new Map(Object.entries((files && readJson(files.code, {})) || {}));
  const save = {
    logs: () => { if (!files) return; writeFileAtomic(files.logs, JSON.stringify(logsState)); savedLogsTo = logsState.toBlock; },
    cursor: () => files && writeFileAtomic(files.cursor, JSON.stringify({ logsToBlock: savedLogsTo, toBlock: logsState.toBlock })),
    blocks: () => files && writeFileAtomic(files.blocks, JSON.stringify(Object.fromEntries([...blocks].sort((a, b) => a[0] - b[0])))),
    code: () => files && writeFileAtomic(files.code, JSON.stringify(Object.fromEntries([...code].sort()))),
  };

  const api = {
    async chainId() { return Number(BigInt(await call('eth_chainId'))); },
    async head() { return Number(BigInt(await call('eth_blockNumber'))); },
    /** Highest block we are willing to index: head minus the confirmation margin. */
    async safeHead() { return Math.max(0, (await api.head()) - (config.confirmations ?? 0)); },

    /** Sync Transfer logs up to `target` (inclusive, clamped to safeHead). Returns decoded logs. */
    async syncLogs(target) {
      const safe = await api.safeHead();
      const to = Math.min(target ?? safe, safe);
      if (!logsState) { logsState = { format: CACHE_FORMAT, token: lc(config.token), chainId: config.chainId, deployBlock: config.deployBlock, toBlock: config.deployBlock - 1, logs: [] }; logsDirty = true; }
      const startTo = logsState.toBlock;
      let from = logsState.toBlock + 1;
      let chunk = maxChunk;
      let fetched = 0; let dropped = 0;
      while (from <= to) {
        const end = Math.min(from + chunk - 1, to);
        let raw;
        try {
          raw = await rpc.request({ method: 'eth_getLogs', params: [{ address: config.token, topics: [TRANSFER_TOPIC], fromBlock: hex(from), toBlock: hex(end) }] });
        } catch (e) {
          if (chunk > 1) { chunk = Math.max(1, Math.floor(chunk / 2)); log(`  getLogs ${from}-${end} failed (${short(e)}), chunk -> ${chunk}`); await sleep(250); continue; }
          raw = await withRetry(() => rpc.request({ method: 'eth_getLogs', params: [{ address: config.token, topics: [TRANSFER_TOPIC], fromBlock: hex(from), toBlock: hex(end) }] }), { log, what: 'getLogs' });
        }
        const all = raw.filter((l) => !l.removed && lc(l.address) === lc(config.token)).map(decodeTransfer);
        const decoded = all.filter(movesTokens).map((l) => ({ ...l, value: l.value.toString() }));
        dropped += all.length - decoded.length;
        for (const l of decoded) logsState.logs.push(l);
        logsState.toBlock = end;
        fetched += decoded.length;
        from = end + 1;
        if (chunk < maxChunk) chunk = Math.min(maxChunk, chunk * 2);
      }
      if (fetched) {
        // de-duplicate defensively (block, logIndex is unique) and keep canonical order
        const seen = new Set();
        logsState.logs = sortLogs(logsState.logs).filter((l) => { const k = `${l.block}:${l.logIndex}`; if (seen.has(k)) return false; seen.add(k); return true; });
      }
      // never rewrite the whole cache when nothing new was fetched: only the cursor moves
      if (fetched || logsDirty) { save.logs(); logsDirty = false; } else if (logsState.toBlock !== startTo) save.cursor();
      log(`  logs: ${logsState.logs.length} transfers indexed to block ${logsState.toBlock} (+${fetched} new${dropped ? `, ${dropped} no-op transfers dropped` : ''})`);
      return api.logs();
    },
    logs() { return (logsState?.logs || []).map((l) => ({ ...l, value: BigInt(l.value) })); },
    indexedTo() { return logsState?.toBlock ?? config.deployBlock - 1; },

    async blockTime(n) {
      if (blocks.has(n)) return blocks.get(n);
      const b = await call('eth_getBlockByNumber', [hex(n), false], `getBlock ${n}`);
      if (!b) throw new Error(`block ${n} not found`);
      const t = Number(BigInt(b.timestamp));
      blocks.set(n, t);
      return t;
    },
    /** Fetch (and cache) timestamps for many blocks. */
    async ensureTimestamps(list) {
      const missing = [...new Set(list)].filter((n) => !blocks.has(n)).sort((a, b) => a - b);
      if (missing.length) log(`  fetching ${missing.length} block timestamps`);
      await pool(missing, concurrency, (n) => api.blockTime(n));
      if (missing.length) save.blocks();
    },
    blockTimeSync(n) { return blocks.get(n); },

    /** First block with timestamp >= ts, searching [lo, hi]. Returns null if hi is still before ts. */
    async blockAtOrAfter(ts, lo = 0, hi) {
      hi = hi ?? await api.safeHead();
      if (await api.blockTime(hi) < ts) return null;
      if (await api.blockTime(lo) >= ts) return lo;
      while (hi - lo > 1) { // invariant: t(lo) < ts <= t(hi)
        const mid = Math.floor((lo + hi) / 2);
        if (await api.blockTime(mid) >= ts) hi = mid; else lo = mid;
      }
      save.blocks();
      return hi;
    },

    /** 'eoa' | 'contract' | 'delegated' (EIP-7702 EOA: code is 0xef0100 + address) at a given block. */
    async codeKind(addr, block) {
      const k = `${lc(addr)}@${block}`;
      if (code.has(k)) return code.get(k);
      const c = lc(await call('eth_getCode', [lc(addr), hex(block)], `getCode ${addr}`));
      const kind = !c || c === '0x' ? 'eoa' : c.startsWith('0xef0100') && c.length === 2 + 46 ? 'delegated' : 'contract';
      code.set(k, kind);
      return kind;
    },
    async codeKinds(addrs, block) {
      const out = new Map();
      await pool(addrs, concurrency, async (a) => out.set(a, await api.codeKind(a, block)));
      save.code();
      return out;
    },

    async totalSupply(block) {
      const r = await call('eth_call', [{ to: config.token, data: '0x18160ddd' }, block === undefined ? 'latest' : hex(block)], 'totalSupply');
      return BigInt(r);
    },
  };
  return api;
}

/* ---------- CLI ---------- */
if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(args.config);
  const rpc = httpRpc(args.rpc || config.rpc);
  const ix = createIndexer({ rpc, config, log: (m) => console.error(m) });
  const cid = await ix.chainId();
  if (cid !== config.chainId) { console.error(`RPC chainId ${cid} != config ${config.chainId}`); process.exit(1); }
  const logs = await ix.syncLogs(args.to ? Number(args.to) : undefined);
  console.log(JSON.stringify({ transfers: logs.length, indexedTo: ix.indexedTo(), firstBlock: logs[0]?.block ?? null }, null, 2));
}
