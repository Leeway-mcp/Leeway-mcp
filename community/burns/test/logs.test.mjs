// Burn ledger reader test (community/burns/snapshot.mjs readBurns, and the live read in site/js/burns.js).
// Offline: a fake Robinhood Chain RPC that, like the real one, refuses an eth_getLogs query over more than
// 10,000,000 blocks ("query spans N blocks ... only 10000000 are allowed"). No network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEAD, DEPLOY_BLOCK, LOG_SPAN, TOKEN, TRANSFER, logWindows, pad, readBurns } from '../snapshot.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const E18 = 10n ** 18n;
const MAX_SPAN = 10_000_000;
const word = (v) => '0x' + BigInt(v).toString(16).padStart(64, '0');
const hx = (n) => '0x' + n.toString(16);

/**
 * A fake chain: `head`, burn logs (any order), `refuse429` (a method -> how many 429s before it answers), `failAt`
 * (a block: the getLogs window holding it answers a JSON-RPC error). Records every request.
 */
function fakeChain({ head, logs, refuse429 = {}, failAt = null }) {
  const c = { url: [], calls: [], windows: [], refused: 0, refuse429: { ...refuse429 } };
  c.fetch = async (url, init) => {
    c.url.push(url);
    const { method, params } = JSON.parse(init.body);
    c.calls.push(method);
    if (c.refuse429[method] > 0) { c.refuse429[method]--; return { status: 429, json: async () => ({}) }; }
    const ok = (result) => ({ status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result }) });
    const err = (message) => ({ status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, error: { code: -32602, message } }) });
    if (method === 'eth_blockNumber') return ok(hx(head));
    if (method === 'eth_getLogs') {
      const f = params[0];
      const lo = parseInt(f.fromBlock, 16), hi = f.toBlock === 'latest' ? head : parseInt(f.toBlock, 16);
      const spans = hi - lo + 1;
      if (spans > MAX_SPAN) { c.refused++; return err(`query spans ${spans} blocks from ${lo} to ${hi}, only 10000000 are allowed`); }
      c.windows.push([lo, hi]);
      if (failAt !== null && failAt >= lo && failAt <= hi) return err('internal error');
      if (f.address !== TOKEN || f.topics[0] !== TRANSFER || f.topics[1] !== null || f.topics[2] !== pad(DEAD)) return ok([]);
      return ok(logs.filter((l) => { const b = parseInt(l.blockNumber, 16); return b >= lo && b <= hi; }));
    }
    if (method === 'eth_getBlockByNumber') return ok({ timestamp: hx(1_765_000_000 + (parseInt(params[0], 16) - DEPLOY_BLOCK)) });
    if (method === 'eth_call') return ok(word(1_000_000_000n * E18));
    return err('method not allowed in test');
  };
  return c;
}
const burnLog = (block, logIndex, tokens, txByte, fromByte = '11') => ({
  blockNumber: hx(block), logIndex: hx(logIndex), data: word(BigInt(tokens) * E18), transactionHash: '0x' + txByte.repeat(64),
  topics: [TRANSFER, '0x' + fromByte.padStart(64, '0'), pad(DEAD)], address: TOKEN,
});

// About the real chain on 2026-12-20: head 142,681,107, i.e. 13.49M blocks since the deploy block.
const HEAD = 142_681_107;
// Burns in all three default windows, listed out of order, two in one block (log index decides).
const LOGS = [
  burnLog(HEAD, 3, 1_000, 'f1'),
  burnLog(DEPLOY_BLOCK + 10, 0, 29_227_136, 'a1'),
  burnLog(DEPLOY_BLOCK + 6_000_000, 7, 2_000, 'b2'),
  burnLog(DEPLOY_BLOCK + 6_000_000, 2, 3_000, 'b1'),
  burnLog(DEPLOY_BLOCK + LOG_SPAN - 1, 0, 4_000, 'a2'), // last block of the first window
  burnLog(DEPLOY_BLOCK + LOG_SPAN, 0, 5_000, 'a3'), // first block of the second window
  burnLog(DEPLOY_BLOCK + 12_000_000, 1, 6_000, 'c1'),
];
const ORDER = ['a1', 'a2', 'a3', 'b1', 'b2', 'c1', 'f1'];
const totalOf = (logs) => logs.reduce((s, l) => s + BigInt(l.data), 0n);

/* ---------- the fake behaves like the real RPC ---------- */
{
  const ch = fakeChain({ head: HEAD, logs: LOGS });
  let msg = '';
  try { await readBurns({ rpcUrl: 'https://rpc.test', fetchImpl: ch.fetch, span: HEAD - DEPLOY_BLOCK + 1 }); } catch (e) { msg = e.message; }
  check('fake RPC: one query from the deploy block to the head is refused, as on the real chain (the bug)', /query spans 13492120 blocks.*only 10000000 are allowed/.test(msg) && ch.refused === 1, msg);
}

