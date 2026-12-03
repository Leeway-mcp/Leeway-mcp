#!/usr/bin/env node
// Maintainer script: rebuild the Robinhood Chain stock-token candidate list from StockFactory's
// deployment events, verify each candidate on-chain and print a diff against the registry in
// src/equities.js (ROBINHOOD_STOCKS). It NEVER edits the registry: a human copies what it prints
// after reading it. Read-only: eth_blockNumber, eth_getLogs, eth_getCode, eth_getStorageAt, eth_call.
//
// Usage (from server/):
//   node scripts/robinhood-stocks.mjs                 verify candidates that have a Chainlink feed + registry entries
//   node scripts/robinhood-stocks.mjs --all           verify every factory deployment (slow, the RPC rate-limits)
//   node scripts/robinhood-stocks.mjs --feeds f.json  use a saved Chainlink directory instead of fetching it
//   node scripts/robinhood-stocks.mjs --no-reference  skip the Yahoo / Nasdaq reference-price check
//   node scripts/robinhood-stocks.mjs --json          machine-readable output
// Exit code: 0, or 2 when an existing registry entry fails verification.
//
// Eligible for the registry = bytecode present, EIP-1967 beacon slot == RH_BEACON, decimals() == 18,
// paused() == false, a "Robinhood <T> / USD" Chainlink feed whose latestRoundData() is fresh (within its
// heartbeat), and a public reference price for the ticker (drops private companies such as ANT, SPCX).
import { decodeAbiParameters } from 'viem';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { ROBINHOOD_STOCKS, RH_FACTORY, RH_BEACON, RH_DEPLOY_TOPIC, EIP1967_BEACON_SLOT, readRobinhoodToken, robinhoodPrice, robinhoodPremiumPct, referenceQuote } from '../src/equities.js';

export const FEED_DIRECTORY = 'https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json';
const WINDOW = 10_000_000n; // the public RPC answers eth_getLogs over up to 10M blocks
const lc = (a) => String(a || '').toLowerCase();
const hex = (n) => '0x' + n.toString(16);
const decStr = (h) => { try { return decodeAbiParameters([{ type: 'string' }], h)[0]; } catch { return null; } };
const decUint = (h) => { try { return BigInt(h); } catch { return null; } };

/** Map ticker → feed from Chainlink's directory JSON (equity feeds named "Robinhood <T> / USD"; 24/7 variants skipped). */
export function parseFeeds(directory) {
  const out = {};
  for (const f of directory || []) {
    const m = /^Robinhood ([A-Z][A-Z0-9.]{0,9}) \/ USD$/.exec(f.name || '');
    if (!m || !f.proxyAddress) continue;
    out[m[1]] = { feed: f.proxyAddress, feed_decimals: Number(f.decimals), heartbeat_s: Number(f.heartbeat), name: f.name };
  }
  return out;
}

/** Every deployment event of the factory → [{ address, uid, event_name, event_symbol, block }] (latest event wins per address). */
export async function discoverCandidates(rpc, { factory = RH_FACTORY, topic = RH_DEPLOY_TOPIC } = {}) {
  const latest = BigInt(await rpc('robinhood', 'eth_blockNumber', []));
  const byAddr = new Map();
  for (let from = 0n; from <= latest; from += WINDOW) {
    const to = from + WINDOW - 1n < latest ? from + WINDOW - 1n : latest;
    const logs = await rpc('robinhood', 'eth_getLogs', [{ address: factory, topics: [topic], fromBlock: hex(from), toBlock: hex(to) }]);
    for (const l of logs || []) {
      let token, name, symbol;
      try { [token, name, symbol] = decodeAbiParameters([{ type: 'address' }, { type: 'string' }, { type: 'string' }], l.data); } catch { continue; }
      byAddr.set(lc(token), { address: token, uid: l.topics?.[1] ?? null, event_name: name, event_symbol: symbol, block: Number(BigInt(l.blockNumber)) });
    }
  }
  return [...byAddr.values()].sort((a, b) => a.block - b.block);
}

