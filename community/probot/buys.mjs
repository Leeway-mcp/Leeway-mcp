// @LeewayProBot live $LEEWAY buy feed (community/probot/README.md, "Buy feed"). Off unless PROBOT_BUY_CHATS lists group
// chat ids. Loaded by both runners: probot/bot.mjs (bot-only service) and crew/server.mjs (Crew Pass service), the same way
// the public front door is shared, so the hand-over of the token changes nothing in the group.
//
// What it does: polls eth_getLogs for Uniswap v4 Swap events of the Pons LEEWAY/ETH pool on the v4 PoolManager (Robinhood
// Chain), only for blocks with at least N confirmations, from a block cursor kept in the data dir (a restart neither
// replays nor skips). A buy is ETH into the pool and LEEWAY out to the trader (the trader is read from the LEEWAY Transfer
// logs of the same transaction). Each buy over the minimum is posted, in HTML, to the configured chats only, one message
// per buy (at most PROBOT_BUY_BATCH_PER_MIN a minute; the rest wait; PROBOT_BUY_BATCH=1 batches them instead). Sells are ignored unless PROBOT_BUY_SELLS=1. Buys by the deployer wallet are the
// team's buy-and-burn and are labelled "🔥 buy & burn (team)" (or hidden with PROBOT_BUY_TEAM=hide).
//
// Each post asks the runner for an animation (send's third argument: { animation: 'buy' | 'burn' | null }): the gold "BUY"
// loop for buys, the ember "BUY & BURN" loop when the post holds only the team's buy-and-burn, none for sells. The runner
// (probot/animations.mjs) sends it with the text as the caption, or falls back to the plain text; PROBOT_BUY_GIF=0 turns
// the animations off. PROBOT_BUY_BACKFILL_MINUTES=N (default 0, off) posts the buys of the last N minutes once, on the
// next start, paced (one post every 3 s, at most 30 posts, the oldest batched); the state file records that it ran, so a
// restart never repeats it.
//
// Dev fee: the Pons hook charges 4% of every trade in ETH (buys: of the ETH paid, sells: of the ETH out of the pool) and
// logs it in the same transaction (FEE_TOPIC: [0, hook fee 1%, creator tax 3%]). The creator (the deployer) is credited the
// creator tax plus the hook fee minus the protocol's 30% of it, so about 3.7% (the hook's sweeps and the fee vault's
// credits show that split, see FEE_TOPIC). Each post shows that share for its trade, dollars first at today's cached
// ETH/USD, read from the receipt the feed already fetches; no fee event, no line.
//
// Honesty rules (tests check them): only real swaps read from the chain, never a simulated or sample buy; no price talk
// beyond the numbers (no predictions, no hype words); the team's buys are always marked; USD is shown only when a public
// ETH/USD price was read (cached), otherwise left out; the dev fee is read from the chain, never estimated.
import path from 'node:path';
import { readJson, writeJsonAtomic } from '../contest/lib.mjs';
import { DEAD, RPC, TOKEN, TRANSFER } from '../burns/snapshot.mjs';
import { EXPLORER, LINKS, UA, cached, commas, esc } from './lib.mjs';

/* ---------- on-chain facts (from the trust research, D:\leeway-tmp\trust\work\lp.mjs, verified on chain) ---------- */
export const CHAIN_ID = 4663;
export const POOL_MANAGER = '0x8366a39cc670b4001a1121b8f6a443a643e40951'; // Uniswap v4 PoolManager on Robinhood Chain
export const POOL_ID = '0xd81560543a5221a49e12267ba4032fd05d58ba0bcd348156cecbbe0410084552'; // currency0 native ETH, currency1 LEEWAY
export const POOL_HOOK = '0xb496109611aafb4f4b3792fff19f7bc80e5d65cc'; // the Pons hook of that pool
export const DEPLOYER = '0xeffb0d7e9c0bea93de231bbfdd3a76111ace2ad3'; // token deployer(): the team's buy-and-burn wallet
/** keccak256("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)"): the v4 PoolManager Swap event. */
export const SWAP_TOPIC = '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f';
/*
 * Pons hook fee facts (verified on chain 2026-12-12 over the pool's whole history, blocks 129,188,988-136,311,142):
 * - FEE_TOPIC, emitted by the hook in every trade's transaction, topic1 = pool id, data = 3 words [0, hook fee, creator
 *   tax]: the two make 4% of the trade's ETH (3,094 events: 1,835 buys, 1,259 sells; the first word was always 0).
 * - The hook's sweep event (topic0 0x2f3c4357…, topic1 = pool id, data [protocol, 0, creator, 0]): each of the 237 sweeps
 *   paid out exactly the fee events since the previous one, protocol = floor(30% of the hook fees), creator = the rest;
 *   the fee vault 0xbb7c…e95c credited the deployer exactly the creator words (4.633120796160609457 ETH), 15 claims took
 *   4.565482677515048315 ETH and the vault's balanceOf(deployer) was the 0.067638118645561142 ETH difference.
 */
export const FEE_TOPIC = '0xc532c43b3423e14ef72748f1c8291238829ca0af8ba9b67975ad1483485a4b4d';
export const PROTOCOL_SHARE_BPS = 3000n; // the protocol's share of the hook fee; the creator gets the rest
export const TOTAL_SUPPLY_WEI = 1_000_000_000n * 10n ** 18n; // fixed supply, no mint
export const CHART_URL = LINKS.chart; // https://www.geckoterminal.com/robinhood/pools/<POOL_ID> (a test checks it)
export const PRICE_SOURCES = Object.freeze([
  { url: 'https://api.coinbase.com/v2/prices/ETH-USD/spot', pick: (j) => j?.data?.amount },
  { url: 'https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd', pick: (j) => j?.ethereum?.usd },
]);

export const BUY_DEFAULTS = Object.freeze({
  minEth: '0.001', // smaller buys are not posted
  confirmations: 2, // blocks on top before a block is read (Robinhood Chain makes about 10 blocks a second)
  batchPerMin: 18, // at most this many messages a minute per chat (Telegram allows about 20); the rest wait for the next minute
  batch: false, // PROBOT_BUY_BATCH=1: above the limit, the waiting buys go out together as one message instead of waiting
  pollMs: 15_000,
  maxRange: 10_000, // blocks per eth_getLogs call (about 17 minutes of chain)
  barStepEth: '0.01', // one emoji per 0.01 ETH
  barMax: 15,
  maxPendingAgeMs: 60 * 60_000, // a buy that could not be posted for an hour is dropped (logged)
  maxAgeMin: 60, // a buy found more than this long after it happened (catching up after a long pause) is not posted, only listed in /buys
  recentKeep: 20,
  seenKeep: 500,
  backfillIntervalMs: 3000, // the one-shot backfill posts at most one message every 3 s…
  backfillMaxPosts: 30, // …and at most 30 messages: above that, the oldest buys go out together as one batched message
  backfillMaxMin: 24 * 60,
});
/** Telegram allows a bot about 20 messages a minute in one group: the backfill leaves room under that. */
const GROUP_PER_MIN = 18;
const BACKOFF_MAX_MS = 5 * 60_000;
const RPC_TIMEOUT_MS = 10_000;
const REORG_REWIND = 50; // blocks re-read after the cursor block's hash changed (dedup by tx and log index)

