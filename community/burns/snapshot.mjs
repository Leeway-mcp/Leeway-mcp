#!/usr/bin/env node
// $LEEWAY burn ledger: every Transfer of the token to the 0x…dEaD address on Robinhood Chain,
// read from public chain data. Writes site/token/burns.json (the site renders it and refreshes it live).
// Usage: node community/burns/snapshot.mjs [--out path] [--span blocks]   (--span: blocks per eth_getLogs, default 5,000,000)
// readBurns({ rpcUrl, fetchImpl, span }) is also used by the bot's /burns command (community/info/bot-module.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RPC = 'https://rpc.mainnet.chain.robinhood.com';
export const TOKEN = '0x5be29ba60b02e87e50c50b7a75b28cba204ab986';
export const DEAD = '0x000000000000000000000000000000000000dEaD';
export const DEPLOY_BLOCK = 129188988;
export const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const pad = (a) => '0x' + a.slice(2).toLowerCase().padStart(64, '0');

const group = (d) => d.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
/**
 * Burn line figures from a burns.json document (or readBurns() result), for posts and creatives:
 * whole tokens burned (rounded down, grouped "55,439,010"), percent of the on-chain totalSupply rounded half-up
 * to 0.01% ("5.54%", exact BigInt math, the rule the bughunt creatives use), and the number of burns.
 * Also used by community/announce (Telegram release posts).
 */
export function burnSummary(d) {
  const ok = (v) => typeof v === 'string' && /^\d{1,78}$/.test(v);
  if (!d || !ok(d.burned) || !ok(d.totalSupply) || BigInt(d.totalSupply) === 0n || !Number.isInteger(d.count) || d.count < 0) throw new Error('unexpected burns data');
  const burned = BigInt(d.burned), supply = BigInt(d.totalSupply);
  const bps = (burned * 20000n + supply) / (2n * supply); // basis points, half-up
  return { tokens: group((burned / 10n ** 18n).toString()), pct: `${bps / 100n}.${String(bps % 100n).padStart(2, '0')}%`, count: d.count, updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : null };
}

/**
 * JSON-RPC call with retry on HTTP 429. Also used by payments/verify-burn.mjs. Every attempt is bounded by timeoutMs
 * (an RPC that never answers cannot hang the caller; red team AP-1); retries429 sets how often a 429 is retried (an
 * interactive check uses 1).
 */
