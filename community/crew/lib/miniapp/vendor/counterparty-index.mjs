// VENDORED for the Mini App on leeway-mcp 1.9.1: leeway-mcp 1.10's server/src/counterparty-index.js (git blob 939255b1,
// release/1.10.0 @ 20a1d52b), byte for byte except this note and the two import paths. main's server/ stays the
// published 1.9.1 until 1.10.0 is on npm; once main carries 1.10, check.mjs imports server/src/counterparty-index.js
// again and this folder goes away (community/crew/test/miniapp-check-counterparties.test.mjs checks the bytes).
// (end of the vendor note)
// Counterparty index: the addresses a wallet really transacted with recently, read from the chain, and the look-alikes
// among them (address poisoning). leeway-mcp's payment screening (counterparties.js, LEEWAY_CHAIN_COUNTERPARTIES=on) and
// the Mini App's "Check before you pay" (community/crew/lib/miniapp/check.mjs) use it.
//
// What is read: ERC-20 Transfer(from, to, value) logs that name the wallet, both ways (eth_getLogs, newest first, in
// chunks that adapt to the RPC: logscan.js), over the last `days` days or less (request, log and time caps). Native
// transfers appear only where EIP-7708 makes the chain emit a Transfer log for them (from 0xff…fe). Plain native
// transactions on other chains are not read: an RPC has no index of them.
//
// What counts as evidence. Logs can be emitted by any contract, so:
//   - a counterparty is REAL (an "anchor") only through a transfer of a token Leeway knows (its curated list, x402 USDC,
//     EIP-7708 native) of at least that token's dust amount: sent by the wallet (strong) or received by it (weaker);
//   - a transfer of a token Leeway does not know is "unverified" (a fake token can emit Transfer(victim, look-alike, x)
//     for free), and a known-token transfer below the dust amount, zero-value transferFrom included, is "dust". Neither
//     ever makes an address real.
// Poisoning, flagged per chain:
//   - poison dust: an address that sent dust or unverified transfers and shares the first `prefix` and last `suffix` hex
//     characters with an anchor is hostile;
//   - a clash: two anchors with the same characters. The better-evidenced one stays the anchor (sent > received, and an
//     address without dust > one with dust); the others are hostile. Equal evidence: both are ambiguous;
//   - a look-alike: a target that is not a counterparty but shares the characters with an anchor.
// Pure: no Node or browser APIs; the RPC, the token table and the clock are passed in.
import { normAddress, lookalikeKey, lookalikeCharsError, LOOKALIKE_PREFIX, LOOKALIKE_SUFFIX } from '../../../../../server/src/lookalike-core.js';
import { scanLogs } from './logscan.mjs';

export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
/** EIP-7708: the system address that emits a Transfer log for every native transfer where the EIP is active. */
export const SYSTEM_7708 = '0xfffffffffffffffffffffffffffffffffffffffe';

/** Approximate seconds per block, to turn days into a block range (a chain not listed: 2 s). */
export const BLOCK_SECONDS = Object.freeze({
  ethereum: 12, sepolia: 12, base: 2, 'base-sepolia': 2, optimism: 2, mode: 2, polygon: 2, 'polygon-amoy': 2,
  arbitrum: 0.25, robinhood: 0.25, elysium: 0.25, 'elysium-testnet': 0.25, bsc: 0.75, avalanche: 2, gnosis: 5, celo: 1, hyperevm: 1,
});

/**
 * The caps of one scan (one wallet on one chain). Requests are split between the two directions; maxLogs is per
 * direction. A scan that hits a cap is partial: `complete` false, and it says how far back it got.
 */
export const COUNTERPARTY_LIMITS = Object.freeze({
  days: 7, chunk: 50_000, minChunk: 500, maxRequests: 16, parallel: 3, maxLogs: 3000, maxParties: 5000,
  timeoutMs: 4000, deadlineMs: 8000, cacheMs: 10 * 60_000, partialCacheMs: 60_000, cacheMax: 500, concurrency: 4,
});