/* ---------- config ---------- */

/** "0.001" -> wei (18 decimals); null when not a plain positive decimal. */
export function parseEth(s) {
  const m = /^\s*(\d{1,9})(?:\.(\d{1,18}))?\s*$/.exec(String(s ?? ''));
  if (!m) return null;
  return BigInt(m[1]) * 10n ** 18n + BigInt((m[2] || '').padEnd(18, '0') || '0');
}

/**
 * The feed's settings from the environment. Off (enabled: false) unless PROBOT_BUY_CHATS names at least one chat.
 * Only negative ids (groups, supergroups, channels) are accepted: a user id (positive) can never be a target, so the feed
 * can never DM anyone. Bad values are reported in `errors` and replaced by the defaults (a bad chat id is dropped).
 */
export function parseBuyConfig(env = {}) {
  const errors = [];
  const chats = [];
  for (const raw of String(env.PROBOT_BUY_CHATS || '').split(/[\s,;]+/).filter(Boolean)) {
    if (/^-\d{5,16}$/.test(raw)) { if (!chats.includes(raw)) chats.push(raw); } else errors.push(`PROBOT_BUY_CHATS: "${raw.slice(0, 24)}" is not a group chat id (a negative number such as -1001234567890); ignored`);
  }
  const int = (k, def, lo, hi) => {
    if (env[k] === undefined || env[k] === '') return def;
    const n = Number(env[k]);
    if (Number.isInteger(n) && n >= lo && n <= hi) return n;
    errors.push(`${k}: "${String(env[k]).slice(0, 24)}" is not a whole number from ${lo} to ${hi}; using ${def}`); return def;
  };
  let minWei = parseEth(BUY_DEFAULTS.minEth);
  if (env.PROBOT_BUY_MIN_ETH !== undefined && env.PROBOT_BUY_MIN_ETH !== '') {
    const v = parseEth(env.PROBOT_BUY_MIN_ETH);
    if (v === null) errors.push(`PROBOT_BUY_MIN_ETH: "${String(env.PROBOT_BUY_MIN_ETH).slice(0, 24)}" is not an ETH amount; using ${BUY_DEFAULTS.minEth}`); else minWei = v;
  }
  const flag = (k) => /^(1|true|yes|on)$/i.test(String(env[k] || ''));
  const team = String(env.PROBOT_BUY_TEAM || 'label').toLowerCase();
  if (!['label', 'hide'].includes(team)) errors.push(`PROBOT_BUY_TEAM: "${team.slice(0, 12)}" is not label or hide; using label`);
  return {
    enabled: chats.length > 0,
    chats,
    minWei,
    confirmations: int('PROBOT_BUY_CONFIRMATIONS', BUY_DEFAULTS.confirmations, 0, 10_000),
    sells: flag('PROBOT_BUY_SELLS'),
    team: team === 'hide' ? 'hide' : 'label',
    batchPerMin: int('PROBOT_BUY_BATCH_PER_MIN', BUY_DEFAULTS.batchPerMin, 1, 20),
    batch: flag('PROBOT_BUY_BATCH'),
    pollMs: int('PROBOT_BUY_POLL_SEC', BUY_DEFAULTS.pollMs / 1000, 5, 600) * 1000,
    maxAgeMs: int('PROBOT_BUY_MAX_AGE_MIN', BUY_DEFAULTS.maxAgeMin, 1, 7 * 24 * 60) * 60_000,
    maxRange: int('PROBOT_BUY_MAX_RANGE', BUY_DEFAULTS.maxRange, 10, 100_000),
    barStepWei: parseEth(BUY_DEFAULTS.barStepEth),
    barMax: BUY_DEFAULTS.barMax,
    maxPendingAgeMs: BUY_DEFAULTS.maxPendingAgeMs,
    gif: !/^(0|false|no|off)$/i.test(String(env.PROBOT_BUY_GIF ?? '').trim()),
    backfillMin: int('PROBOT_BUY_BACKFILL_MINUTES', 0, 0, BUY_DEFAULTS.backfillMaxMin),
    backfillIntervalMs: BUY_DEFAULTS.backfillIntervalMs,
    backfillMaxPosts: BUY_DEFAULTS.backfillMaxPosts,
    errors,
  };
}

/* ---------- decoding and classification (pure) ---------- */

const word = (data, i) => data.slice(2 + i * 64, 2 + (i + 1) * 64);
const int256 = (h) => { const v = BigInt(`0x${h}`); return v >= 2n ** 255n ? v - 2n ** 256n : v; };
const addrOfTopic = (t) => `0x${String(t).slice(-40)}`.toLowerCase();
const isAddr = (a) => typeof a === 'string' && /^0x[0-9a-f]{40}$/.test(a);
const isHash = (h) => typeof h === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h);

/**
 * One v4 Swap log -> { amount0, amount1, sqrtPriceX96, ... } or null when it is not a Swap of this pool. The amounts are
 * the swapper's balance deltas (v4 BalanceDelta): negative = paid into the pool, positive = taken out.
 */
export function decodeSwap(log) {
  if (!log || String(log.address).toLowerCase() !== POOL_MANAGER) return null;
  if (!Array.isArray(log.topics) || String(log.topics[0]).toLowerCase() !== SWAP_TOPIC || String(log.topics[1]).toLowerCase() !== POOL_ID) return null;
  if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{384,}$/.test(log.data)) return null;
  if (!isHash(log.transactionHash)) return null;
  return {
    tx: log.transactionHash.toLowerCase(),
    block: parseInt(log.blockNumber, 16),
    logIndex: parseInt(log.logIndex, 16),
    sender: addrOfTopic(log.topics[2] || '0x'),
    amount0: int256(word(log.data, 0)),
    amount1: int256(word(log.data, 1)),
    sqrtPriceX96: BigInt(`0x${word(log.data, 2)}`),
    removed: log.removed === true,
  };
}

/** Net LEEWAY balance change per address in one receipt (Transfer logs of the token only). */
export function leewayDeltas(receipt) {
  const d = new Map();
  for (const l of receipt?.logs || []) {
    if (String(l.address).toLowerCase() !== TOKEN || String(l.topics?.[0]).toLowerCase() !== TRANSFER || l.topics.length < 3) continue;
    let v; try { v = BigInt(l.data); } catch { continue; }
    const from = addrOfTopic(l.topics[1]); const to = addrOfTopic(l.topics[2]);
    d.set(from, (d.get(from) || 0n) - v); d.set(to, (d.get(to) || 0n) + v);
  }
  return d;
}