/** Verify one candidate on-chain (and its feed, when the directory has one for its current symbol). */
export async function verifyCandidate(rpc, cand, feeds, { reference, now = new Date() } = {}) {
  const call = (data) => rpc('robinhood', 'eth_call', [{ to: cand.address, data }, 'latest']).catch(() => '0x');
  const problems = [];
  const r = { address: cand.address, event_symbol: cand.event_symbol };
  const code = await rpc('robinhood', 'eth_getCode', [cand.address, 'latest']);
  if (!code || code === '0x') { problems.push('no bytecode'); return { ...r, eligible: false, problems }; }
  const slot = await rpc('robinhood', 'eth_getStorageAt', [cand.address, EIP1967_BEACON_SLOT, 'latest']);
  r.beacon = '0x' + BigInt(slot || '0x0').toString(16).padStart(40, '0');
  if (lc(r.beacon) !== lc(RH_BEACON)) problems.push(`beacon slot ${r.beacon} is not the Robinhood stock beacon`);
  r.name = decStr(await call('0x06fdde03'));
  r.symbol = decStr(await call('0x95d89b41'));
  const dec = decUint(await call('0x313ce567'));
  r.decimals = dec == null ? null : Number(dec);
  const paused = decUint(await call('0x5c975abb'));
  r.paused = paused == null ? null : paused !== 0n;
  if (!r.symbol) problems.push('symbol() unreadable');
  if (r.decimals !== 18) problems.push(`decimals() is ${r.decimals}, expected 18`);
  if (r.paused !== false) problems.push(r.paused ? 'paused() is true' : 'paused() unreadable');
  if (r.symbol && cand.event_symbol && r.symbol !== cand.event_symbol) r.metadata_changed = `deployed as ${cand.event_symbol}, now ${r.symbol}`;
  const f = r.symbol ? feeds[r.symbol] : null;
  if (!f) problems.push('no "Robinhood <T> / USD" Chainlink feed in the directory');
  else {
    Object.assign(r, { feed: f.feed, feed_decimals: f.feed_decimals, heartbeat_s: f.heartbeat_s });
    const entry = { token: `RH${r.symbol}`, chains: { robinhood: cand.address }, robinhood: { decimals: 18, beacon: RH_BEACON, feed: f.feed, feed_decimals: f.feed_decimals, heartbeat_s: f.heartbeat_s } };
    let raw = null;
    try { raw = await readRobinhoodToken(entry, { rpc }); } catch (e) { problems.push(`feed read failed: ${e.message}`); }
    if (raw) {
      const p = robinhoodPrice(entry, raw, now);
      r.feed_updated_at = raw.updated_at ? new Date(raw.updated_at * 1000).toISOString() : null;
      r.ui_multiplier = Number(raw.ui_multiplier) / 1e18;
      if (p.ok) Object.assign(r, { feed_price: p.price, feed_age_s: p.age_s });
      else problems.push(`feed: ${p.verdict}: ${p.reason}`);
      if (p.ok && reference) {
        try {
          const ref = await reference(r.symbol);
          if (!(ref?.price > 0)) throw new Error('no price');
          r.reference = { price: ref.price, source: ref.source, name: ref.name ?? null };
          // a ticker can belong to a different company on the exchange: flag names with no word in common
          const words = (x) => new Set(String(x || '').toLowerCase().replace(/•.*$/, '').split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !['inc', 'corp', 'the', 'class', 'common', 'stock', 'group', 'holding', 'holdings', 'trust', 'fund', 'etf'].includes(w)));
          const a = words(r.name), b = words(ref.name);
          if (ref.name && a.size && ![...a].some((w) => b.has(w))) r.warnings = [`reference name "${ref.name}" shares no word with "${r.name}": check that the ticker is the same company`];
          r.parity_pct = Math.round(robinhoodPremiumPct(p.price, ref.price, p.ui_multiplier) * 1000) / 1000;
        } catch (e) { problems.push(`no public reference price (${e.message.slice(0, 80)})`); }
      }
    }
  }
  return { ...r, eligible: problems.length === 0, problems };
}

/** Diff verified results against the registry. Pure. */
export function diffRegistry(registry, results, candidates) {
  const byAddr = new Map(results.map((x) => [lc(x.address), x]));
  const fromFactory = new Set((candidates || []).map((c) => lc(c.address)));
  const reg = new Map(registry.map((e) => [e.symbol, e]));
  const out = [];
  for (const e of registry) {
    const addr = e.chains.robinhood, v = byAddr.get(lc(addr));
    if (candidates && !fromFactory.has(lc(addr))) out.push({ op: 'not_from_factory', ticker: e.symbol, address: addr });
    else if (!v) out.push({ op: 'unchecked', ticker: e.symbol, address: addr });
    else if (!v.eligible) out.push({ op: 'fails', ticker: e.symbol, address: addr, problems: v.problems });
    else if (v.symbol !== e.symbol) out.push({ op: 'changed', ticker: e.symbol, address: addr, detail: `symbol() is now ${v.symbol}` });
    else if (lc(v.feed) !== lc(e.robinhood.feed) || v.feed_decimals !== e.robinhood.feed_decimals || v.heartbeat_s !== e.robinhood.heartbeat_s) out.push({ op: 'changed', ticker: e.symbol, address: addr, detail: `feed ${v.feed} (${v.feed_decimals} dec, ${v.heartbeat_s}s) vs registry ${e.robinhood.feed} (${e.robinhood.feed_decimals} dec, ${e.robinhood.heartbeat_s}s)` });
    else out.push({ op: 'ok', ticker: e.symbol, address: addr, parity_pct: v.parity_pct ?? null });
  }
  for (const v of results) {
    if (!v.eligible || !v.symbol) continue;
    const e = reg.get(v.symbol);
    if (!e) out.push({ op: 'add', ticker: v.symbol, address: v.address, name: v.name, feed: v.feed, feed_decimals: v.feed_decimals, heartbeat_s: v.heartbeat_s, parity_pct: v.parity_pct ?? null, ...(v.warnings && { warnings: v.warnings }) });
    else if (lc(e.chains.robinhood) !== lc(v.address)) out.push({ op: 'conflict', ticker: v.symbol, address: v.address, detail: `registry has ${e.chains.robinhood}; a second verified token claims ${v.symbol}` });
  }
  return out;
}