// Below this many whole tokens a known-token transfer is dust (it never makes its sender or recipient a counterparty).
// Roughly ten to twenty US cents at the end of 2026; a symbol not listed uses 1/100 of a token.
const DUST = {
  USDC: '0.1', USDT: '0.1', DAI: '0.1', USDG: '0.1', XDAI: '0.1', WETH: '0.00005', ETH: '0.00005', WBTC: '0.000002', CBBTC: '0.000002',
  WBNB: '0.0002', BNB: '0.0002', WAVAX: '0.01', AVAX: '0.01', WPOL: '0.5', POL: '0.5', LINK: '0.01', UNI: '0.02', AERO: '0.2',
  ARB: '0.3', OP: '0.1', CELO: '0.3', HYPE: '0.005',
};
function unitsOf(amount, decimals) {
  const [i, f = ''] = String(amount).split('.');
  return BigInt(i || '0') * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0');
}
/** The dust amount of a token in base units. */
export function dustUnits(symbol, decimals) {
  const d = Number.isInteger(decimals) && decimals >= 0 && decimals <= 36 ? decimals : 18;
  const s = DUST[String(symbol ?? '').toUpperCase()];
  if (s) { const u = unitsOf(s, d); return u > 0n ? u : 1n; }
  return d >= 2 ? 10n ** BigInt(d - 2) : 1n;
}

const lc = (s) => String(s ?? '').toLowerCase();
const HEX_ADDR = /^0x[0-9a-f]{40}$/;
/**
 * The known-token table, `chain:address` -> { chain, address, symbol, decimals, dust }, from onchain.js TOKENS
 * ({ chain: { SYMBOL: [address, decimals] } }), data.js X402_USDC ({ chain: { address, decimals, symbol? } }) and, for
 * every chain of CHAINS ({ chain: { symbol } }), EIP-7708 native transfers (18 decimals).
 */
export function knownTokensFrom({ TOKENS = {}, X402_USDC = {}, CHAINS = {} } = {}) {
  const out = new Map();
  const put = (chain, address, symbol, decimals) => {
    const a = lc(address);
    if (!HEX_ADDR.test(a) || !Number.isInteger(decimals)) return;
    out.set(`${chain}:${a}`, { chain, address: a, symbol: String(symbol), decimals, dust: dustUnits(symbol, decimals) });
  };
  for (const [chain, list] of Object.entries(TOKENS)) for (const [symbol, [address, decimals]] of Object.entries(list || {})) put(chain, address, symbol, decimals);
  for (const [chain, pin] of Object.entries(X402_USDC)) if (pin?.address) put(chain, pin.address, pin.symbol ?? 'USDC', pin.decimals ?? 6);
  for (const [chain, c] of Object.entries(CHAINS)) put(chain, SYSTEM_7708, c?.symbol ?? 'ETH', 18);
  return out;
}

const topicAddr = (t) => (typeof t === 'string' && /^0x0{24}[0-9a-fA-F]{40}$/.test(t) ? `0x${lc(t).slice(26)}` : null);
const addrTopic = (a) => `0x${'0'.repeat(24)}${lc(a).slice(2)}`;
const blockOf = (l) => { try { return Number(BigInt(l.blockNumber)); } catch { return null; } };
// evidence an address has: a known-token transfer of at least dust, sent by the wallet (3) or received (1), outranks
// the same with dust next to it (2, 0): a poisoner the wallet already paid ranks below the address it imitates
const dusty = (p) => p.zero + p.tiny + p.unverified > 0;
const rankOf = (p) => (p.sent > 0 ? (dusty(p) ? 2 : 3) : p.received > 0 ? (dusty(p) ? 0 : 1) : -1);

/**
 * A wallet's counterparties on one chain from raw Transfer logs (any order, duplicates ignored).
 * @returns {object} the profile: parties (address -> evidence), anchors (look-alike key -> address), hostile
 *   (address -> { kind, imitates }), ambiguous (address -> the other addresses with its characters), counts
 */