/** The creator's part of hook fees: the creator tax plus the hook fee minus the protocol's share of it (rounded down). */
export const creatorShare = (hookFee, creatorTax) => creatorTax + hookFee - (hookFee * PROTOCOL_SHARE_BPS) / 10_000n;

/**
 * One hook fee log of this pool -> { w0, hookFee, creatorTax, block, logIndex, tx, removed }, or null for anything else:
 * another contract, event or pool, or a data field that is not exactly 3 words.
 */
export function decodeFeeLog(log) {
  if (!log || String(log.address).toLowerCase() !== POOL_HOOK || !Array.isArray(log.topics)) return null;
  if (String(log.topics[0]).toLowerCase() !== FEE_TOPIC || String(log.topics[1]).toLowerCase() !== POOL_ID) return null;
  if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{192}$/.test(log.data)) return null;
  const w = (i) => BigInt(`0x${word(log.data, i)}`);
  return { w0: w(0), hookFee: w(1), creatorTax: w(2), block: parseInt(log.blockNumber, 16), logIndex: parseInt(log.logIndex, 16), tx: isHash(log.transactionHash) ? log.transactionHash.toLowerCase() : null, removed: log.removed === true };
}

/**
 * The hook fee events of this pool in one receipt -> { feeWei, devFeeWei } (summed over the transaction's swaps), or null
 * when there is none, or when one has a non-zero first word (a part whose recipient is not known: no number then).
 */
export function tradeFees(receipt) {
  let hookFee = 0n; let creatorTax = 0n; let n = 0;
  for (const l of receipt?.logs || []) {
    const e = decodeFeeLog(l);
    if (!e || e.removed) continue;
    if (e.w0 !== 0n) return null;
    hookFee += e.hookFee; creatorTax += e.creatorTax; n++;
  }
  if (!n) return null;
  return { feeWei: hookFee + creatorTax, devFeeWei: creatorShare(hookFee, creatorTax) };
}

/**
 * The swaps of this pool in one transaction (decoded), plus its receipt -> a classified trade or null.
 *   buy:   ETH into the pool, LEEWAY out, and an address other than the PoolManager ended up with more LEEWAY (the buyer:
 *          the transaction's sender when it gained LEEWAY, else the biggest gainer). A swap whose LEEWAY never reached an
 *          address (it went on to another pool in the same transaction: a route or an arbitrage) is not a buy.
 *   sell:  LEEWAY into the pool, ETH out; the seller is the sender when it lost LEEWAY, else the biggest loser.
 *   team:  the deployer wallet sent the transaction, or is the buyer / seller.
 */
export function classifyTrade(swaps, receipt) {
  if (!swaps.length || !receipt || receipt.status === '0x0') return null;
  const eth = swaps.reduce((s, x) => s + x.amount0, 0n);
  const lw = swaps.reduce((s, x) => s + x.amount1, 0n);
  const last = swaps.reduce((a, b) => (b.logIndex > a.logIndex ? b : a));
  const txFrom = String(receipt.from || '').toLowerCase();
  const deltas = leewayDeltas(receipt);
  for (const k of [POOL_MANAGER, '0x0000000000000000000000000000000000000000']) deltas.delete(k);
  let side = null; let trader = null;
  if (eth < 0n && lw > 0n) {
    side = 'buy';
    if ((deltas.get(txFrom) || 0n) > 0n) trader = txFrom;
    else { let best = 0n; for (const [a, v] of deltas) if (v > best) { best = v; trader = a; } }
  } else if (eth > 0n && lw < 0n) {
    side = 'sell';
    if ((deltas.get(txFrom) || 0n) < 0n) trader = txFrom;
    else { let best = 0n; for (const [a, v] of deltas) if (v < best) { best = v; trader = a; } }
  }
  if (!side || !trader || !isAddr(trader)) return null;
  const t = {
    key: `${last.tx}:${last.logIndex}`,
    side,
    tx: last.tx,
    block: last.block,
    ethWei: (eth < 0n ? -eth : eth).toString(),
    leewayWei: (lw < 0n ? -lw : lw).toString(),
    trader,
    from: isAddr(txFrom) ? txFrom : null,
    team: trader === DEPLOYER || txFrom === DEPLOYER,
    sqrtPriceX96: last.sqrtPriceX96.toString(),
  };
  const f = tradeFees(receipt);
  if (f) {
    t.feeWei = f.feeWei.toString(); t.devFeeWei = f.devFeeWei.toString();
    // the share of what the trade moved: a buy pays the fee on top of the ETH into the pool, a sell pays it out of the
    // ETH out of the pool. Only when every swap went the same way (a buy and a sell in one transaction have no one base).
    const base = side === 'buy' ? -eth + f.feeWei : eth;
    if (swaps.every((x) => (side === 'buy' ? x.amount0 < 0n : x.amount0 > 0n)) && base > 0n) t.devFeePct = (Number((f.devFeeWei * 10_000n) / base) / 100).toFixed(1).replace(/\.0$/, '');
  }
  return t;
}

/* ---------- formatting (pure; every dynamic value escaped) ---------- */

const E18 = 10n ** 18n;
/** ETH with sensible decimals: 1.234 · 0.1426 · 0.00098 */
export function fmtEth(wei) {
  const n = Number(BigInt(wei)) / 1e18;
  const d = n >= 1 ? 3 : n >= 0.01 ? 4 : n >= 0.0001 ? 5 : 8;
  return n.toFixed(d).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}
/** Whole tokens, grouped; below one token, two decimals. */
export function fmtTokens(wei) {
  const w = BigInt(wei);
  if (w >= E18) return commas((w / E18).toString());
  return (Number(w) / 1e18).toFixed(2);
}
/** ~$1,234 · ~$12.34 · <$1 */
export function fmtUsd(n) {
  if (!(n > 0) || !Number.isFinite(n)) return null;
  if (n < 1) return '&lt;$1';
  if (n < 100) return `~$${n.toFixed(2)}`;
  return `~$${commas(Math.round(n).toString())}`;
}
export const shortAddr = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** The short address with word joiners (U+2060) around the ellipsis, so Telegram never wraps it in the middle. */
const WJ = '\u2060';
const addrLink = (a) => (isAddr(a) ? `<a href="${EXPLORER}/address/${a}">${a.slice(0, 6)}${WJ}…${WJ}${a.slice(-4)}</a>` : 'unknown');
const txLink = (h, label = 'Transaction') => (isHash(h) ? `<a href="${EXPLORER}/tx/${h.toLowerCase()}">${esc(label)}</a>` : '');