export async function rpc(method, params, rpcUrl = RPC, fetchImpl = globalThis.fetch, { timeoutMs = 30_000, retries429 = 4 } = {}) {
  for (let i = 0; i <= retries429; i++) {
    let timer;
    const timeout = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`${method}: timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs); });
    let r; let j;
    try {
      r = await Promise.race([fetchImpl(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeoutMs) }), timeout]);
      if (r.status === 429) { clearTimeout(timer); if (i < retries429) await new Promise((ok) => setTimeout(ok, 800 * (i + 1))); continue; }
      j = await Promise.race([r.json(), timeout]);
    } finally { clearTimeout(timer); }
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    return j.result;
  }
  throw new Error(`${method}: rate limited`);
}

/**
 * Blocks per eth_getLogs query. The Robinhood Chain RPC refuses a query that spans more than 10,000,000 blocks
 * ("query spans N blocks ... only 10000000 are allowed"); 5,000,000 leaves room if that cap is ever lowered.
 */
export const LOG_SPAN = 5_000_000;

/**
 * Inclusive [from, to] block windows of at most `span` blocks covering from..to, in ascending order. Always at least
 * one window, even when `to` is below `from` (the RPC then answers an empty list), so a caller still sends one query.
 */
export function logWindows(from, to, span = LOG_SPAN) {
  if (!Number.isSafeInteger(span) || span < 1) throw new Error('log span must be a positive whole number of blocks');
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) throw new Error('log window bounds must be whole block numbers');
  const out = [];
  for (let a = from; ; a += span) {
    const b = Math.min(to, a + span - 1);
    out.push([a, b]);
    if (b >= to) break;
  }
  return out;
}

/**
 * All burns (Transfer to dEaD), oldest first (block, then log index), with block time. Logs are never pruned on this
 * RPC. The logs are read in windows of `span` blocks (default LOG_SPAN), one query after another, each with the
 * rpc() retries; a window that fails fails the whole read (a ledger with a gap is never returned).
 */
export async function readBurns({ rpcUrl = RPC, fetchImpl = globalThis.fetch, span = LOG_SPAN } = {}) {
  const head = parseInt(await rpc('eth_blockNumber', [], rpcUrl, fetchImpl), 16);
  if (!Number.isSafeInteger(head)) throw new Error('eth_blockNumber: bad result');
  const logs = [];
  for (const [from, to] of logWindows(DEPLOY_BLOCK, head, span)) {
    const got = await rpc('eth_getLogs', [{ address: TOKEN, fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16), topics: [TRANSFER, null, pad(DEAD)] }], rpcUrl, fetchImpl);
    if (!Array.isArray(got)) throw new Error('eth_getLogs: bad result');
    logs.push(...got);
  }
  logs.sort((a, b) => parseInt(a.blockNumber, 16) - parseInt(b.blockNumber, 16) || parseInt(a.logIndex, 16) - parseInt(b.logIndex, 16));
  const times = {};
  for (const b of [...new Set(logs.map((l) => l.blockNumber))]) times[b] = parseInt((await rpc('eth_getBlockByNumber', [b, false], rpcUrl, fetchImpl)).timestamp, 16);
  const supply = BigInt(await rpc('eth_call', [{ to: TOKEN, data: '0x18160ddd' }, 'latest'], rpcUrl, fetchImpl));
  let total = 0n;
  const burns = logs.map((l, i) => { const v = BigInt(l.data); total += v; return { n: i + 1, block: parseInt(l.blockNumber, 16), time: new Date(times[l.blockNumber] * 1000).toISOString(), amount: v.toString(), tx: l.transactionHash, from: '0x' + l.topics[1].slice(26) }; });
  return {
    token: TOKEN, chainId: 4663, chain: 'Robinhood Chain', deadAddress: DEAD, headBlock: head,
    totalSupply: supply.toString(), burned: total.toString(),
    burnedBps: Number((total * 10000n) / supply), count: burns.length,
    updatedAt: new Date().toISOString(), burns,
  };
}

/** The homepages that carry the static burn figures: the English one and its translations (same ids, same numbers). */
export const HOME_PAGES = ['site/index.html', 'site/zh/index.html', 'site/ko/index.html'];

/**
 * The homepage's static burn figures (shown before its script runs) for a burns.json document, computed exactly as
 * server/scripts/check-site-claims.mjs (check 4) computes them: the percent of totalSupply (to 0.01%), whole tokens
 * burned and the number of burns.
 */
export function indexFallback(d) {
  const pct = (Number(BigInt(d.burned) * 1000000n / BigInt(d.totalSupply)) / 10000).toFixed(2) + '%';
  return { pct, total: (BigInt(d.burned) / 10n ** 18n).toLocaleString('en-US'), count: String(d.count) };
}
/**
 * A homepage (site/index.html, or a translated copy in HOME_PAGES) with its five static burn figures set from `d`.
 * Throws unless each one is found exactly once; `file` names the page in that error.
 */
export function withIndexFallback(html, d, file = 'site/index.html') {
  const f = indexFallback(d);
  const spots = [
    ['heroBurnPct', /(id="heroBurnPct">)[^<]*(<)/, f.pct],
    ['burnTotal', /(id="burnTotal">)[^<]*(<)/, f.total],
    ['burnPct', /(id="burnPct">)[^<]*(<)/, f.pct],
    ['burnCount', /(id="burnCount">)[^<]*(<)/, f.count],
    ['burns__bar', /(class="burns__bar"[^>]*><span style="--p:)[^"]*(")/, f.pct],
  ];
  for (const [name, re, value] of spots) {
    const n = (html.match(new RegExp(re.source, 'g')) ?? []).length;
    if (n !== 1) throw new Error(`${file}: the burn figure ${name} appears ${n} times (expected once): update it by hand`);
    html = html.replace(re, (_, a, b) => `${a}${value}${b}`);
  }
  return html;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const i = process.argv.indexOf('--out');
  const out = i > 0 ? process.argv[i + 1] : path.join(root, 'site/token/burns.json');
  const j = process.argv.indexOf('--span');
  const span = j > 0 ? Number(process.argv[j + 1]) : LOG_SPAN;
  const d = await readBurns({ span });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(d, null, 2) + '\n');
  const tok = (w) => (Number(BigInt(w) / 10n ** 14n) / 1e4).toLocaleString('en-US');
  console.log(`${d.count} burns · ${tok(d.burned)} LEEWAY · ${(d.burnedBps / 100).toFixed(2)}% of supply → ${path.relative(root, out)}`);
  // the site's own snapshot: the homepage's static figures go with it in the same commit (check-site-claims check 4
  // fails CI on main when only burns.json moves, as it did for burn #22)
  if (i < 0) {
    // every page is checked before any is written, so a page that cannot be updated leaves all of them as they were
    const pages = HOME_PAGES.map((rel) => { const file = path.join(root, rel); const before = fs.readFileSync(file, 'utf8'); return { rel, file, before, after: withIndexFallback(before, d, rel) }; });
    for (const { rel, file, before, after } of pages) {
      if (after !== before) { fs.writeFileSync(file, after); console.log(`static burn figures in ${rel} updated: commit it with burns.json`); }
    }
  }
}