export function buildProfile({ chain, wallet, logs = [], tokens = new Map(), prefix = LOOKALIKE_PREFIX, suffix = LOOKALIKE_SUFFIX, maxParties = COUNTERPARTY_LIMITS.maxParties, ...meta } = {}) {
  for (const [name, n] of [['prefix', prefix], ['suffix', suffix]]) { const why = lookalikeCharsError(n); if (why) throw new RangeError(`look-alike ${name} ${n}: ${why}`); }
  const w = normAddress(wallet);
  if (!w) throw new TypeError('wallet is not an address');
  const parties = new Map(), seen = new Set();
  const counts = { logs: 0, used: 0, malformed: 0, nft: 0, foreign: 0, self: 0, mint_burn: 0, duplicate: 0 };
  let partiesCapped = false;
  for (const l of logs) {
    counts.logs++;
    if (!l || typeof l !== 'object' || !Array.isArray(l.topics) || typeof l.address !== 'string') { counts.malformed++; continue; }
    if (lc(l.topics[0]) !== TRANSFER_TOPIC) { counts.foreign++; continue; }
    if (l.topics.length !== 3) { counts.nft++; continue; } // ERC-721 (tokenId indexed) and other shapes: not value evidence
    const from = topicAddr(l.topics[1]), to = topicAddr(l.topics[2]);
    const data = lc(l.data);
    if (!from || !to || !/^0x[0-9a-f]{64}$/.test(data) || !HEX_ADDR.test(lc(l.address))) { counts.malformed++; continue; }
    const id = `${lc(l.transactionHash)}:${lc(l.logIndex)}:${lc(l.blockHash)}`;
    if (l.transactionHash != null && l.logIndex != null) { if (seen.has(id)) { counts.duplicate++; continue; } seen.add(id); }
    if (from === w && to === w) { counts.self++; continue; }
    const out = from === w;
    if (!out && to !== w) { counts.foreign++; continue; }
    const other = normAddress(out ? to : from);
    if (!other) { counts.mint_burn++; continue; }
    let p = parties.get(other);
    if (!p) {
      if (parties.size >= maxParties) { partiesCapped = true; continue; }
      p = { sent: 0, received: 0, zero: 0, tiny: 0, unverified: 0, first: null, last: null, symbols: new Set() };
      parties.set(other, p);
    }
    counts.used++;
    const token = tokens.get(`${chain}:${lc(l.address)}`);
    const value = BigInt(data);
    if (!token) p.unverified++;
    else if (value === 0n) p.zero++;
    else if (value < token.dust) p.tiny++;
    else { if (out) p.sent++; else p.received++; if (p.symbols.size < 8) p.symbols.add(token.symbol); }
    const b = blockOf(l);
    if (b != null) { if (p.first == null || b < p.first) p.first = b; if (p.last == null || b > p.last) p.last = b; }
  }
  // anchors, grouped by the look-alike key
  const key = (a) => lookalikeKey(a, prefix, suffix);
  const groups = new Map();
  for (const [a, p] of parties) if (rankOf(p) >= 0) { const k = key(a), g = groups.get(k); if (g) g.push(a); else groups.set(k, [a]); }
  const anchors = new Map(), hostile = new Map(), ambiguous = new Map();
  for (const [k, g] of groups) {
    const top = Math.max(...g.map((a) => rankOf(parties.get(a))));
    const best = g.filter((a) => rankOf(parties.get(a)) === top);
    if (best.length > 1) for (const a of best) ambiguous.set(a, best.filter((b) => b !== a));
    // the anchor shown for a look-alike: the best-evidenced, most recent one
    anchors.set(k, best.slice().sort((x, y) => (parties.get(y).last ?? 0) - (parties.get(x).last ?? 0))[0]);
    for (const a of g) if (!best.includes(a)) hostile.set(a, { kind: parties.get(a).sent > 0 ? 'paid_lookalike' : 'lookalike_payer', imitates: anchors.get(k) });
  }
  // poison dust: an address with only dust or unverified transfers that imitates an anchor
  for (const [a, p] of parties) {
    if (rankOf(p) >= 0 || !dusty(p)) continue;
    const m = anchors.get(key(a));
    if (m) hostile.set(a, { kind: 'poison_dust', imitates: m });
  }
  return { chain, wallet: w, prefix, suffix, parties, anchors, hostile, ambiguous, counts, partiesCapped, ...meta };
}

const evidenceOf = (p) => (p ? { sent: p.sent, received: p.received, zero: p.zero, tiny: p.tiny, unverified: p.unverified, first_block: p.first, last_block: p.last, tokens: [...p.symbols] } : null);

/**
 * What one profile says about `target`, or null (nothing). Levels: stop (hostile), careful (a look-alike of a
 * counterparty, a clash, a dust-only sender), info (a real counterparty). `isKnown(address)` (optional): addresses the
 * caller already trusts (an owner-confirmed one); it silences only the look-alike and dust findings, never a hostile one.
 */