/** Market cap in ETH from the pool price (sqrtPriceX96 of token1/token0 = LEEWAY per ETH) × circulating supply. */
export function marketCapEth(sqrtPriceX96, circulatingWei) {
  const s = Number(BigInt(sqrtPriceX96)) / 2 ** 96;
  if (!(s > 0) || circulatingWei === null || circulatingWei === undefined) return null;
  const leewayPerEth = s * s;
  return (Number(BigInt(circulatingWei)) / 1e18) / leewayPerEth;
}
function mcapLine(ctx, sqrtPriceX96) {
  const m = marketCapEth(sqrtPriceX96, ctx.circulatingWei);
  if (!(m > 0)) return null;
  const usd = ctx.ethUsd ? fmtUsd(m * ctx.ethUsd) : null;
  const ethTxt = m >= 100 ? commas(Math.round(m).toString()) : m.toFixed(m >= 10 ? 1 : 2);
  return `📊 Market cap: ${usd ? `<b>${usd}</b> (${ethTxt} ETH)` : `<b>${ethTxt} ETH</b>`}`;
}
/** The size bar: one emoji per step, at least one, capped. */
export function bar(ethWei, emoji, stepWei = parseEth(BUY_DEFAULTS.barStepEth), max = BUY_DEFAULTS.barMax) {
  const w = BigInt(ethWei); const st = BigInt(stepWei) || 1n;
  const n = Number((w + st - 1n) / st);
  return emoji.repeat(Math.max(1, Math.min(max, n)));
}
const usdOf = (ctx, wei) => (ctx.ethUsd ? fmtUsd((Number(BigInt(wei)) / 1e18) * ctx.ethUsd) : null);
function agoText(ctx, t) {
  if (!Number.isFinite(t) || !ctx.now) return null;
  const m = Math.floor((ctx.now - t) / 60_000);
  if (m < 3) return null;
  return m < 120 ? `${m} min ago` : `${Math.floor(m / 60)} h ago`;
}
/** The dev fee of one trade, when its fee event was read (a well-formed wei string), else null. */
const devFeeOf = (t) => (/^\d{1,40}$/.test(String(t.devFeeWei ?? '')) ? BigInt(t.devFeeWei) : null);
/** ≈ $4.85 · ≈ $1,234 · &lt; $0.01: a dev fee amount at today's ETH price (ctx.ethUsd), or null without a price. */
export function fmtUsdApprox(wei, ethUsd) {
  const n = (Number(BigInt(wei)) / 1e18) * ethUsd;
  if (!ethUsd || !Number.isFinite(n) || n < 0) return null;
  if (n < 0.01) return '&lt; $0.01';
  return `≈ $${n >= 100 ? commas(Math.round(n).toString()) : n.toFixed(2)}`;
}
/** Dollars first when a price was read: "<b>≈ $4.85</b> (0.00151 ETH)", else "<b>0.00151 ETH</b>". */
function usdFirst(wei, ctx) {
  const u = ctx.ethUsd ? fmtUsdApprox(wei, ctx.ethUsd) : null;
  return u ? `<b>${u}</b> (${fmtEth(wei)} ETH)` : `<b>${fmtEth(wei)} ETH</b>`;
}
function devFeeLine(t, ctx) {
  const d = devFeeOf(t);
  if (d === null) return null;
  const p = /^\d{1,2}(\.\d)?$/.test(String(t.devFeePct ?? '')) ? t.devFeePct : null;
  // Pons takes 4% of the trade: a 3% creator tax plus a 1% hook fee, of which the protocol keeps 30% and the creator
  // gets 70%. So the dev's 3.7% is spelled out as its two parts, never as one unexplained number.
  const pct = p === '3.7' ? ' · 3% tax + 0.7% hook share' : p ? ` · ${p}% of the trade` : '';
  return `🧑‍💻 Dev fee: ${usdFirst(d, ctx)}${pct}${t.team ? ', paid by the team wallet to itself' : ''}`;
}

/**
 * One trade -> the HTML message. ctx: { ethUsd (number|null), circulatingWei (string|null), now, barStepWei, barMax }.
 * Layout (owner's style): a bold first line with one emoji, the size bar, then short lines.
 */
export function formatTrade(t, ctx = {}) {
  // what the trader paid or got: a buy pays the pool fee on top of the ETH into the pool, a sell gets the ETH out of the
  // pool minus the fee (when the fee event was read; else the pool amount, as before)
  const fee = /^\d{1,40}$/.test(String(t.feeWei ?? '')) ? BigInt(t.feeWei) : 0n;
  const gross = t.side === 'buy' ? BigInt(t.ethWei) + fee : BigInt(t.ethWei) - fee > 0n ? BigInt(t.ethWei) - fee : BigInt(t.ethWei);
  const usd = usdOf(ctx, gross);
  const ago = agoText(ctx, t.time);
  const lines = [];
  if (t.side === 'buy' && t.team) {
    lines.push('🔥 <b>$LEEWAY buy &amp; burn (team)</b>', bar(t.ethWei, '🔥', ctx.barStepWei, ctx.barMax),
      'The team wallet (deployer) bought to burn. Not organic demand.');
  } else if (t.side === 'buy') {
    lines.push('🟢 <b>$LEEWAY buy</b>', bar(t.ethWei, '🟢', ctx.barStepWei, ctx.barMax));
  } else {
    lines.push(`🔴 <b>$LEEWAY sell${t.team ? ' (team wallet)' : ''}</b>`, bar(t.ethWei, '🔴', ctx.barStepWei, ctx.barMax));
  }
  const dev = devFeeLine(t, ctx);
  if (t.side === 'buy') {
    lines.push(`💸 Spent: <b>${fmtEth(gross)} ETH</b>${usd ? ` (${usd})` : ''}`, ...(dev ? [dev] : []), `🪙 Received: <b>${fmtTokens(t.leewayWei)} LEEWAY</b>`, `👤 Buyer: ${addrLink(t.trader)}`);
  } else {
    lines.push(`🪙 Sold: <b>${fmtTokens(t.leewayWei)} LEEWAY</b>`, `💸 Got: <b>${fmtEth(gross)} ETH</b>${usd ? ` (${usd})` : ''}`, ...(dev ? [dev] : []), `👤 Seller: ${addrLink(t.trader)}`);
  }
  lines.push(`🔗 ${txLink(t.tx)}${ago ? ` · ${ago}` : ''}`);
  const mc = mcapLine(ctx, t.sqrtPriceX96);
  if (mc) lines.push(mc);
  lines.push(`<a href="${CHART_URL}">Chart</a>`);
  return lines.join('\n');
}

const MAX_BATCH_LINES = 12;
/**
 * Several trades -> one message: a line each (at most 12, then "+N more"), totals, the latest market cap. The team's
 * buy-and-burn buys are counted apart from the other buys, in the title and in the totals, never mixed into them.
 */