/* ---------- windows ---------- */
{
  const w = logWindows(DEPLOY_BLOCK, HEAD);
  const contiguous = w.every(([a, b], i) => a <= b && (i === 0 || a === w[i - 1][1] + 1));
  check('logWindows: 5,000,000-block windows by default, contiguous, from the deploy block to the head', LOG_SPAN === 5_000_000 && w.length === 3 && w[0][0] === DEPLOY_BLOCK && w.at(-1)[1] === HEAD && contiguous && w.every(([a, b]) => b - a + 1 <= LOG_SPAN), JSON.stringify(w));
  check('logWindows: a range that fits one window is one window', JSON.stringify(logWindows(5, 9, 10)) === '[[5,9]]');
  check('logWindows: an exact multiple of the span ends on the head', JSON.stringify(logWindows(1, 20, 10)) === '[[1,10],[11,20]]');
  check('logWindows: head below the start is still one window (one query, empty answer)', JSON.stringify(logWindows(100, 50, 10)) === '[[100,50]]');
  let bad = 0;
  for (const s of [0, -1, 1.5, NaN, Infinity, '5']) { try { logWindows(1, 10, s); } catch { bad++; } }
  check('logWindows: a span that is not a positive whole number is refused', bad === 6);
}

/* ---------- readBurns in windows ---------- */
{
  const ch = fakeChain({ head: HEAD, logs: LOGS });
  const d = await readBurns({ rpcUrl: 'https://rpc.test', fetchImpl: ch.fetch });
  check('readBurns: reads the whole ledger in 3 windows of at most 5,000,000 blocks, none refused', ch.refused === 0 && ch.windows.length === 3 && ch.windows.every(([a, b]) => b - a + 1 <= 5_000_000), JSON.stringify(ch.windows));
  const cover = ch.windows.every(([a, b], i) => i === 0 ? a === DEPLOY_BLOCK : a === ch.windows[i - 1][1] + 1) && ch.windows.at(-1)[1] === HEAD;
  check('readBurns: the windows cover the deploy block to the head with no gap or overlap', cover, JSON.stringify(ch.windows));
  check('readBurns: every burn found, including the ones on a window edge', d.count === LOGS.length && d.burns.length === LOGS.length);
  check('readBurns: oldest first by block, then log index, across windows', d.burns.map((b) => b.tx.slice(2, 4)).join() === ORDER.join() && d.burns.every((b, i) => b.n === i + 1), d.burns.map((b) => b.tx.slice(2, 4)).join());
  check('readBurns: total, percent and head', d.burned === totalOf(LOGS).toString() && d.burnedBps === Number(totalOf(LOGS) * 10000n / (1_000_000_000n * E18)) && d.headBlock === HEAD && d.totalSupply === (1_000_000_000n * E18).toString());
  check('readBurns: block, time, amount, sender of a burn', d.burns[0].block === DEPLOY_BLOCK + 10 && d.burns[0].time === new Date((1_765_000_000 + 10) * 1000).toISOString() && d.burns[0].amount === (29_227_136n * E18).toString() && d.burns[0].from === '0x' + '11'.padStart(40, '0'));
  check('readBurns: the injected rpcUrl and fetchImpl carry every call', ch.url.length === ch.calls.length && ch.url.every((u) => u === 'https://rpc.test'));
  check('readBurns: one block time read per burn block (two burns share a block)', ch.calls.filter((m) => m === 'eth_getBlockByNumber').length === LOGS.length - 1);
}
{
  const ch = fakeChain({ head: HEAD, logs: LOGS });
  const d = await readBurns({ rpcUrl: 'https://rpc.test', fetchImpl: ch.fetch, span: 10_000_000 });
  check('readBurns span 10,000,000: two windows, the first exactly at the RPC cap, accepted', ch.refused === 0 && ch.windows.length === 2 && ch.windows[0][1] - ch.windows[0][0] + 1 === 10_000_000 && d.count === LOGS.length);
  const ch2 = fakeChain({ head: HEAD, logs: LOGS });
  const d2 = await readBurns({ rpcUrl: 'https://rpc.test', fetchImpl: ch2.fetch, span: 1_000_000 });
  check('readBurns span 1,000,000: 14 windows, same ledger', ch2.windows.length === 14 && JSON.stringify(d2.burns) === JSON.stringify(d.burns));
  let msg = '';
  try { await readBurns({ rpcUrl: 'https://rpc.test', fetchImpl: fakeChain({ head: HEAD, logs: LOGS }).fetch, span: 0 }); } catch (e) { msg = e.message; }
  check('readBurns: a bad span is refused before any log query', /positive whole number/.test(msg), msg);
}
{
  const ch = fakeChain({ head: DEPLOY_BLOCK - 5, logs: [] });
  const d = await readBurns({ rpcUrl: 'https://rpc.test', fetchImpl: ch.fetch });
  check('readBurns: head below the deploy block still sends exactly one eth_getLogs (e5b34259), zero burns', ch.calls.filter((m) => m === 'eth_getLogs').length === 1 && d.count === 0 && d.burned === '0');
}
{
  // 429 on the first two eth_getLogs answers: rpc() retries (800 ms, then 1.6 s), the ledger is the same
  const ch = fakeChain({ head: HEAD, logs: LOGS, refuse429: { eth_getLogs: 2 } });
  const d = await readBurns({ rpcUrl: 'https://rpc.test', fetchImpl: ch.fetch });
  check('readBurns: a rate-limited window is retried (HTTP 429), the ledger is complete', d.count === LOGS.length && ch.windows.length === 3 && ch.calls.filter((m) => m === 'eth_getLogs').length === 5);
}
{
  const ch = fakeChain({ head: HEAD, logs: LOGS, failAt: DEPLOY_BLOCK + 12_000_000 });
  let msg = ''; let d = null;
  try { d = await readBurns({ rpcUrl: 'https://rpc.test', fetchImpl: ch.fetch }); } catch (e) { msg = e.message; }
  check('readBurns: a window that fails fails the read (never a ledger with a gap)', d === null && /eth_getLogs: internal error/.test(msg), msg);
  const bad = fakeChain({ head: HEAD, logs: LOGS });
  const f = bad.fetch;
  bad.fetch = async (u, init) => (JSON.parse(init.body).method === 'eth_getLogs' ? { status: 200, json: async () => ({ result: null }) } : f(u, init));
  msg = '';
  try { await readBurns({ rpcUrl: 'https://rpc.test', fetchImpl: bad.fetch }); } catch (e) { msg = e.message; }
  check('readBurns: a window answered with no list fails the read', /eth_getLogs: bad result/.test(msg), msg);
}