export function assessTarget(profile, target, { isKnown = null } = {}) {
  const t = normAddress(target);
  if (!t || !profile || t === profile.wallet) return null;
  const base = { chain: profile.chain, wallet: profile.wallet, address: t };
  const p = profile.parties.get(t);
  const h = profile.hostile.get(t);
  if (h) return { ...base, level: 'stop', code: h.kind, imitates: h.imitates, evidence: evidenceOf(p), imitated: evidenceOf(profile.parties.get(h.imitates)) };
  if (profile.ambiguous.has(t)) return { ...base, level: 'careful', code: 'counterparty_clash', others: profile.ambiguous.get(t), evidence: evidenceOf(p) };
  if (p && rankOf(p) >= 0) return { ...base, level: 'info', code: 'counterparty', evidence: evidenceOf(p) };
  const known = typeof isKnown === 'function' && isKnown(t);
  const m = profile.anchors.get(lookalikeKey(t, profile.prefix, profile.suffix));
  if (m && m !== t && !known) return { ...base, level: 'careful', code: 'counterparty_lookalike', imitates: m, imitated: evidenceOf(profile.parties.get(m)) };
  if (p && p.zero + p.unverified > 0 && !known) return { ...base, level: 'careful', code: 'dust_sender', evidence: evidenceOf(p) };
  return null;
}

const RANK = { stop: 0, careful: 1, info: 2 };
/** Findings for every target across profiles, most severe first (one per target, chain and code). */
export function assessTargets(profiles, targets, opts = {}) {
  const out = [], seen = new Set();
  for (const t of [...new Set(targets.map(normAddress).filter(Boolean))]) for (const pr of profiles) {
    const f = assessTarget(pr, t, opts);
    if (!f) continue;
    const k = `${f.address}:${f.chain}:${f.code}`;
    if (!seen.has(k)) { seen.add(k); out.push(f); }
  }
  return out.sort((a, b) => RANK[a.level] - RANK[b.level]);
}

/** A short, safe summary of a profile (no Maps), for a report or an API answer. */
export function profileSummary(pr) {
  return {
    chain: pr.chain, wallet: pr.wallet, from_block: pr.fromBlock ?? null, to_block: pr.toBlock ?? null, days: pr.days ?? null, complete: Boolean(pr.complete),
    counterparties: [...pr.parties.values()].filter((p) => rankOf(p) >= 0).length, hostile: pr.hostile.size, requests: pr.requests ?? null,
    logs: pr.counts.logs, ...(pr.warnings?.length && { warnings: pr.warnings.slice(0, 4) }),
  };
}

const timeoutOf = (p, ms, what) => {
  let t;
  return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(`${what} timed out`)), ms); t.unref?.(); })]).finally(() => clearTimeout(t));
};

/**
 * The indexer: scans with caps, a cache (10 min for a complete scan, 1 min for a partial one, failures never cached),
 * one scan at a time per wallet and chain, at most `concurrency` at once.
 * @param {object} o
 * @param {Function} [o.rpc]     (chain, method, params) -> result (or per scan)
 * @param {Map} o.tokens         knownTokensFrom(...)
 * @param {object} [o.limits]    overrides of COUNTERPARTY_LIMITS
 */