export function formatBatch(trades, ctx = {}) {
  const organic = trades.filter((t) => t.side === 'buy' && !t.team);
  const teamBuys = trades.filter((t) => t.side === 'buy' && t.team);
  const sells = trades.filter((t) => t.side === 'sell');
  const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const parts = [];
  if (organic.length) parts.push(['🟢', `${pl(organic.length, '$LEEWAY buy')}`]);
  if (teamBuys.length) parts.push(['🔥', `${teamBuys.length} team buy &amp; burn`]);
  if (sells.length) parts.push(['🔴', pl(sells.length, organic.length || teamBuys.length ? 'sell' : '$LEEWAY sell')]);
  const title = parts.map(([e, t], i) => (i === 0 ? `${e} <b>${t}</b>` : `${e} ${t}`)).join(' · ');
  const lines = [title, ''];
  for (const t of trades.slice(0, MAX_BATCH_LINES)) {
    const who = addrLink(t.trader);
    const ago = agoText(ctx, t.time);
    const tail = `↳ ${who} · ${txLink(t.tx, 'tx')}${ago ? ` · ${ago}` : ''}`; // second line, so the first never wraps
    if (t.side === 'buy' && t.team) lines.push(`🔥 buy &amp; burn (team): <b>${fmtEth(t.ethWei)} ETH</b> → ${fmtTokens(t.leewayWei)} LEEWAY`, tail);
    else if (t.side === 'buy') lines.push(`🟢 <b>${fmtEth(t.ethWei)} ETH</b> → ${fmtTokens(t.leewayWei)} LEEWAY`, tail);
    else lines.push(`🔴 ${fmtTokens(t.leewayWei)} LEEWAY → <b>${fmtEth(t.ethWei)} ETH</b>${t.team ? ' (team wallet)' : ''}`, tail);
  }
  if (trades.length > MAX_BATCH_LINES) lines.push(`… and ${trades.length - MAX_BATCH_LINES} more`);
  const sum = (xs) => xs.reduce((s, t) => s + BigInt(t.ethWei), 0n);
  lines.push('');
  if (organic.length) { const s = sum(organic); const u = usdOf(ctx, s); lines.push(`💸 Bought: <b>${fmtEth(s)} ETH</b>${u ? ` (${u})` : ''}${teamBuys.length ? ' (without the team buy &amp; burn)' : ''}`); }
  if (teamBuys.length) lines.push(`🔥 Team buy &amp; burn: ${fmtEth(sum(teamBuys))} ETH, from the deployer wallet. Not organic demand.`);
  if (sells.length) { const s = sum(sells); const u = usdOf(ctx, s); lines.push(`💸 Sold for: <b>${fmtEth(s)} ETH</b>${u ? ` (${u})` : ''}`); }
  // the batch's dev fee: only when every trade's fee event was read (never a partial sum)
  const devs = trades.map(devFeeOf);
  if (devs.every((d) => d !== null)) {
    const total = devs.reduce((s, d) => s + d, 0n);
    const team = trades.reduce((s, t, i) => (t.side === 'buy' && t.team ? s + devs[i] : s), 0n);
    lines.push(`🧑‍💻 Dev fee: ${usdFirst(total, ctx)}${team > 0n ? `, ${fmtEth(team)} ETH of it from the team buy &amp; burn, paid to itself` : ''}`);
  }
  const latest = trades.reduce((a, b) => (b.block > a.block || (b.block === a.block && b.key > a.key) ? b : a));
  const mc = mcapLine(ctx, latest.sqrtPriceX96);
  if (mc) lines.push(mc);
  lines.push(`<a href="${CHART_URL}">Chart</a>`);
  return lines.join('\n');
}

/**
 * The animation for one post: 'buy' when it holds a buy that is not the team's, 'burn' when its buys are all the team's
 * buy-and-burn (the ember loop, so a team buy never looks like organic demand), null when it holds sells only.
 */
export function animationFor(trades) {
  const buys = trades.filter((t) => t.side === 'buy');
  if (!buys.length) return null;
  return buys.some((t) => !t.team) ? 'buy' : 'burn';
}

/** /buys: the last five buys the feed saw. */
export function formatRecent(list, ctx = {}, { minWei, since } = {}) {
  const buys = list.filter((t) => t.side === 'buy').slice(-5).reverse();
  const min = minWei !== undefined ? fmtEth(minWei) : null;
  if (!buys.length) {
    return ['🟢 <b>Latest $LEEWAY buys</b>', '', `No buys${min ? ` of ${min} ETH or more` : ''} seen since the feed started${Number.isInteger(since) ? ` (block ${commas(since)})` : ''}.`, '', `<a href="${CHART_URL}">Chart</a>`].join('\n');
  }
  const lines = ['🟢 <b>Latest $LEEWAY buys</b>', ''];
  for (const t of buys) {
    const ago = agoText({ ...ctx }, t.time) || (Number.isFinite(t.time) ? 'just now' : null);
    const usd = usdOf(ctx, t.ethWei);
    const dev = devFeeOf(t);
    lines.push(`${t.team ? '🔥 buy &amp; burn (team): ' : '🟢 '}${fmtEth(t.ethWei)} ETH${usd ? ` (${usd})` : ''} → ${fmtTokens(t.leewayWei)} LEEWAY${dev !== null ? ` · dev fee ${(ctx.ethUsd && fmtUsdApprox(dev, ctx.ethUsd)) || `${fmtEth(dev)} ETH`}` : ''} · ${addrLink(t.trader)} · ${txLink(t.tx, 'tx')}${ago ? ` · ${ago}` : ''}`);
  }
  lines.push('', `<i>On-chain swaps in the Pons LEEWAY/ETH pool${min ? `, ${min} ETH or more` : ''}.</i>`, `<a href="${CHART_URL}">Chart</a>`);
  return lines.join('\n');
}

/* ---------- live inputs: ETH/USD (public, cached) and circulating supply (chain, cached) ---------- */

/** A cached ETH/USD price from public APIs (Coinbase, then CoinGecko). get() -> number or null; never throws. */
export function createEthUsd({ fetchImpl = globalThis.fetch, now = Date.now, log = () => {}, sources = PRICE_SOURCES, ttlMs = 5 * 60_000 } = {}) {
  const c = cached(async () => {
    let last = null;
    for (const s of sources) {
      try {
        const r = await fetchImpl(s.url, { headers: { accept: 'application/json', 'user-agent': UA }, signal: AbortSignal.timeout(6000) });
        if (!r.ok) throw new Error(`${new URL(s.url).host}: HTTP ${r.status}`);
        const v = Number(s.pick(await r.json()));
        if (Number.isFinite(v) && v > 10 && v < 1_000_000) return v;
        throw new Error(`${new URL(s.url).host}: no usable price`);
      } catch (e) { last = e; }
    }
    throw last || new Error('no price source');
  }, { ttlMs, failMs: 2 * 60_000, now, log, name: 'ETH/USD price' });
  return { get: async () => { const r = await c.get(); return r ? r.value : null; }, stats: c.stats };
}

/* ---------- the feed ---------- */