/* ---------- site/js/burns.js live read (the homepage refresh) ---------- */
{
  // burns.js imports ./i18n.js (shared with /zh/ and /ko/); a data: URL module can't resolve a relative import, so the
  // helper is inlined in its place (document is stubbed without <html lang>, so the strings are the English ones).
  const i18n = fs.readFileSync(path.join(HERE, '..', '..', '..', 'site', 'js', 'i18n.js'), 'utf8').replace(/^export /gm, '');
  const src = fs.readFileSync(path.join(HERE, '..', '..', '..', 'site', 'js', 'burns.js'), 'utf8')
    .replace(/^import \{[^}]*\} from '\.\/i18n\.js';$/m, i18n);
  const ch = fakeChain({ head: HEAD, logs: LOGS });
  const el = () => ({ textContent: '', innerHTML: '', style: { setProperty() {} } });
  const nodes = {}; const q = (s) => (nodes[s] ||= el());
  const snap = { totalSupply: (1_000_000_000n * E18).toString(), burned: '0', count: 0, updatedAt: '2026-12-01T00:00:00.000Z', burns: [] };
  const saved = { document: globalThis.document, fetch: globalThis.fetch };
  globalThis.document = { getElementById: (id) => (id === 'burns' ? { querySelector: q } : null) };
  globalThis.fetch = async (url, init) => {
    if (url === 'token/burns.json') return { ok: true, headers: { get: () => 'application/json' }, json: async () => snap };
    return ch.fetch(url, init);
  };
  try {
    await import('data:text/javascript,' + encodeURIComponent(src));
  } finally { globalThis.document = saved.document; globalThis.fetch = saved.fetch; }
  const want = (totalOf(LOGS) / E18).toLocaleString('en-US');
  check('site/js/burns.js: the live read uses windows the RPC accepts and replaces the snapshot', ch.refused === 0 && ch.windows.length === 3 && q('#burnUpdated').textContent === 'live from Robinhood Chain' && q('#burnTotal').textContent === want && q('#burnCount').textContent === LOGS.length, JSON.stringify({ refused: ch.refused, w: ch.windows.length, upd: q('#burnUpdated').textContent, tot: q('#burnTotal').textContent }));
  const rows = q('.burns__rows').innerHTML;
  check('site/js/burns.js: rows newest first, every burn once', ORDER.slice().reverse().every((t, i, a) => i === 0 || rows.indexOf('0x' + t.repeat(4)) > rows.indexOf('0x' + a[i - 1].repeat(4))) && (rows.match(/BURN<\/b>#/g) || []).length === LOGS.length);
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall burn snapshot checks passed');
process.exit(failed ? 1 : 0);