export function createCounterpartyIndexer({ rpc, tokens = new Map(), limits = {}, prefix = LOOKALIKE_PREFIX, suffix = LOOKALIKE_SUFFIX, now = Date.now, sleep } = {}) {
  const L = { ...COUNTERPARTY_LIMITS, ...limits };
  const cache = new Map(), inflight = new Map();
  let running = 0;
  const waiting = [];
  const slot = () => (running < L.concurrency ? (running++, Promise.resolve()) : new Promise((r) => waiting.push(r)));
  const release = () => { const next = waiting.shift(); if (next) next(); else running--; };
  const tokenAddresses = (chain) => [...tokens.values()].filter((t) => t.chain === chain).map((t) => t.address);

  async function scanNow(chain, w, deadlineMs, rpcFor) {
    const rpc = rpcFor;
    const started = now();
    const deadline = started + Math.min(deadlineMs ?? L.deadlineMs, L.deadlineMs);
    const latest = Number(BigInt(await timeoutOf(Promise.resolve().then(() => rpc(chain, 'eth_blockNumber', [])), L.timeoutMs, `${chain} eth_blockNumber`)));
    if (!Number.isSafeInteger(latest) || latest < 0) throw new Error(`${chain}: bad block number`);
    const lookback = Math.ceil((L.days * 86_400) / (BLOCK_SECONDS[chain] ?? 2));
    const fromBlock = Math.max(0, latest - lookback + 1);
    const per = Math.max(1, Math.floor(L.maxRequests / 2));
    const common = { rpc, chain, latest, fromBlock, addresses: tokenAddresses(chain), chunk: L.chunk, minChunk: L.minChunk, maxRequests: per, parallel: L.parallel, maxLogs: L.maxLogs, deadline, timeoutMs: L.timeoutMs, now, ...(sleep && { sleep }),
      addressRequiredWarning: (f) => `this RPC refuses log queries without an address: only the ${f.length} known token(s) were read, so transfers of other tokens (fake-token poisoning) are not seen` };
    const [outs, ins] = await Promise.all([
      scanLogs({ ...common, topics: [TRANSFER_TOPIC, addrTopic(w)] }),
      scanLogs({ ...common, topics: [TRANSFER_TOPIC, null, addrTopic(w)] }),
    ]);
    if (outs.oldest == null && ins.oldest == null) throw new Error(`${chain}: no Transfer logs could be read (${[...outs.warnings, ...ins.warnings][0] ?? 'no answer'})`);
    // the range both directions covered
    const covered = outs.oldest == null || ins.oldest == null ? latest + 1 : Math.max(outs.oldest, ins.oldest);
    const complete = outs.complete && ins.complete;
    const warnings = [...new Set([...outs.warnings, ...ins.warnings])];
    return buildProfile({ chain, wallet: w, logs: [...outs.logs, ...ins.logs], tokens, prefix, suffix, maxParties: L.maxParties,
      fromBlock: covered, toBlock: latest, days: L.days, complete, warnings, requests: outs.requests + ins.requests + 1, ms: now() - started });
  }

  /** The profile of `wallet` on `chain` (cached). Throws when nothing could be read. `o.rpc` replaces the indexer's RPC for this scan. */
  async function scan(chain, wallet, { deadlineMs, rpc: rpcFor = rpc } = {}) {
    const w = normAddress(wallet);
    if (!w) throw new TypeError('wallet is not an address');
    if (typeof rpcFor !== 'function') throw new TypeError('rpc is required');
    const k = `${chain}:${w}`;
    const hit = cache.get(k);
    if (hit && now() - hit.at < hit.ttl) return hit.profile;
    if (inflight.has(k)) return inflight.get(k);
    const p = (async () => {
      await slot();
      try {
        const profile = await scanNow(chain, w, deadlineMs, rpcFor);
        cache.delete(k);
        cache.set(k, { at: now(), ttl: profile.complete ? L.cacheMs : L.partialCacheMs, profile });
        while (cache.size > L.cacheMax) cache.delete(cache.keys().next().value);
        return profile;
      } finally { release(); }
    })().finally(() => inflight.delete(k));
    inflight.set(k, p);
    return p;
  }

  /** Profiles for every wallet on every chain; what failed is listed, never thrown. */
  async function profiles({ wallets = [], chains = [], deadlineMs } = {}) {
    const ws = [...new Set(wallets.map(normAddress).filter(Boolean))];
    const jobs = ws.flatMap((w) => chains.map((c) => [c, w]));
    const done = await Promise.all(jobs.map(([c, w]) => scan(c, w, { deadlineMs }).then((profile) => ({ profile }), (e) => ({ failure: { chain: c, wallet: w, error: String(e?.message ?? e).slice(0, 160) } }))));
    return { profiles: done.filter((d) => d.profile).map((d) => d.profile), failures: done.filter((d) => d.failure).map((d) => d.failure) };
  }

  /** Findings for `targets` against the counterparties of `wallets` on `chains`, plus what was covered. */
  async function check({ targets = [], wallets = [], chains = [], isKnown = null, deadlineMs } = {}) {
    const { profiles: ps, failures } = await profiles({ wallets, chains, deadlineMs });
    return { findings: assessTargets(ps, targets, { isKnown }), coverage: ps.map(profileSummary), failures };
  }

  return { scan, profiles, check, limits: L, cacheSize: () => cache.size, clear: () => cache.clear() };
}