/**
 * @param {object} o
 * @param {object} o.cfg          parseBuyConfig()
 * @param {Function} o.send       (chatId, html) -> Promise: posts one message (the runner's Telegram call)
 * @param {string|null} [o.stateFile]  cursor, pending posts and the recent buys (null = memory: tests)
 * @param {Function} [o.rpcFetch] fetch for the chain RPC (tests: fake);  [o.rpcUrl]
 * @param {Function} [o.fetchImpl] fetch for the ETH/USD price (tests: fake); or [o.ethUsd] = { get }
 * @param {Function} [o.canPost]  -> false while the runner should not post (the bot-only runner: Telegram polling failed
 *                                with 409, i.e. another process holds the token); the buys wait in the queue
 * @param {Function} [o.now], [o.log]
 */
export function createBuyFeed(o) {
  const cfg = o.cfg;
  const now = o.now || Date.now;
  const log = o.log || (() => {});
  const rpcUrl = o.rpcUrl || RPC;
  const baseFetch = o.rpcFetch || globalThis.fetch;
  const canPost = o.canPost || (() => true);
  const ethUsd = o.ethUsd || createEthUsd({ fetchImpl: o.fetchImpl || globalThis.fetch, now, log });
  const chats = new Set(cfg.chats.map(String));
  const stats = { ticks: 0, rpcCalls: 0, rpcErrors: 0, posted: 0, postFailures: 0, trades: 0, ignored: 0, dropped: 0 };

  // backfill: null until the one-shot backfill ran, then what it did (it never runs again); backfillQueue: its posts
  const blank = () => ({ v: 1, cursor: null, cursorHash: null, startedAt: null, recent: [], pending: [], seen: [], backfill: null, backfillQueue: [] });
  let st = blank();
  if (o.stateFile) {
    try { st = { ...blank(), ...readJson(o.stateFile, blank()) }; } catch (e) { log(`state unreadable (${String(e.message).slice(0, 80)}): starting fresh at the chain head`); st = blank(); }
  }
  if (!Array.isArray(st.backfillQueue)) st.backfillQueue = [];
  const seen = new Set(st.seen);
  const sentAt = new Map(); // chat -> [ms] of messages in the last minute
  let backoffMs = 0; let failingSince = null; let lastErrLogAt = -Infinity;
  let backfillNextAt = 0; let backfillDoneLogged = false; let backfillErrLogAt = -Infinity;

  function save() {
    st.seen = [...seen].slice(-BUY_DEFAULTS.seenKeep);
    if (!o.stateFile) return;
    try { writeJsonAtomic(o.stateFile, st); } catch (e) { log(`state write failed: ${String(e.message).slice(0, 120)}`); }
  }

  let rpcId = 0;
  async function rpc(method, params) {
    stats.rpcCalls++;
    const r = await baseFetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }), signal: AbortSignal.timeout(RPC_TIMEOUT_MS) });
    if (r.status && r.status >= 300) throw new Error(`${method}: HTTP ${r.status}`);
    const j = await r.json();
    if (j?.error) throw new Error(`${method}: ${String(j.error.message || 'error').slice(0, 120)}`);
    return j?.result;
  }
  const hex = (n) => `0x${n.toString(16)}`;

  const circulating = cached(async () => {
    const res = await rpc('eth_call', [{ to: TOKEN, data: `0x70a08231${DEAD.slice(2).toLowerCase().padStart(64, '0')}` }, 'latest']);
    const dead = BigInt(res);
    if (dead < 0n || dead >= TOTAL_SUPPLY_WEI) throw new Error('dead balance out of range');
    return (TOTAL_SUPPLY_WEI - dead).toString();
  }, { ttlMs: 10 * 60_000, failMs: 60_000, now, log, name: 'circulating supply' });

  async function ctx() {
    const [p, c] = await Promise.all([ethUsd.get().catch(() => null), circulating.get().catch(() => null)]);
    return { ethUsd: p, circulatingWei: c ? c.value : null, now: now(), barStepWei: cfg.barStepWei, barMax: cfg.barMax };
  }

  /** Reads one range of confirmed blocks. -> number of new trades queued. Throws on RPC failure (cursor unchanged). */
  async function scan() {
    const head = parseInt(await rpc('eth_blockNumber', []), 16);
    if (!Number.isInteger(head) || head <= 0) throw new Error('eth_blockNumber: bad answer');
    const safe = head - cfg.confirmations;
    if (st.cursor === null) {
      st.cursor = safe; st.startedAt = safe; st.cursorHash = null;
      log(`starting at block ${safe} (new buys from here on; nothing older is posted)`);
      save();
      return { queued: 0, behind: false };
    }
    // reorg check: the block the cursor stands on must still have the hash we saw
    if (st.cursorHash) {
      const b = await rpc('eth_getBlockByNumber', [hex(st.cursor), false]);
      if (b?.hash && b.hash.toLowerCase() !== st.cursorHash) {
        log(`block ${st.cursor} changed (reorg deeper than ${cfg.confirmations} confirmations): re-reading the last ${REORG_REWIND} blocks`);
        st.cursor = Math.max(st.startedAt ?? 0, st.cursor - REORG_REWIND); st.cursorHash = null;
      }
    }
    const from = st.cursor + 1;
    if (from > safe) return { queued: 0, behind: false };
    const to = Math.min(safe, from + cfg.maxRange - 1);
    const found = await readTrades(from, to, new Map());
    let toHash = null;
    try { toHash = (await rpc('eth_getBlockByNumber', [hex(to), false]))?.hash?.toLowerCase() || null; } catch { toHash = null; }
    // commit: cursor, queue and recent together (one atomic write), then post
    let old = 0;
    for (const t of found) {
      seen.add(t.key); stats.trades++;
      if (now() - t.time > cfg.maxAgeMs) old++; // found long after it happened: listed in /buys, not posted
      else st.pending.push({ ...t, left: [...chats], queuedAt: now() });
      if (t.side === 'buy') addRecent(t);
    }
    if (old) log(`${old} trade(s) older than ${Math.round(cfg.maxAgeMs / 60_000)} min found while catching up: listed in /buys, not posted`);
    st.cursor = to; st.cursorHash = toHash;
    save();
    return { queued: found.length, behind: to < safe, from, to };
  }

  function addRecent(t) {
    st.recent.push(t);
    st.recent.sort((a, b) => a.block - b.block || (a.key < b.key ? -1 : 1)); // the backfill adds older buys
    if (st.recent.length > BUY_DEFAULTS.recentKeep) st.recent.splice(0, st.recent.length - BUY_DEFAULTS.recentKeep);
  }

  /**
   * The new trades of one block range (Swap logs -> receipts -> classified), oldest first, each with its block time.
   * Trades already seen are skipped; trades under the minimum, sells (unless on) and hidden team buys are marked seen and
   * dropped. Throws on an RPC failure (the caller keeps its cursor).
   */
  async function readTrades(from, to, times) {
    let logs;
    try {
      logs = await rpc('eth_getLogs', [{ address: POOL_MANAGER, topics: [SWAP_TOPIC, POOL_ID], fromBlock: hex(from), toBlock: hex(to) }]);
    } catch (e) {
      if (/range|too many|limit|exceed|size/i.test(e.message) && to > from) { cfg.maxRange = Math.max(10, Math.floor((to - from + 1) / 2)); log(`eth_getLogs refused ${to - from + 1} blocks: trying ${cfg.maxRange} next`); }
      throw e;
    }
    if (!Array.isArray(logs)) throw new Error('eth_getLogs: bad answer');
    const byTx = new Map();
    for (const l of logs) {
      const s = decodeSwap(l);
      if (!s || s.removed || s.block < from || s.block > to) continue;
      if (!byTx.has(s.tx)) byTx.set(s.tx, []);
      byTx.get(s.tx).push(s);
    }
    const found = [];
    for (const [tx, swaps] of byTx) {
      const receipt = await rpc('eth_getTransactionReceipt', [tx]);
      if (!receipt) throw new Error(`receipt of ${tx.slice(0, 10)} not available yet`);
      const t = classifyTrade(swaps, receipt);
      if (!t) { stats.ignored++; continue; }
      if (seen.has(t.key)) continue;
      if (BigInt(t.ethWei) < cfg.minWei) { stats.ignored++; seen.add(t.key); continue; }
      if (t.side === 'sell' && !cfg.sells) { stats.ignored++; seen.add(t.key); continue; }
      if (t.team && cfg.team === 'hide') { stats.ignored++; seen.add(t.key); continue; }
      if (!times.has(t.block)) {
        try { const b = await rpc('eth_getBlockByNumber', [hex(t.block), false]); const ts = parseInt(b?.timestamp, 16); times.set(t.block, ts > 0 ? ts * 1000 : null); } catch { times.set(t.block, null); }
      }
      t.time = times.get(t.block) ?? now();
      found.push(t);
    }
    found.sort((a, b) => a.block - b.block || (a.key < b.key ? -1 : 1));
    return found;
  }

  async function blockTime(n, times) {
    if (!times.has(n)) { const b = await rpc('eth_getBlockByNumber', [hex(n), false]); const ts = parseInt(b?.timestamp, 16); if (!(ts > 0)) throw new Error(`block ${n}: no timestamp`); times.set(n, ts * 1000); }
    return times.get(n);
  }
  /** The first block at or after time ms, at or below hi (step back exponentially, then binary search). */
  async function firstBlockAtOrAfter(ms, hi, times) {
    if ((await blockTime(hi, times)) < ms) return hi + 1;
    let step = 1000; let lo = Math.max(0, hi - step);
    while (lo > 0 && (await blockTime(lo, times)) >= ms) { step *= 2; lo = Math.max(0, hi - step); }
    if ((await blockTime(lo, times)) >= ms) return lo; // the chain is younger than the window
    while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if ((await blockTime(mid, times)) >= ms) hi = mid; else lo = mid; }
    return hi;
  }

  /**
   * The one-shot backfill (PROBOT_BUY_BACKFILL_MINUTES): the buys of the last N minutes up to the live cursor (the live
   * scan covers everything after it), minus every trade key the state already knows (posted live, waiting, or skipped
   * on purpose), oldest first. Queued as at most backfillMaxPosts posts: above that, the oldest go out as one batch.
   * Records st.backfill in the same write as the queue, so a restart neither repeats nor loses it. Throws on an RPC
   * failure before anything is recorded (the next round tries again).
   */
  async function backfill() {
    const head = parseInt(await rpc('eth_blockNumber', []), 16);
    if (!Number.isInteger(head) || head <= 0) throw new Error('eth_blockNumber: bad answer');
    const end = Math.min(st.cursor, head - cfg.confirmations);
    const since = now() - cfg.backfillMin * 60_000;
    const times = new Map();
    const start = await firstBlockAtOrAfter(since, end, times);
    const known = new Set([...st.pending.map((p) => p.key), ...st.backfillQueue.flatMap((q) => q.trades.map((t) => t.key))]);
    const found = [];
    for (let from = start; from <= end;) {
      const to = Math.min(end, from + cfg.maxRange - 1);
      for (const t of await readTrades(from, to, times)) if (!known.has(t.key) && t.time >= since) found.push(t);
      from = to + 1;
    }
    found.sort((a, b) => a.block - b.block || (a.key < b.key ? -1 : 1));
    const max = cfg.backfillMaxPosts;
    const groups = found.length > max ? [found.slice(0, found.length - (max - 1)), ...found.slice(found.length - (max - 1)).map((t) => [t])] : found.map((t) => [t]);
    for (const t of found) { seen.add(t.key); stats.trades++; if (t.side === 'buy') addRecent(t); }
    st.backfillQueue.push(...groups.map((g) => ({ trades: g, left: [...chats], queuedAt: now() })));
    st.backfill = { at: new Date(now()).toISOString(), minutes: cfg.backfillMin, fromBlock: start, toBlock: end, found: found.length, posts: groups.length };
    save();
    log(`backfill: ${found.length} trade(s) of the last ${cfg.backfillMin} min not posted before (blocks ${start}-${end}) → ${groups.length} post(s), one every ${cfg.backfillIntervalMs / 1000} s. It runs once: remove PROBOT_BUY_BACKFILL_MINUTES from the env.`);
    return found.length;
  }

  const windowCount = (chat) => {
    const t = now(); const xs = (sentAt.get(chat) || []).filter((x) => t - x < 60_000); sentAt.set(chat, xs); return xs.length;
  };

  /** Posts what is waiting, per chat: one message per trade, at most batchPerMin a minute (PROBOT_BUY_BATCH=1: above it, one batched message). */
  async function flush() {
    const t = now();
    const before = st.pending.length;
    st.pending = st.pending.filter((p) => {
      if (t - p.queuedAt <= cfg.maxPendingAgeMs) return true;
      stats.dropped++; return false;
    });
    if (st.pending.length < before) log(`dropped ${before - st.pending.length} buy post(s) that could not be sent for an hour`);
    for (const p of st.pending) p.left = p.left.filter((c) => chats.has(String(c))); // a chat removed from the config gets nothing
    st.pending = st.pending.filter((p) => p.left.length);
    const bq = st.backfillQueue.length;
    st.backfillQueue = st.backfillQueue.filter((q) => {
      q.left = q.left.filter((ch) => chats.has(String(ch)));
      if (t - q.queuedAt > cfg.maxPendingAgeMs) { stats.dropped++; return false; }
      return q.left.length > 0;
    });
    if (st.backfillQueue.length < bq) log(`backfill: dropped ${bq - st.backfillQueue.length} post(s) (could not be sent for an hour, or the chat left the config)`);
    if (!st.pending.length && !st.backfillQueue.length) { save(); return 0; }
    if (!canPost()) return 0;
    const c = await ctx();
    let sent = 0;
    for (const chat of chats) {
      const mine = st.pending.filter((p) => p.left.includes(chat));
      if (!mine.length) continue;
      const used = windowCount(chat);
      if (used >= cfg.batchPerMin) continue; // the minute is full: wait
      // one message per trade, oldest first, up to the minute's limit; the rest wait for the next minute
      // (PROBOT_BUY_BATCH=1: above the limit they go out together as one message instead)
      const room = cfg.batchPerMin - used;
      const groups = mine.length <= room ? mine.map((p) => [p]) : cfg.batch ? [mine] : mine.slice(0, room).map((p) => [p]);
      for (const g of groups) {
        const text = g.length === 1 ? formatTrade(g[0], c) : formatBatch(g, c);
        try {
          if (!chats.has(chat)) throw new Error('not a configured chat'); // never anywhere else
          await o.send(chat, text, { animation: cfg.gif ? animationFor(g) : null });
          stats.posted++; sent++;
          sentAt.get(chat).push(now());
          for (const p of g) p.left = p.left.filter((x) => x !== chat);
        } catch (e) {
          stats.postFailures++;
          log(`post to a buy chat failed: ${String(e.message).slice(0, 160)}`);
          break; // keep the rest for the next round
        }
      }
    }
    st.pending = st.pending.filter((p) => p.left.length);
    sent += await flushBackfill(c);
    save();
    return sent;
  }

  /** At most one backfill post per call, at most one every backfillIntervalMs, under Telegram's per-group limit. */
  async function flushBackfill(c) {
    const q = st.backfillQueue[0];
    if (!q || now() < backfillNextAt) return 0;
    let sent = 0;
    for (const chat of [...q.left]) {
      if (windowCount(chat) >= GROUP_PER_MIN) { backfillNextAt = now() + cfg.backfillIntervalMs; return sent; }
      const text = q.trades.length === 1 ? formatTrade(q.trades[0], c) : formatBatch(q.trades, c);
      try {
        if (!chats.has(chat)) throw new Error('not a configured chat'); // never anywhere else
        await o.send(chat, text, { animation: cfg.gif ? animationFor(q.trades) : null });
        stats.posted++; sent++;
        sentAt.get(chat).push(now());
        q.left = q.left.filter((x) => x !== chat);
      } catch (e) {
        stats.postFailures++;
        log(`backfill post to a buy chat failed: ${String(e.message).slice(0, 160)}`);
        backfillNextAt = now() + Math.max(cfg.backfillIntervalMs, 15_000);
        return sent;
      }
    }
    if (!q.left.length) st.backfillQueue.shift();
    backfillNextAt = now() + cfg.backfillIntervalMs;
    if (!st.backfillQueue.length) log(`backfill: done (${st.backfill?.posts ?? 0} post(s))`);
    return sent;
  }

  /** One round: read the next confirmed range, then post. Never throws; RPC failures back off (up to 5 minutes). */
  async function tick() {
    stats.ticks++;
    let r = { queued: 0, behind: false };
    try {
      r = await scan();
      if (failingSince !== null) log(`chain reads work again (failed for ${Math.round((now() - failingSince) / 1000)} s)`);
      backoffMs = 0; failingSince = null;
    } catch (e) {
      stats.rpcErrors++;
      if (failingSince === null) failingSince = now();
      backoffMs = Math.min(BACKOFF_MAX_MS, backoffMs ? backoffMs * 2 : cfg.pollMs);
      if (now() - lastErrLogAt > 5 * 60_000) { lastErrLogAt = now(); log(`chain read failed: ${String(e.message).slice(0, 160)} (retrying with back-off; logged at most every 5 minutes)`); }
    }
    if (cfg.backfillMin > 0 && st.cursor !== null && !backoffMs) {
      if (!st.backfill) {
        try { await backfill(); } catch (e) {
          if (now() - backfillErrLogAt > 5 * 60_000) { backfillErrLogAt = now(); log(`backfill: chain read failed (${String(e.message).slice(0, 140)}); trying again next round`); }
        }
      } else if (!backfillDoneLogged) {
        backfillDoneLogged = true;
        log(`backfill already ran at ${st.backfill.at} (${st.backfill.posts} post(s)); it never runs twice. Remove PROBOT_BUY_BACKFILL_MINUTES from the env.`);
      }
    }
    let sent = 0;
    try { sent = await flush(); } catch (e) { log(`posting failed: ${String(e.message).slice(0, 160)}`); }
    return { ...r, sent, backoffMs };
  }

  /**
   * Delay before the next tick: the back-off after a failure, 1 s while catching up, the backfill's pace while its posts
   * wait, else the poll interval.
   */
  const nextDelay = (r) => {
    if (backoffMs) return backoffMs;
    if (r?.behind) return 1000;
    if (st.backfillQueue.length) return Math.max(1000, Math.min(cfg.pollMs, backfillNextAt - now()));
    return cfg.pollMs;
  };

  async function run({ signal } = {}) {
    log(`buy feed on: ${chats.size} chat(s), min ${fmtEth(cfg.minWei)} ETH, ${cfg.confirmations} confirmation(s), sells ${cfg.sells ? 'on' : 'off'}, team buys ${cfg.team === 'hide' ? 'hidden' : 'labelled'}, animations ${cfg.gif ? 'on' : 'off'}${cfg.backfillMin ? `, backfill ${cfg.backfillMin} min${st.backfill ? ' (already ran)' : ''}` : ''}`);
    while (!signal?.aborted) {
      let r = null;
      try { r = await tick(); } catch (e) { log(`tick failed: ${String(e.message).slice(0, 160)}`); }
      await new Promise((ok) => { const t = setTimeout(ok, nextDelay(r)); t.unref?.(); signal?.addEventListener?.('abort', () => { clearTimeout(t); ok(); }, { once: true }); });
    }
  }

  /** The /buys reply for a configured chat; null elsewhere (the command does not exist there). */
  async function buysReply(chatId) {
    if (!chats.has(String(chatId))) return null;
    return formatRecent(st.recent, await ctx(), { minWei: cfg.minWei, since: st.startedAt });
  }

  return {
    tick, flush, run, nextDelay, buysReply, stats,
    isBuyChat: (id) => chats.has(String(id)),
    state: () => st,
    config: cfg,
  };
}

/**
 * For the runners: the feed from the environment, or null when PROBOT_BUY_CHATS is empty (the default: off).
 * Config problems are logged, never fatal. dataDir null = memory only (then a restart starts again at the chain head).
 */
export function createBuyFeedFromEnv({ env = process.env, dataDir = null, send, rpcUrl, rpcFetch, fetchImpl, canPost, now, log = () => {} } = {}) {
  const cfg = parseBuyConfig(env);
  for (const e of cfg.errors) log(e);
  if (!cfg.enabled) return null;
  if (!dataDir) log('no data dir: the block cursor is kept in memory only, so a restart starts at the chain head');
  return createBuyFeed({ cfg, send, stateFile: dataDir ? path.join(dataDir, 'buys.json') : null, rpcUrl: rpcUrl || env.PROBOT_RPC_URL || RPC, rpcFetch, fetchImpl, canPost, now, log });
}