/** Whole run with injectable rpc / feeds / reference (tests run it on a fixture). */
export async function run({ rpc, feeds, reference, now = new Date(), all = false, registry = ROBINHOOD_STOCKS, delayMs = 0 }) {
  const pause = () => (delayMs ? new Promise((s) => setTimeout(s, delayMs)) : null);
  const candidates = await discoverCandidates(rpc);
  const regAddrs = new Set(registry.map((e) => lc(e.chains.robinhood)));
  // without --all: candidates whose deployment symbol has a feed, plus every registry address
  const pick = all ? candidates : candidates.filter((c) => feeds[c.event_symbol] || regAddrs.has(lc(c.address)));
  const extra = registry.filter((e) => !candidates.some((c) => lc(c.address) === lc(e.chains.robinhood))).map((e) => ({ address: e.chains.robinhood, event_symbol: null }));
  const results = [];
  for (const c of [...pick, ...extra]) { results.push(await verifyCandidate(rpc, c, feeds, { reference, now })); await pause(); }
  return { candidates: candidates.length, verified: results.length, results, diff: diffRegistry(registry, results, candidates) };
}

export function format(report) {
  const sign = { ok: '=', add: '+', changed: '~', fails: '!', conflict: '!', not_from_factory: '!', unchecked: '?' };
  const lines = [`factory deployments: ${report.candidates} · verified on-chain: ${report.verified}`, ''];
  for (const d of report.diff) {
    const tail = d.op === 'fails' ? d.problems.join('; ') : d.detail ?? (d.parity_pct != null ? `parity ${d.parity_pct}%` : '');
    lines.push(`${sign[d.op] ?? '?'} ${d.op.padEnd(16)} ${String(d.ticker).padEnd(6)} ${d.address}${tail ? `  · ${tail}` : ''}${d.warnings ? `  · WARNING ${d.warnings.join('; ')}` : ''}`);
  }
  const adds = report.diff.filter((d) => d.op === 'add');
  if (adds.length) {
    lines.push('', 'Registry lines for review (paste into ROBINHOOD_STOCKS by hand only after checking them):');
    for (const d of adds) lines.push(`  rhEntry('${d.ticker}', '${String(d.name || '').replace(/ • Robinhood Token$/, '').replace(/'/g, "\\'")}', '${d.address}', '${d.feed}'),  // ${d.feed_decimals} dec, heartbeat ${d.heartbeat_s}s`);
  }
  const skipped = report.results.filter((r) => !r.eligible && !report.diff.some((d) => lc(d.address) === lc(r.address)));
  if (skipped.length) {
    lines.push('', 'Not eligible:');
    for (const r of skipped) lines.push(`  ${String(r.symbol ?? r.event_symbol).padEnd(8)} ${r.address}  · ${r.problems.join('; ')}`);
  }
  lines.push('', 'Nothing was written. This script never edits src/equities.js.');
  return lines.join('\n');
}

async function main(argv) {
  const { rpc: liveRpc } = await import('../src/data.js');
  const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  // the public RPC rate-limits bursts: retry on 429
  const rpc = async (...a) => {
    for (let i = 0; ; i++) {
      try { return await liveRpc(...a); } catch (e) { if (i >= 4 || !/429|Too Many|rate/i.test(e.message)) throw e; await new Promise((s) => setTimeout(s, 800 * (i + 1))); }
    }
  };
  const file = arg('--feeds');
  const directory = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : await (await fetch(FEED_DIRECTORY, { signal: AbortSignal.timeout(20_000) })).json();
  const report = await run({ rpc, feeds: parseFeeds(directory), reference: argv.includes('--no-reference') ? null : referenceQuote, all: argv.includes('--all'), delayMs: 150 });
  console.log(argv.includes('--json') ? JSON.stringify(report, null, 2) : format(report));
  return report.diff.some((d) => ['fails', 'not_from_factory', 'conflict'].includes(d.op)) ? 2 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(`robinhood-stocks: ${e.message}`); process.exit(1); });
}
