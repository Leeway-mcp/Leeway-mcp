// @LeewayProBot live $LEEWAY buy feed (probot/buys.mjs) and its commands in the bot (/buys, /chatid). Offline: a fake
// Robinhood Chain RPC (Swap logs, receipts, blocks, the dEaD balance), a fake ETH/USD API and a fake Bot API.
// Covers: off by default, buy / sell / route classification, the team (deployer) label, the minimum size, the block
// cursor across restarts (no replay, no skip), confirmations and reorgs, capped log ranges, a dead RPC (back-off, the
// bot keeps answering), batching, formatting and HTML escaping, honesty wording, and "only the configured chats".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak256, toHex } from 'viem';
import { TOKEN } from '../../burns/snapshot.mjs';
import {
  DEPLOYER, POOL_ID, POOL_MANAGER, SWAP_TOPIC, CHART_URL, bar, classifyTrade, createBuyFeed, createBuyFeedFromEnv, decodeSwap, fmtEth,
  formatBatch, formatTrade, marketCapEth, parseBuyConfig, parseEth, animationFor,
  FEE_TOPIC, POOL_HOOK, creatorShare, decodeFeeLog, fmtUsdApprox, formatRecent, tradeFees,
} from '../buys.mjs';
import { CAPTION_MAX, captionLength } from '../animations.mjs';
import { createProBot } from '../bot.mjs';
import { createPublicCommands } from '../commands.mjs';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 700)}` : ''}`); if (cond) passed++; else failed++; };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-buys-'));
const E18 = 10n ** 18n;
const BOT_TOKEN = '7123456789:AAbuys-SECRET-token-never-in-logs_xyz';
const CHAT = '-1001111111111'; const CHAT2 = '-1002222222222'; const OTHER = -1009999999999;
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const word = (v) => { let x = BigInt(v); if (x < 0n) x += 2n ** 256n; return x.toString(16).padStart(64, '0'); };
const topicAddr = (a) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const SQRT_1E8 = 10_000n * 2n ** 96n; // 1e8 LEEWAY per ETH
const DEAD_BAL = 68_888_605n * E18; // circulating 931,111,395 -> market cap 9.311 ETH at SQRT_1E8
const addr = (n) => `0x${n.toString(16).padStart(40, '0')}`;
const ROUTER = '0x65050a9b7e5075a2ba5ced7b1b64ee66262c40dc';
const feedTexts = []; // every feed message and /buys reply, for the wording checks

let clock = Date.parse('2026-12-10T18:00:00Z');
const now = () => clock;

/* ---------- fake chain ---------- */
function makeChain() {
  const c = { head: 1_000_000, logs: [], receipts: {}, salt: {}, fail: false, calls: [], ranges: [], maxRange: null, deadBal: DEAD_BAL, txn: 0 };
  c.hashOf = (n) => `0x${(c.salt[n] || 'aa').padEnd(8, 'a')}${n.toString(16).padStart(56, '0')}`;
  c.fetch = async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    c.calls.push(method);
    if (c.fail === 'throw') throw new TypeError('fetch failed');
    if (c.fail === '502') return { status: 502, json: async () => ({}) };
    const ok = (result) => ({ status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result }) });
    if (method === 'eth_blockNumber') return ok(hex(c.head));
    if (method === 'eth_getLogs') {
      const f = params[0]; const from = parseInt(f.fromBlock, 16); const to = parseInt(f.toBlock, 16);
      if (c.maxRange && to - from + 1 > c.maxRange) return { status: 200, json: async () => ({ error: { code: -32005, message: 'query exceeds max block range' } }) };
      c.ranges.push([from, to]);
      return ok(c.logs.filter((l) => l.address === f.address && l.topics[0] === f.topics[0] && l.topics[1] === f.topics[1] && parseInt(l.blockNumber, 16) >= from && parseInt(l.blockNumber, 16) <= to));
    }
    if (method === 'eth_getTransactionReceipt') return ok(c.receipts[params[0]] || null);
    if (method === 'eth_getBlockByNumber') { const n = parseInt(params[0], 16); return ok({ number: params[0], hash: c.hashOf(n), timestamp: hex(Math.floor(clock / 1000) - Math.floor((c.head - n) / 10)) }); } // 10 blocks a second
    if (method === 'eth_call') return ok(`0x${word(c.deadBal)}`);
    return { status: 200, json: async () => ({ error: { message: 'method not allowed' } }) };
  };
  /**
   * A swap of the pool: eth/lw are the swapper's deltas (buy: eth < 0, lw > 0). The receipt carries the LEEWAY Transfer
   * (PoolManager -> recipient for a buy, trader -> PoolManager for a sell) unless transfers is given.
   */
  c.swap = ({ block, eth, lw, from = addr(0xb0b), to = null, sqrt = SQRT_1E8, transfers = null, removed = false, poolId = POOL_ID, status = '0x1', fee = null }) => {
    const tx = `0x${(++c.txn).toString(16).padStart(64, 'c')}`;
    const data = `0x${word(eth)}${word(lw)}${word(sqrt)}${word(123n)}${word(0n)}${word(0n)}`;
    c.logs.push({ address: POOL_MANAGER, topics: [SWAP_TOPIC, poolId, topicAddr(ROUTER)], data, blockNumber: hex(block), logIndex: '0x2', transactionHash: tx, removed });
    const who = to || from;
    const tr = transfers || (lw > 0n ? [[POOL_MANAGER, who, lw]] : lw < 0n ? [[who, POOL_MANAGER, -lw]] : []);
    c.receipts[tx] = { status, from, to: ROUTER, logs: tr.map(([a, b, v]) => ({ address: TOKEN, topics: [TRANSFER, topicAddr(a), topicAddr(b)], data: `0x${word(v)}` })) };
    if (fee) c.fee({ tx, block, ...fee });
    return tx;
  };
  /** The hook's fee event in a swap's receipt: words [w0, hook fee, creator tax]. */
  c.fee = ({ tx, block, w0 = 0n, hookFee, creatorTax, poolId = POOL_ID, address = POOL_HOOK }) => {
    const l = { address, topics: [FEE_TOPIC, poolId], data: `0x${word(w0)}${word(hookFee)}${word(creatorTax)}`, blockNumber: hex(block), logIndex: '0x5', transactionHash: tx };
    c.receipts[tx]?.logs.push(l);
  };
  return c;
}

/* ---------- fake ETH/USD API ---------- */
const price = { mode: 'ok', calls: 0 };
const priceFetch = async (u) => {
  price.calls++;
  if (price.mode === 'down') throw new TypeError('fetch failed');
  if (u.startsWith('https://api.coinbase.com/')) return { ok: true, status: 200, json: async () => ({ data: { amount: '2000.00', base: 'ETH', currency: 'USD' } }) };
  return { ok: false, status: 404, json: async () => ({}) };
};

/* ---------- fake Bot API ---------- */
function makeTg() {
  const tg = { calls: [], updates: [], fail: null, member: 'member', memberFail: false };
  tg.fetch = async (url, init = {}) => {
    const method = url.split('/').pop(); const body = JSON.parse(init.body || '{}');
    tg.calls.push({ method, body });
    if (tg.fail === 'send' && method === 'sendMessage') return { status: 400, json: async () => ({ ok: false, description: `Bad Request: chat not found bot${BOT_TOKEN}` }) };
    if (tg.fail === 'conflict' && method === 'getUpdates') return { status: 409, json: async () => ({ ok: false, description: 'Conflict: terminated by other getUpdates request' }) };
    if (method === 'getChatMember') {
      if (tg.memberFail) return { status: 400, json: async () => ({ ok: false, description: 'Bad Request: member list is inaccessible' }) };
      return { status: 200, json: async () => ({ ok: true, result: { status: tg.member, user: { id: body.user_id } } }) };
    }
    const result = method === 'getMe' ? { id: 7123456789, is_bot: true, username: 'LeewayProBot' } : method === 'getUpdates' ? tg.updates.splice(0) : { message_id: 1 };
    return { status: 200, json: async () => ({ ok: true, result }) };
  };
  tg.sent = () => tg.calls.filter((c) => c.method === 'sendMessage').map((c) => c.body);
  tg.clear = () => { tg.calls.length = 0; };
  return tg;
}

const logs = [];
const log = (m) => logs.push(String(m));
function mkFeed(chain, env = {}, extra = {}) {
  const sent = [];
  const cfg = parseBuyConfig({ PROBOT_BUY_CHATS: CHAT, ...env });
  const feed = createBuyFeed({
    cfg, now, log, rpcFetch: chain.fetch, rpcUrl: 'https://rpc.test', fetchImpl: priceFetch,
    send: extra.send || (async (chat, text) => { sent.push({ chat, text }); feedTexts.push(text); }), stateFile: extra.stateFile ?? null, canPost: extra.canPost,
  });
  return { feed, sent, cfg };
}
const eth = (s) => parseEth(s);
const tok = (n) => BigInt(n) * E18;

/* ---------- 1. config and the off default ---------- */
{
  const off = parseBuyConfig({});
  check('off by default: no PROBOT_BUY_CHATS → enabled false, no chats', off.enabled === false && off.chats.length === 0);
  check('createBuyFeedFromEnv with an empty environment → null (no feed, no RPC)', createBuyFeedFromEnv({ env: {}, log }) === null);
  const c = parseBuyConfig({ PROBOT_BUY_CHATS: `${CHAT}, ${CHAT2} ${CHAT}` });
  check('defaults: min 0.001 ETH, 2 confirmations, sells off, team buys labelled, one message per buy, at most 18 a minute, no batching', c.enabled && c.chats.length === 2 && c.minWei === eth('0.001') && c.confirmations === 2 && c.sells === false && c.team === 'label' && c.batchPerMin === 18 && c.batch === false);
  const bad = parseBuyConfig({ PROBOT_BUY_CHATS: '123456789 @leewaychat -12 abc', PROBOT_BUY_MIN_ETH: 'lots', PROBOT_BUY_CONFIRMATIONS: '-1' });
  check('never a user: positive ids, @names and junk are refused (no DM target can be configured)', bad.enabled === false && bad.chats.length === 0 && bad.errors.length >= 5 && bad.minWei === eth('0.001') && bad.confirmations === 2, JSON.stringify(bad.errors));
  const o = parseBuyConfig({ PROBOT_BUY_CHATS: CHAT, PROBOT_BUY_MIN_ETH: '0.05', PROBOT_BUY_SELLS: '1', PROBOT_BUY_TEAM: 'hide', PROBOT_BUY_CONFIRMATIONS: '5', PROBOT_BUY_BATCH_PER_MIN: '2', PROBOT_BUY_MAX_RANGE: '500' });
  check('options: min, sells, team=hide, confirmations, batch, max range', o.minWei === eth('0.05') && o.sells && o.team === 'hide' && o.confirmations === 5 && o.batchPerMin === 2 && o.maxRange === 500);
  check('the Swap topic is keccak256 of the v4 PoolManager Swap signature', SWAP_TOPIC === keccak256(toHex('Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)')));
}

/* ---------- 2. decoding and classification (pure) ---------- */
{
  // a real Swap log (tx 0x2358df30…, block 134,908,827: 0.14256 ETH in, 21,339,352.63 LEEWAY out), captured read-only
  const real = {
    address: POOL_MANAGER, blockNumber: hex(134908827), logIndex: '0x3', transactionHash: '0x2358df30d1ae1a58ada0480cf6646bd8b0595394af7bcb8000cc9dfb4e311720',
    topics: [SWAP_TOPIC, POOL_ID, topicAddr(ROUTER)],
    data: '0xfffffffffffffffffffffffffffffffffffffffffffffffffe05866f70d2000000000000000000000000000000000000000000000011a6c89fc1b948a8be8ce70000000000000000000000000000000000002ec9cf31017e9a86b22ac81d6bb2'
      + word(0n) + word(0n) + word(0n),
  };
  const s = decodeSwap(real);
  check('decodeSwap: a real buy log → ETH in (negative) 0.14256, LEEWAY out (positive) 21,339,352', s && s.amount0 === -142560000000000000n && s.amount1 / E18 === 21339352n && s.block === 134908827, JSON.stringify(s, (k, v) => (typeof v === 'bigint' ? v.toString() : v)));
  check('decodeSwap: another pool id, another contract or a short data field → null', decodeSwap({ ...real, topics: [SWAP_TOPIC, `0x${'1'.repeat(64)}`, real.topics[2]] }) === null && decodeSwap({ ...real, address: addr(5) }) === null && decodeSwap({ ...real, data: '0x1234' }) === null);
  const buyer = addr(0xbeef);
  const mk = (eth0, lw, from, transfers) => classifyTrade([{ tx: real.transactionHash, block: 1, logIndex: 2, amount0: eth0, amount1: lw, sqrtPriceX96: SQRT_1E8 }], { status: '0x1', from, logs: transfers.map(([a, b, v]) => ({ address: TOKEN, topics: [TRANSFER, topicAddr(a), topicAddr(b)], data: `0x${word(v)}` })) });
  const b = mk(-eth('0.1'), tok(10_000_000), buyer, [[POOL_MANAGER, buyer, tok(10_000_000)]]);
  check('buy: ETH in, LEEWAY out to the sender → side buy, trader = sender, not team', b?.side === 'buy' && b.trader === buyer && b.team === false && b.ethWei === eth('0.1').toString());
  const viaRouter = mk(-eth('0.1'), tok(5), addr(0x111), [[POOL_MANAGER, ROUTER, tok(5)], [ROUTER, buyer, tok(5)]]);
  check('buy through a router that forwards the tokens → the trader is the final receiver', viaRouter?.trader === buyer);
  const sell = mk(eth('0.2'), -tok(7), buyer, [[buyer, POOL_MANAGER, tok(7)]]);
  check('sell: LEEWAY in, ETH out → side sell, trader = seller', sell?.side === 'sell' && sell.trader === buyer);
  check('route / arbitrage: LEEWAY never reaches an address (it went on to another pool) → not a buy', mk(-eth('0.1'), tok(9), buyer, []) === null);
  check('a failed transaction → nothing', classifyTrade([{ tx: real.transactionHash, block: 1, logIndex: 2, amount0: -1n, amount1: 1n, sqrtPriceX96: 1n }], { status: '0x0', from: buyer, logs: [] }) === null);
  const team = mk(-eth('0.0145'), tok(2_571_286), DEPLOYER, [[POOL_MANAGER, DEPLOYER, tok(2_571_286)]]);
  check('deployer wallet buy → team: true', team?.team === true && team.trader === DEPLOYER);
  check('market cap = circulating (1B − dEaD) ÷ LEEWAY per ETH: 931,111,395 / 1e8 = 9.311 ETH', Math.abs(marketCapEth(SQRT_1E8, (10n ** 27n - DEAD_BAL).toString()) - 9.31111395) < 1e-6);
  check('size bar: one emoji per 0.01 ETH, at least one, capped at 15', bar(eth('0.001'), '🟢') === '🟢' && bar(eth('0.035'), '🟢') === '🟢'.repeat(4) && bar(eth('5'), '🟢') === '🟢'.repeat(15));
  check('fmtEth: 0.1426 · 0.001 · 1.5', fmtEth(eth('0.14256')) === '0.1426' && fmtEth(eth('0.001')) === '0.001' && fmtEth(eth('1.5')) === '1.5');
}

/* ---------- 3. formatting and HTML ---------- */
const ALLOWED_TAGS = /^<\/?(b|i|code|a)( href="https:\/\/(robinhoodchain\.blockscout\.com|www\.geckoterminal\.com)\/[^"<>]*")?>$/;
const htmlOk = (t) => {
  const tags = t.match(/<[^>]*>/g) || [];
  const stripped = t.replace(/<[^>]*>/g, '');
  return tags.every((x) => ALLOWED_TAGS.test(x)) && !/[<>]/.test(stripped) && !/&(?!(amp|lt|gt|quot|#39);)/.test(stripped);
};
{
  const t = { side: 'buy', team: false, tx: `0x${'ab'.repeat(32)}`, block: 5, key: 'k', ethWei: eth('0.25').toString(), leewayWei: tok(24_000_123).toString(), trader: addr(0xbeef), sqrtPriceX96: SQRT_1E8.toString(), time: clock };
  const ctx = { ethUsd: 2000, circulatingWei: (10n ** 27n - DEAD_BAL).toString(), now: clock };
  const m = formatTrade(t, ctx); feedTexts.push(m);
  const lines = m.split('\n');
  check('buy message: bold first line with an emoji, then the bar', lines[0] === '🟢 <b>$LEEWAY buy</b>' && /^(?:🟢)+$/u.test(lines[1]), lines.slice(0, 2).join(' | '));
  check('buy message: ETH spent with ~USD, LEEWAY received, buyer short address → Blockscout, tx link', m.includes('💸 Spent: <b>0.25 ETH</b> (~$500)') && m.includes('🪙 Received: <b>24,000,123 LEEWAY</b>')
    && m.includes(`👤 Buyer: <a href="https://robinhoodchain.blockscout.com/address/${addr(0xbeef)}">0x0000\u2060…\u2060beef</a>`) && m.includes(`<a href="https://robinhoodchain.blockscout.com/tx/0x${'ab'.repeat(32)}">Transaction</a>`), m);
  check('buy message: market cap from pool price × (1B − dEaD), in USD and ETH', m.includes('📊 Market cap: <b>~$18,622</b> (9.31 ETH)'), m);
  const noUsd = formatTrade(t, { ...ctx, ethUsd: null }); feedTexts.push(noUsd);
  check('no ETH/USD price → no USD anywhere; market cap in ETH only', !/\$\d|~\$/.test(noUsd) && noUsd.includes('📊 Market cap: <b>9.31 ETH</b>'), noUsd);
  const noCirc = formatTrade(t, { ...ctx, circulatingWei: null });
  check('no circulating supply read → the market cap line is left out', !/Market cap/.test(noCirc));
  const evil = formatTrade({ ...t, trader: '<img src=x onerror=alert(1)>', tx: '"><script>' }, ctx);
  check('escaping: a malformed address or hash is never linked or echoed', !/<img|<script|onerror/.test(evil) && evil.includes('Buyer: unknown') && htmlOk(evil), evil);
  const teamMsg = formatTrade({ ...t, team: true, trader: DEPLOYER }, ctx); feedTexts.push(teamMsg);
  check('team buy: "🔥 buy & burn (team)" title (escaped &amp;), "not organic demand", fire bar', teamMsg.startsWith('🔥 <b>$LEEWAY buy &amp; burn (team)</b>\n🔥') && /Not organic demand/.test(teamMsg) && htmlOk(teamMsg), teamMsg);
  const sellMsg = formatTrade({ ...t, side: 'sell' }, ctx); feedTexts.push(sellMsg);
  check('sell message: red title, sold / got / seller', sellMsg.startsWith('🔴 <b>$LEEWAY sell</b>') && /Sold: <b>24,000,123 LEEWAY<\/b>/.test(sellMsg) && /Seller:/.test(sellMsg));
  const late = formatTrade({ ...t, time: clock - 42 * 60_000 }, ctx);
  check('a buy posted late (after a restart) says how long ago', /· 42 min ago/.test(late));
  const many = Array.from({ length: 30 }, (_, i) => ({ ...t, key: `k${i}`, block: 100 + i, team: i === 3, ethWei: eth('0.01').toString() }));
  const bm = formatBatch(many, ctx); feedTexts.push(bm);
  check('batch: one message, 12 lines then "and 18 more", totals, team line marked, fits 4096', bm.startsWith('🟢 <b>29 $LEEWAY buys</b> · 🔥 1 team buy &amp; burn') && /… and 18 more/.test(bm) && bm.includes('💸 Bought: <b>0.29 ETH</b> (~$580) (without the team buy &amp; burn)') && /🔥 buy &amp; burn \(team\)/.test(bm) && bm.length <= 4096 && htmlOk(bm), bm.length);
  const mixed = formatBatch([{ ...t, key: 'm1', ethWei: eth('0.1').toString() }, { ...t, key: 'm2', team: true, trader: DEPLOYER, ethWei: eth('0.0138').toString() }, { ...t, key: 'm3', ethWei: eth('0.05').toString() }], ctx); feedTexts.push(mixed);
  check('batch with a team buy: counted apart in the title and the totals, never added to "Bought"', mixed.startsWith('🟢 <b>2 $LEEWAY buys</b> · 🔥 1 team buy &amp; burn') && mixed.includes('💸 Bought: <b>0.15 ETH</b> (~$300) (without the team buy &amp; burn)') && mixed.includes('🔥 Team buy &amp; burn: 0.0138 ETH, from the deployer wallet. Not organic demand.') && htmlOk(mixed), mixed);
  const onlyTeam = formatBatch([{ ...t, key: 'o1', team: true, trader: DEPLOYER }, { ...t, key: 'o2', team: true, trader: DEPLOYER }], ctx);
  check('batch of team buys only: no organic "Bought" line at all', onlyTeam.startsWith('🔥 <b>2 team buy &amp; burn</b>') && !/Bought:/.test(onlyTeam));
  const withSells = formatBatch([{ ...t, key: 's1' }, { ...t, key: 's2', side: 'sell' }, { ...t, key: 's3', side: 'sell' }], ctx);
  check('batch with sells: "1 $LEEWAY buy · 🔴 2 sells", sold total apart', withSells.startsWith('🟢 <b>1 $LEEWAY buy</b> · 🔴 2 sells') && /Sold for: <b>0\.5 ETH<\/b>/.test(withSells), withSells);
  check('every message is valid Telegram HTML (b, i, code, a to Blockscout / GeckoTerminal only)', [m, noUsd, teamMsg, sellMsg, late, bm].every(htmlOk));
  check('the chart link is the GeckoTerminal page of the pool', m.includes(`<a href="${CHART_URL}">Chart</a>`) && CHART_URL.endsWith(POOL_ID));
}

/* ---------- 4. the feed: start, buys, sells, min size, team, routes ---------- */
{
  const chain = makeChain(); const { feed, sent } = mkFeed(chain);
  await feed.tick();
  check('first start: cursor at head − confirmations, nothing older posted', feed.state().cursor === chain.head - 2 && sent.length === 0 && /starting at block/.test(logs.join('\n')));
  const h = chain.head;
  chain.swap({ block: h + 1, eth: -eth('0.05'), lw: tok(5_000_000), from: addr(0xa1) });
  chain.swap({ block: h + 2, eth: -eth('0.0009'), lw: tok(90_000), from: addr(0xa2) }); // under the minimum
  chain.swap({ block: h + 3, eth: -eth('0.001'), lw: tok(100_000), from: addr(0xa3) }); // exactly the minimum
  chain.swap({ block: h + 4, eth: eth('0.2'), lw: -tok(20_000_000), from: addr(0xa4) }); // a sell
  chain.swap({ block: h + 5, eth: -eth('0.03'), lw: tok(3_000_000), from: addr(0xa5), transfers: [] }); // a route
  chain.swap({ block: h + 6, eth: -eth('0.0145'), lw: tok(1_450_000), from: DEPLOYER }); // team buy & burn
  chain.swap({ block: h + 7, eth: -eth('0.07'), lw: tok(7_000_000), from: addr(0xa7), poolId: `0x${'1'.repeat(64)}` }); // another pool
  chain.head = h + 9; // block h+7 has 2 confirmations
  const r = await feed.tick();
  const texts = sent.map((s) => s.text).join('\n----\n');
  check('buys over the minimum are posted (0.05 and exactly 0.001), each to the configured chat', sent.length === 3 && sent.every((s) => s.chat === CHAT) && /0\.05 ETH/.test(texts) && /0\.001 ETH/.test(texts), texts);
  check('a buy under the minimum (0.0009 ETH) is not posted', !/0\.0009/.test(texts));
  check('sells are ignored by default', !/sell/i.test(texts));
  check('a route (LEEWAY never reached an address) is not posted', !/0\.03 ETH/.test(texts));
  check('another pool\'s Swap is never read as ours', !/0\.07 ETH/.test(texts));
  check('the deployer\'s buy is posted with the team label', /buy &amp; burn \(team\)[\s\S]*0\.0145 ETH/.test(texts) && sent.filter((s) => /team/.test(s.text)).length === 1);
  check('the RPC was asked only for this pool on the v4 PoolManager', chain.ranges.length === 1 && r.queued === 3);
  const reply = await feed.buysReply(CHAT); feedTexts.push(reply);
  check('/buys: the last buys, newest first, the team one marked', /Latest \$LEEWAY buys/.test(reply) && reply.indexOf('0.001 ETH') < reply.indexOf('0.05 ETH') && /buy &amp; burn \(team\)/.test(reply) && htmlOk(reply), reply);
  check('/buys in a chat that is not configured → null (the command does not exist there)', (await feed.buysReply(OTHER)) === null);

  const s2 = makeChain(); const { feed: f2, sent: sent2 } = mkFeed(s2, { PROBOT_BUY_SELLS: '1', PROBOT_BUY_TEAM: 'hide', PROBOT_BUY_MIN_ETH: '0.01' });
  await f2.tick(); const h2 = s2.head;
  s2.swap({ block: h2 + 1, eth: eth('0.2'), lw: -tok(20_000_000), from: addr(0xb4) });
  s2.swap({ block: h2 + 2, eth: -eth('0.0145'), lw: tok(1_450_000), from: DEPLOYER });
  s2.swap({ block: h2 + 3, eth: -eth('0.005'), lw: tok(500_000), from: addr(0xb5) });
  s2.head = h2 + 10; await f2.tick();
  check('PROBOT_BUY_SELLS=1 posts sells; PROBOT_BUY_TEAM=hide leaves the team buy out; PROBOT_BUY_MIN_ETH=0.01 applies', sent2.length === 1 && /🔴 <b>\$LEEWAY sell<\/b>/.test(sent2[0].text) && !(await f2.buysReply(CHAT)).includes('0.0145'), sent2.map((x) => x.text).join(' | '));
  feedTexts.push(...sent2.map((x) => x.text));
}

/* ---------- 5. confirmations and reorgs ---------- */
{
  const chain = makeChain(); const { feed, sent } = mkFeed(chain, { PROBOT_BUY_CONFIRMATIONS: '3' });
  await feed.tick(); const h = chain.head;
  chain.swap({ block: h + 1, eth: -eth('0.02'), lw: tok(2_000_000), from: addr(0xc1) });
  chain.head = h + 3; await feed.tick(); // block h+1 has 2 confirmations only
  check('a block with fewer confirmations than configured is not read yet', sent.length === 0 && feed.state().cursor === h);
  chain.head = h + 4; await feed.tick();
  check('…and is posted once it has them (exactly once)', sent.length === 1 && /0\.02 ETH/.test(sent[0].text));
  chain.head = h + 30; await feed.tick(); await feed.tick();
  check('no repeat on later rounds', sent.length === 1);
  // a removed log (reorged out, as some RPCs report it) is ignored
  chain.swap({ block: h + 31, eth: -eth('0.04'), lw: tok(4_000_000), from: addr(0xc2), removed: true });
  chain.head = h + 40; await feed.tick();
  check('a log marked removed is ignored', sent.length === 1);
  // a reorg deeper than the confirmations: the cursor block's hash changes → re-read the last 50 blocks, no duplicates
  const cur = feed.state().cursor;
  chain.swap({ block: cur - 5, eth: -eth('0.06'), lw: tok(6_000_000), from: addr(0xc3) }); // a tx that only exists on the new branch
  chain.salt[cur] = 'bb';
  chain.head = cur + 3 + 2; await feed.tick();
  check('reorg below the cursor: detected, the range re-read, the new-branch buy posted once, the old one not repeated', sent.length === 2 && /0\.06 ETH/.test(sent[1].text) && /reorg/.test(logs.join('\n')), sent.map((s) => s.text.split('\n')[2]).join(' | '));
}

/* ---------- 6. cursor and restart: no replay, no skip; the queue survives ---------- */
{
  const stateFile = path.join(tmp, 'restart', 'buys.json');
  const chain = makeChain();
  const a = mkFeed(chain, {}, { stateFile });
  await a.feed.tick(); const h = chain.head;
  chain.swap({ block: h + 1, eth: -eth('0.011'), lw: tok(1_100_000), from: addr(0xd1) });
  chain.head = h + 5; await a.feed.tick();
  check('state file: cursor saved after the range', JSON.parse(fs.readFileSync(stateFile, 'utf8')).cursor === h + 3 && a.sent.length === 1);
  // the bot is down while two buys happen
  chain.swap({ block: h + 4, eth: -eth('0.012'), lw: tok(1_200_000), from: addr(0xd2) });
  chain.swap({ block: h + 50, eth: -eth('0.013'), lw: tok(1_300_000), from: addr(0xd3) });
  chain.head = h + 60;
  const b = mkFeed(chain, {}, { stateFile });
  await b.feed.tick();
  const t = b.sent.map((s) => s.text).join('\n');
  check('restart: resumes at the saved cursor: the buys made while down are posted (no skip), the old one is not (no replay)', b.sent.length === 2 && /0\.012 ETH/.test(t) && /0\.013 ETH/.test(t) && !/0\.011 ETH/.test(t), t);
  check('restart: /buys still lists the buys seen before the restart', /0\.011 ETH/.test(await b.feed.buysReply(CHAT)));
  // Telegram fails: the post stays queued in the state file and goes out after the next restart
  chain.swap({ block: h + 61, eth: -eth('0.014'), lw: tok(1_400_000), from: addr(0xd4) });
  chain.head = h + 70;
  const failing = mkFeed(chain, {}, { stateFile, send: async () => { throw new Error('telegram sendMessage: Too Many Requests'); } });
  await failing.feed.tick();
  check('a failed post stays queued in the state file (cursor moved on)', JSON.parse(fs.readFileSync(stateFile, 'utf8')).pending.length === 1 && /post to a buy chat failed/.test(logs.join('\n')));
  const c = mkFeed(chain, {}, { stateFile });
  await c.feed.tick();
  check('…and is posted after the restart, once', c.sent.length === 1 && /0\.014 ETH/.test(c.sent[0].text) && JSON.parse(fs.readFileSync(stateFile, 'utf8')).pending.length === 0);
  // a post that cannot go out for an hour is dropped, and logged
  chain.swap({ block: h + 71, eth: -eth('0.015'), lw: tok(1_500_000), from: addr(0xd5) });
  chain.head = h + 80;
  const d = mkFeed(chain, {}, { stateFile, canPost: () => false });
  await d.feed.tick(); clock += 61 * 60_000; await d.feed.tick();
  check('a queued post older than an hour is dropped (logged), never posted late without end', d.sent.length === 0 && JSON.parse(fs.readFileSync(stateFile, 'utf8')).pending.length === 0 && /dropped 1 buy post/.test(logs.join('\n')));
  // a long pause: buys found more than PROBOT_BUY_MAX_AGE_MIN (60) after they happened are listed in /buys, not posted
  const g = mkFeed(chain, {}, { stateFile }); await g.feed.tick();
  const hb = chain.head;
  chain.swap({ block: hb + 1, eth: -eth('0.016'), lw: tok(1_600_000), from: addr(0xd6) });
  chain.head = hb + 1 + 40_000; // the feed reads that block 4,000 s (66 min) after it was made
  for (let i = 0; i < 6; i++) await g.feed.tick();
  check('catching up after a long pause: a buy older than 60 min is not posted, but /buys lists it (logged)', g.sent.length === 0 && /0\.016 ETH/.test(await g.feed.buysReply(CHAT)) && /older than 60 min/.test(logs.join('\n')));
  // a corrupt state file: start fresh at the head instead of crashing
  fs.writeFileSync(stateFile, '{not json');
  const e = mkFeed(chain, {}, { stateFile }); await e.feed.tick();
  check('a corrupt state file → start fresh at the chain head (logged), no crash', e.feed.state().cursor === chain.head - 2 && /state unreadable/.test(logs.join('\n')));
}

/* ---------- 7. capped log ranges, dead RPC, back-off ---------- */
{
  const chain = makeChain(); const { feed, sent } = mkFeed(chain, { PROBOT_BUY_MAX_RANGE: '1000' });
  await feed.tick(); const h = chain.head;
  chain.swap({ block: h + 2500, eth: -eth('0.02'), lw: tok(2_000_000), from: addr(0xe1) });
  chain.head = h + 3000;
  const r1 = await feed.tick();
  check('ranges are capped (1,000 blocks a call) and the feed catches up quickly (next round in 1 s)', chain.ranges.at(-1)[1] - chain.ranges.at(-1)[0] + 1 === 1000 && r1.behind === true && feed.nextDelay(r1) === 1000);
  for (let i = 0; i < 5; i++) await feed.tick();
  check('…until the head: every block read exactly once, the buy posted', sent.length === 1 && chain.ranges.every(([a, b]) => b - a + 1 <= 1000) && chain.ranges.slice(1).every(([a], i) => a === chain.ranges[i][1] + 1));
  chain.maxRange = 300; chain.head += 5000;
  await feed.tick(); await feed.tick(); await feed.tick();
  check('an RPC that refuses the range → the range is halved until it fits', feed.config.maxRange <= 300 && /eth_getLogs refused/.test(logs.join('\n')));

  const dead = makeChain(); const tg = makeTg(); const lg = [];
  let bot = null;
  const df = createBuyFeed({ cfg: parseBuyConfig({ PROBOT_BUY_CHATS: CHAT }), now, log: (m) => lg.push(m), rpcFetch: dead.fetch, rpcUrl: 'https://rpc.test', fetchImpl: priceFetch, send: (c, t) => bot.post(c, t) });
  const front = createPublicCommands({ sources: { crewLaunched: () => false, burns: async () => null, round: () => null, release: async () => null, guard: () => ({}) }, now, buys: df });
  bot = createProBot({ token: BOT_TOKEN, front, fetchImpl: tg.fetch, now, log: (m) => lg.push(m), username: 'LeewayProBot' });
  await df.tick(); const cur0 = df.state().cursor;
  dead.fail = 'throw';
  const delays = [];
  for (let i = 0; i < 6; i++) { const r = await df.tick(); delays.push(df.nextDelay(r)); clock += 1000; }
  check('dead RPC: no throw, the cursor stays, back-off doubles up to 5 minutes', df.state().cursor === cur0 && delays[0] === 15_000 && delays[1] === 30_000 && delays[5] === 300_000 && df.stats.rpcErrors === 6, delays.join(','));
  check('dead RPC: logged once per 5 minutes, not every round', lg.filter((l) => /chain read failed/.test(l)).length === 1);
  const help = await bot.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 77, type: 'private' }, from: { id: 77 }, text: '/help' } });
  check('dead RPC: the bot keeps answering commands', /Leeway bot/.test(help));
  dead.fail = '502'; await df.tick();
  check('an HTTP 502 from the RPC is a failure too (no crash)', df.stats.rpcErrors === 7);
  dead.fail = false; const h2 = dead.head; dead.swap({ block: h2 + 1, eth: -eth('0.02'), lw: tok(2_000_000), from: addr(0xe2) }); dead.head = h2 + 5;
  clock += 400_000; tg.clear();
  bot.pollHealthy = () => true;
  await df.tick();
  check('RPC back: reads resume where they stopped, the buy is posted to the configured chat (via the bot)', tg.sent().length === 1 && tg.sent()[0].chat_id === CHAT && /0\.02 ETH/.test(tg.sent()[0].text) && /work again/.test(lg.join('\n')));
  check('posts use HTML and no link preview', tg.sent()[0].parse_mode === 'HTML' && tg.sent()[0].link_preview_options?.is_disabled === true);
  check('logs never contain the bot token', lg.every((l) => !l.includes(BOT_TOKEN.split(':')[1])));
  price.mode = 'down';
}

/* ---------- 8. batching ---------- */
{
  price.mode = 'ok';
  {
    // default: every buy is its own message; above the minute's limit the rest wait, never merged
    const ch = makeChain(); const d = mkFeed(ch, { PROBOT_BUY_BATCH_PER_MIN: '4' });
    await d.feed.tick(); const h0 = ch.head;
    for (let i = 0; i < 6; i++) ch.swap({ block: h0 + 1 + i, eth: -eth(`0.0${i + 1}`), lw: tok(1_000_000 * (i + 1)), from: addr(0xe0 + i) });
    ch.head = h0 + 10; await d.feed.tick();
    check('default: 6 buys at once with a limit of 4 a minute → 4 single posts, oldest first, 2 waiting', d.sent.length === 4 && d.sent.every((s, i) => s.text.startsWith('🟢 <b>$LEEWAY buy</b>') && s.text.includes(`💸 Spent: <b>0.0${i + 1} ETH</b>`)) && d.feed.state().pending.length === 2, d.sent.map((s) => s.text.split('\n')[0]).join(' | '));
    clock += 61_000; await d.feed.tick();
    check('…and the 2 go out one by one the next minute (6 posts, no batch)', d.sent.length === 6 && /0\.05 ETH/.test(d.sent[4].text) && /0\.06 ETH/.test(d.sent[5].text) && !d.sent.some((s) => /\$LEEWAY buys/.test(s.text)) && d.feed.state().pending.length === 0);
    feedTexts.push(...d.sent.map((s) => s.text));
  }
  const chain = makeChain(); const { feed, sent } = mkFeed(chain, { PROBOT_BUY_BATCH_PER_MIN: '4', PROBOT_BUY_BATCH: '1' });
  await feed.tick(); const h = chain.head;
  for (let i = 0; i < 6; i++) chain.swap({ block: h + 1 + i, eth: -eth(`0.0${i + 1}`), lw: tok(1_000_000 * (i + 1)), from: addr(0xf0 + i) });
  chain.head = h + 10; await feed.tick();
  check('6 buys at once with a limit of 4 a minute → one batched message listing all 6', sent.length === 1 && /6 \$LEEWAY buys/.test(sent[0].text) && (sent[0].text.match(/^🟢 <b>0\.0/gm) || []).length === 6 && (sent[0].text.match(/^↳ <a /gm) || []).length === 6, sent.map((s) => s.text).join(' | '));
  clock += 5_000;
  chain.swap({ block: h + 11, eth: -eth('0.07'), lw: tok(7_000_000), from: addr(0xf7) });
  chain.swap({ block: h + 12, eth: -eth('0.08'), lw: tok(8_000_000), from: addr(0xf8) });
  chain.head = h + 20; await feed.tick();
  check('2 more in the same minute (1 + 2 ≤ 4) → one message each', sent.length === 3 && /0\.07 ETH/.test(sent[1].text) && /0\.08 ETH/.test(sent[2].text));
  clock += 5_000;
  chain.swap({ block: h + 21, eth: -eth('0.09'), lw: tok(9_000_000), from: addr(0xf9) });
  chain.swap({ block: h + 22, eth: -eth('0.1'), lw: tok(10_000_000), from: addr(0xfa) });
  chain.head = h + 30; await feed.tick();
  check('3 used + 2 waiting > 4 → the two go out together as one message', sent.length === 4 && /2 \$LEEWAY buys/.test(sent[3].text));
  clock += 5_000;
  chain.swap({ block: h + 31, eth: -eth('0.11'), lw: tok(11_000_000), from: addr(0xfb) });
  chain.head = h + 40; await feed.tick();
  check('the minute is full (4 sent) → the next buy waits…', sent.length === 4 && feed.state().pending.length === 1);
  clock += 61_000; await feed.tick();
  check('…and goes out when the minute has passed', sent.length === 5 && /0\.11 ETH/.test(sent[4].text));
  feedTexts.push(...sent.map((s) => s.text));
  const two = makeChain(); const m2 = mkFeed(two, { PROBOT_BUY_CHATS: `${CHAT},${CHAT2}` });
  await m2.feed.tick(); two.swap({ block: two.head + 1, eth: -eth('0.02'), lw: tok(2_000_000), from: addr(0x1) }); two.head += 5; await m2.feed.tick();
  check('two configured chats → the same post in each, nowhere else', m2.sent.length === 2 && new Set(m2.sent.map((s) => s.chat)).size === 2 && m2.sent.every((s) => [CHAT, CHAT2].includes(s.chat)));
}

/* ---------- 9. the bot: /buys, /chatid, only configured chats, never a DM, feature off ---------- */
{
  const chain = makeChain(); const tg = makeTg(); const lg = [];
  let bot = null;
  const feed = createBuyFeed({ cfg: parseBuyConfig({ PROBOT_BUY_CHATS: CHAT }), now, log: (m) => lg.push(m), rpcFetch: chain.fetch, rpcUrl: 'https://rpc.test', fetchImpl: priceFetch, send: (c, t) => bot.post(c, t), canPost: () => bot.pollHealthy() });
  const sources = { crewLaunched: () => false, burns: async () => null, round: () => null, release: async () => null, guard: () => ({}) };
  bot = createProBot({ token: BOT_TOKEN, front: createPublicCommands({ sources, now, buys: feed }), fetchImpl: tg.fetch, now, log: (m) => lg.push(m), username: 'LeewayProBot' });
  let uid = 100; let mid = 100;
  const msg = (chat, from, text, extra = {}) => bot.handleUpdate({ update_id: ++uid, message: { message_id: ++mid, chat, from: { id: from }, text, date: Math.floor(clock / 1000), ...extra } });
  const grp = (id) => ({ id: Number(id), type: 'supergroup' });

  await feed.tick(); const h = chain.head;
  for (let i = 0; i < 7; i++) chain.swap({ block: h + 1 + i, eth: -eth(`0.00${i + 2}`), lw: tok(200_000 * (i + 1)), from: addr(0x700 + i) });
  chain.head = h + 20;
  tg.clear(); await feed.tick();
  check('no post before the bot has polled Telegram successfully (it may not hold the token)', tg.sent().length === 0 && feed.state().pending.length === 7);
  await bot.pollOnce({ timeout: 0 }); await feed.tick();
  check('after a successful poll the waiting buys go out, to the configured chat only', tg.sent().length >= 1 && tg.sent().every((m) => m.chat_id === CHAT));
  tg.fail = 'conflict'; try { await bot.pollOnce({ timeout: 0 }); } catch { /* 409 */ } tg.fail = null;
  check('409 Conflict (another process polls the token) → posting pauses', bot.pollHealthy() === false);

  tg.clear();
  const b5 = await msg(grp(CHAT), 501, '/buys');
  check('/buys in the configured group → the last 5 buys (of 7), newest first, as a reply', /Latest \$LEEWAY buys/.test(b5) && (b5.match(/^🟢 0\.00/gm) || []).length === 5 && b5.indexOf('0.008 ETH') < b5.indexOf('0.004 ETH') && !/0\.003 ETH|0\.002 ETH/.test(b5) && tg.sent()[0].reply_parameters?.message_id === mid, b5);
  feedTexts.push(b5);
  check('/buys@LeewayProBot works too; /buys@OtherBot is ignored', /Latest/.test(await msg(grp(CHAT), 502, '/buys@LeewayProBot').then((x) => x || (clock += 31_000, msg(grp(CHAT), 502, '/buys@LeewayProBot')))) && (await msg(grp(CHAT), 503, '/buys@OtherBot')) === null);
  tg.clear();
  check('/buys in a group that is not configured → silence', (await msg(grp(OTHER), 504, '/buys')) === null && tg.sent().length === 0);
  const priv = await msg({ id: 505, type: 'private' }, 505, '/buys');
  check('/buys in a private chat → the usual "I don\'t know that command" (no buy data in DMs)', /don't know that command/.test(priv) && !/LEEWAY buy/.test(priv));

  tg.clear(); tg.member = 'administrator';
  const cid = await msg(grp(OTHER), 601, '/chatid');
  check('/chatid by a group admin → the chat id (for PROBOT_BUY_CHATS), feed off here', cid.includes(`<code>${OTHER}</code>`) && /off in this chat/.test(cid) && tg.calls.some((c) => c.method === 'getChatMember' && c.body.user_id === 601));
  tg.member = 'creator'; clock += 31_000;
  check('/chatid by the group creator in the configured chat → id, feed on', /on in this chat/.test(await msg(grp(CHAT), 602, '/chatid')));
  tg.member = 'member'; tg.clear(); clock += 31_000;
  check('/chatid by an ordinary member → silence', (await msg(grp(OTHER), 603, '/chatid')) === null && tg.sent().length === 0);
  tg.memberFail = true; clock += 31_000;
  check('/chatid when the admin check fails → silence (an error never counts as admin)', (await msg(grp(OTHER), 604, '/chatid')) === null && tg.sent().length === 0);
  tg.memberFail = false; clock += 31_000;
  const anon = await bot.handleUpdate({ update_id: ++uid, message: { message_id: ++mid, chat: grp(OTHER), from: { id: 1087968824, is_bot: true, username: 'GroupAnonymousBot' }, sender_chat: { id: OTHER, type: 'supergroup' }, text: '/chatid', date: Math.floor(clock / 1000) } });
  check('/chatid by an anonymous admin (posting as the group) → the id', anon && anon.includes(`<code>${OTHER}</code>`));
  check('/chatid in a private chat → "I don\'t know that command"', /don't know that command/.test(await msg({ id: 606, type: 'private' }, 606, '/chatid')));

  let refused = 0;
  for (const target of [OTHER, 606, '606', CHAT2]) { try { await bot.post(target, 'x'); } catch { refused++; } }
  check('bot.post refuses every chat that is not configured, and every user id (never a DM)', refused === 4);
  const src = fs.readFileSync(path.join(HERE, '..', 'bot.mjs'), 'utf8');
  check('bot.mjs keeps exactly one sendMessage call site (replies and the buy feed share it)', (src.match(/'sendMessage'/g) || []).length === 1);
  check('the feed module itself never calls Telegram (it only gets a send function)', !/api\.telegram\.org|sendMessage|getUpdates/.test(fs.readFileSync(path.join(HERE, '..', 'buys.mjs'), 'utf8')));

  // feature off: no feed → no /buys anywhere, no chain reads for it; /chatid still answers admins (to set it up)
  const tg2 = makeTg(); const offChain = makeChain();
  const offBot = createProBot({ token: BOT_TOKEN, front: createPublicCommands({ sources, now }), fetchImpl: tg2.fetch, now, log: () => {}, username: 'LeewayProBot' });
  const offMsg = (chat, from, text) => offBot.handleUpdate({ update_id: ++uid, message: { message_id: ++mid, chat, from: { id: from }, text, date: Math.floor(clock / 1000) } });
  check('feature off: /buys in any group → silence; no buy feed, no chain calls', (await offMsg(grp(CHAT), 701, '/buys')) === null && offBot.buys === null && offChain.calls.length === 0 && tg2.sent().length === 0);
  tg2.member = 'administrator';
  check('feature off: /chatid still gives an admin the id, and says the feed is off', /off in this chat/.test(await offMsg(grp(CHAT), 702, '/chatid')));
  let offRefused = false; try { await offBot.post(CHAT, 'x'); } catch { offRefused = true; }
  check('feature off: bot.post refuses everything', offRefused);
}

/* ---------- 10. the same feed in the Crew Pass service (it shares the front door) ---------- */
{
  const { createCrewBot } = await import('../../crew/bot.mjs');
  const { HERE: CREW_HERE, makeExclusions, normalizeCrewConfig } = await import('../../crew/lib/config.mjs');
  const { openStore } = await import('../../crew/lib/store.mjs');
  const exclFile = path.join(tmp, 'excluded.json'); fs.writeFileSync(exclFile, JSON.stringify({ addresses: [] }));
  const RAW = JSON.parse(fs.readFileSync(path.join(CREW_HERE, 'config.json'), 'utf8'));
  const cfg = normalizeCrewConfig({ ...RAW, exclusionsFile: exclFile }, CREW_HERE, {});
  const store = openStore(':memory:', { cfg, now });
  const chain = makeChain(); const ctg = makeTg();
  const feed = createBuyFeed({ cfg: parseBuyConfig({ PROBOT_BUY_CHATS: CHAT }), now, log: () => {}, rpcFetch: chain.fetch, rpcUrl: 'https://rpc.test', fetchImpl: priceFetch, send: async () => {} });
  const sources = { crewLaunched: () => false, burns: async () => null, round: () => null, release: async () => null, guard: () => ({}) };
  const front = createPublicCommands({ sources, now, buys: feed });
  const crew = createCrewBot({ token: BOT_TOKEN, store, cfg, linker: { issueCode: () => ({ url: 'https://leeway.icu/crew/join.html#c=T' }) }, holding: {}, exclusions: makeExclusions(cfg), now, log: () => {}, fetchImpl: ctg.fetch, front });
  check('crew/server.mjs builds the same feed from the same env and hands it to the front door', /createBuyFeedFromEnv/.test(fs.readFileSync(path.join(HERE, '..', '..', 'crew', 'server.mjs'), 'utf8')) && /buys\.run\(/.test(fs.readFileSync(path.join(HERE, '..', '..', 'crew', 'server.mjs'), 'utf8')) && front.buys === feed);
  const g = await crew.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: Number(CHAT), type: 'supergroup' }, from: { id: 9 }, text: '/burns', date: Math.floor(clock / 1000) } });
  check('Crew Pass bot routes groups to the front door (crew/launch-ready): /burns in the group answers', typeof g === 'string' && g.length > 0, g);
  clock += 31_000;
  const cb = await crew.handleUpdate({ update_id: 2, message: { message_id: 2, chat: { id: Number(CHAT), type: 'supergroup' }, from: { id: 10 }, text: '/buys', date: Math.floor(clock / 1000) } });
  check('Crew Pass bot (groups through the front door): /buys in the configured group answers from the same feed', /Latest \$LEEWAY buys/.test(cb || ''), cb);
  const co = await crew.handleUpdate({ update_id: 3, message: { message_id: 3, chat: { id: OTHER, type: 'supergroup' }, from: { id: 11 }, text: '/buys', date: Math.floor(clock / 1000) } });
  check('Crew Pass bot: /buys in another group → silence', co === null);
  // the bare "ca" in a group, exactly as the bot-only service: the contract in a code block, as a reply; one per 30 s with /ca
  ctg.clear();
  const ca = await crew.handleUpdate({ update_id: 4, message: { message_id: 4, chat: { id: Number(CHAT), type: 'supergroup' }, from: { id: 12 }, text: 'CA', date: Math.floor(clock / 1000) } });
  check('Crew Pass bot: a group message that is exactly "ca" (any case) → the contract address as a reply', (ca || '').includes(`<code>${TOKEN}</code>`) && ctg.sent().length === 1 && ctg.sent()[0].reply_parameters?.message_id === 4 && String(ctg.sent()[0].chat_id) === CHAT, ca);
  const ca2 = await crew.handleUpdate({ update_id: 5, message: { message_id: 5, chat: { id: Number(CHAT), type: 'supergroup' }, from: { id: 13 }, text: '/contract', date: Math.floor(clock / 1000) } });
  check('Crew Pass bot: /contract right after "ca" in the same group → silence (one shared 30 s group limit, as in probot)', ca2 === null);
  const caMore = await crew.handleUpdate({ update_id: 6, message: { message_id: 6, chat: { id: OTHER, type: 'supergroup' }, from: { id: 14 }, text: 'ca please', date: Math.floor(clock / 1000) } });
  check('Crew Pass bot: "ca please" in a group is chatter → silence', caMore === null);
  clock += 31_000;
  const caCmd = await crew.handleUpdate({ update_id: 7, message: { message_id: 7, chat: { id: OTHER, type: 'supergroup' }, from: { id: 15 }, text: '/ca@LeewayProBot', date: Math.floor(clock / 1000) } });
  check('Crew Pass bot: /ca@LeewayProBot in a group → the contract address', (caCmd || '').includes(TOKEN));
  // in a private chat too (the bot-only service answers "ca" and /ca there as well)
  const pca = await crew.handleUpdate({ update_id: 8, message: { message_id: 8, chat: { id: 16, type: 'private' }, from: { id: 16 }, text: 'ca', date: Math.floor(clock / 1000) } });
  const pcmd = await crew.handleUpdate({ update_id: 9, message: { message_id: 9, chat: { id: 17, type: 'private' }, from: { id: 17 }, text: '/contract', date: Math.floor(clock / 1000) } });
  check('Crew Pass bot: "ca" and /contract in a private chat → the contract address', (pca || '').includes(`<code>${TOKEN}</code>`) && (pcmd || '').includes(`<code>${TOKEN}</code>`), pca);
  // /chatid: group admins only, through the same front door
  ctg.member = 'administrator'; clock += 31_000;
  const cid = await crew.handleUpdate({ update_id: 10, message: { message_id: 10, chat: { id: Number(CHAT), type: 'supergroup' }, from: { id: 18 }, text: '/chatid', date: Math.floor(clock / 1000) } });
  check('Crew Pass bot: /chatid by a group admin → the chat id, feed on here', (cid || '').includes(`<code>${CHAT}</code>`) && /on in this chat/.test(cid));
  ctg.member = 'member'; clock += 31_000;
  check('Crew Pass bot: /chatid by an ordinary member → silence', (await crew.handleUpdate({ update_id: 11, message: { message_id: 11, chat: { id: Number(CHAT), type: 'supergroup' }, from: { id: 19 }, text: '/chatid', date: Math.floor(clock / 1000) } })) === null);
  const anonC = await crew.handleUpdate({ update_id: 12, message: { message_id: 12, chat: { id: OTHER, type: 'supergroup' }, from: { id: 1087968824, is_bot: true, username: 'GroupAnonymousBot' }, sender_chat: { id: OTHER, type: 'supergroup' }, text: '/chatid', date: Math.floor(clock / 1000) } });
  check('Crew Pass bot: /chatid by an anonymous admin (posting as the group) → the id', (anonC || '').includes(`<code>${OTHER}</code>`));
  // the feed's canPost in crew/server.mjs is the Crew bot's polling health, as probot's
  check('Crew Pass bot: pollHealthy false before the first poll (it may not hold the token)', crew.pollHealthy() === false);
  await crew.pollOnce({ timeout: 0 });
  check('Crew Pass bot: pollHealthy true after a successful poll', crew.pollHealthy() === true);
  ctg.fail = 'conflict'; try { await crew.pollOnce({ timeout: 0 }); } catch { /* 409 */ } ctg.fail = null;
  check('Crew Pass bot: 409 Conflict (another poller on the token) → pollHealthy false, the feed pauses', crew.pollHealthy() === false);
  clock += 2 * 60_000 + 1000; await crew.pollOnce({ timeout: 0 });
  check('Crew Pass bot: two minutes after the last 409, a working poll → healthy again', crew.pollHealthy() === true);
  const serverSrc = fs.readFileSync(path.join(HERE, '..', '..', 'crew', 'server.mjs'), 'utf8');
  check('crew/server.mjs gives the feed the Crew bot\'s polling health as canPost', /canPost: \(\) => !!bot && bot\.pollHealthy\(\)/.test(serverSrc));
}

/* ---------- 12. animations: sendAnimation, file_id cache, fallbacks, burn variant, caption length ---------- */
function makeTgA() {
  const tg = { calls: [], fail: null, n: 0 };
  tg.fetch = async (url, init = {}) => {
    const method = url.split('/').pop();
    const multipart = init.body instanceof FormData;
    let body; let file = null;
    if (multipart) {
      body = Object.fromEntries([...init.body.entries()].filter(([, v]) => typeof v === 'string'));
      const f = init.body.get('animation'); if (f && typeof f !== 'string') file = { name: f.name, size: f.size, type: f.type };
    } else body = JSON.parse(init.body || '{}');
    tg.calls.push({ method, body, file, multipart });
    const err = (status, description) => ({ status, json: async () => ({ ok: false, description }) });
    if (tg.fail === '429' && /^send/.test(method)) return err(429, 'Too Many Requests: retry after 7');
    if (method === 'sendAnimation') {
      if (tg.fail === 'anim') return err(400, 'Bad Request: not enough rights to send animations to the chat');
      if (tg.fail === 'badid' && !file) return err(400, 'Bad Request: wrong file identifier/HTTP URL specified');
      const id = file ? `FILE_${file.name}_${++tg.n}` : body.animation;
      return { status: 200, json: async () => ({ ok: true, result: { message_id: 5, animation: { file_id: id, file_unique_id: 'u' } } }) };
    }
    const result = method === 'getMe' ? { id: 7123456789, is_bot: true, username: 'LeewayProBot' } : method === 'getUpdates' ? [] : { message_id: 1 };
    return { status: 200, json: async () => ({ ok: true, result }) };
  };
  tg.of = (m) => tg.calls.filter((c) => c.method === m);
  tg.clear = () => { tg.calls.length = 0; };
  return tg;
}
const sourcesA = { crewLaunched: () => false, burns: async () => null, round: () => null, release: async () => null, guard: () => ({}) };
function mkBotFeed(chain, env = {}, { tg = makeTgA(), cacheFile = null, stateFile = null } = {}) {
  let bot = null; const lg = [];
  const feed = createBuyFeed({ cfg: parseBuyConfig({ PROBOT_BUY_CHATS: CHAT, ...env }), now, log: (m) => lg.push(m), rpcFetch: chain.fetch, rpcUrl: 'https://rpc.test', fetchImpl: priceFetch, send: (c, t, o) => bot.post(c, t, o), canPost: () => true, stateFile });
  bot = createProBot({ token: BOT_TOKEN, front: createPublicCommands({ sources: sourcesA, now, buys: feed }), fetchImpl: tg.fetch, now, log: (m) => lg.push(m), username: 'LeewayProBot', animationCacheFile: cacheFile });
  return { feed, bot, tg, lg };
}
{
  price.mode = 'ok';
  const cacheFile = path.join(tmp, 'anim', 'buys-media.json');
  const chain = makeChain(); const { feed, tg, lg } = mkBotFeed(chain, {}, { cacheFile });
  await feed.tick(); const h = chain.head;
  chain.swap({ block: h + 1, eth: -eth('0.05'), lw: tok(5_000_000), from: addr(0x9a1) });
  chain.head = h + 5; clock += 1000; await feed.tick();
  const up = tg.of('sendAnimation');
  check('first buy: sendAnimation as a multipart upload of buy.mp4, the HTML text as the caption, to the configured chat', up.length === 1 && up[0].multipart && up[0].file?.name === 'buy.mp4' && up[0].file.type === 'video/mp4' && up[0].file.size > 50_000 && up[0].body.chat_id === CHAT && up[0].body.parse_mode === 'HTML' && up[0].body.caption.startsWith('🟢 <b>$LEEWAY buy</b>') && tg.of('sendMessage').length === 0, JSON.stringify(up.map((c) => ({ ...c, body: { ...c.body, caption: undefined } }))));
  feedTexts.push(up[0].body.caption);
  const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  check('the file_id from the first upload is cached in the data dir (buys-media.json), with the file hash', saved.buy?.fileId === 'FILE_buy.mp4_1' && /^[0-9a-f]{64}$/.test(saved.buy.sha256));
  chain.swap({ block: h + 6, eth: -eth('0.02'), lw: tok(2_000_000), from: addr(0x9a2) });
  chain.head = h + 10; clock += 1000; await feed.tick();
  const re = tg.of('sendAnimation');
  check('the next buy reuses the cached file_id (JSON call, no second upload)', re.length === 2 && !re[1].multipart && re[1].body.animation === 'FILE_buy.mp4_1' && /0\.02 ETH/.test(re[1].body.caption) && tg.n === 1);
  // a restart: the cache file is read back, still no upload
  const c2 = makeChain(); const r2 = mkBotFeed(c2, {}, { cacheFile });
  await r2.feed.tick(); c2.swap({ block: c2.head + 1, eth: -eth('0.03'), lw: tok(3_000_000), from: addr(0x9a3) }); c2.head += 5; clock += 1000; await r2.feed.tick();
  check('after a restart the cached file_id is used (no upload)', r2.tg.of('sendAnimation').length === 1 && !r2.tg.of('sendAnimation')[0].multipart && r2.tg.of('sendAnimation')[0].body.animation === 'FILE_buy.mp4_1');
  // team buy-and-burn → the burn animation
  chain.swap({ block: h + 11, eth: -eth('0.0145'), lw: tok(1_450_000), from: DEPLOYER });
  chain.head = h + 15; clock += 1000; await feed.tick();
  const burn = tg.of('sendAnimation').at(-1);
  check('a team buy-and-burn goes out with burn.mp4 (the ember loop), its caption keeps the team label', burn.multipart && burn.file?.name === 'burn.mp4' && /buy &amp; burn \(team\)/.test(burn.body.caption) && JSON.parse(fs.readFileSync(cacheFile, 'utf8')).burn?.fileId === 'FILE_burn.mp4_2');
  check('animationFor: organic → buy, only team → burn, mixed → buy, sells only → none', animationFor([{ side: 'buy', team: false }]) === 'buy' && animationFor([{ side: 'buy', team: true }]) === 'burn' && animationFor([{ side: 'buy', team: true }, { side: 'buy', team: false }]) === 'buy' && animationFor([{ side: 'sell', team: false }]) === null);
  // sendAnimation refused (no media rights) → the text message, the buy is not lost
  tg.fail = 'anim'; tg.clear();
  chain.swap({ block: h + 16, eth: -eth('0.04'), lw: tok(4_000_000), from: addr(0x9a4) });
  chain.head = h + 20; clock += 1000; await feed.tick();
  check('sendAnimation fails → falls back to the text message (HTML, no preview), nothing queued', tg.of('sendAnimation').length === 1 && tg.of('sendMessage').length === 1 && /0\.04 ETH/.test(tg.of('sendMessage')[0].body.text) && tg.of('sendMessage')[0].body.parse_mode === 'HTML' && feed.state().pending.length === 0 && lg.some((l) => /posting text/.test(l)));
  // 429 → thrown (text would hit the same limit): stays queued, goes out later as an animation
  tg.fail = '429'; tg.clear();
  chain.swap({ block: h + 21, eth: -eth('0.06'), lw: tok(6_000_000), from: addr(0x9a5) });
  chain.head = h + 25; clock += 61_000; await feed.tick();
  check('a 429 is not "fixed" with text: the post stays queued', tg.of('sendMessage').length === 0 && feed.state().pending.length === 1);
  tg.fail = null; clock += 20_000; await feed.tick();
  check('…and goes out as the animation on the next round', tg.of('sendAnimation').filter((c) => /0\.06 ETH/.test(c.body.caption)).length === 2 && tg.of('sendMessage').length === 0 && feed.state().pending.length === 0);
  // a cached id Telegram refuses → uploaded again, cache replaced
  tg.fail = 'badid'; tg.clear();
  chain.swap({ block: h + 26, eth: -eth('0.07'), lw: tok(7_000_000), from: addr(0x9a6) });
  chain.head = h + 30; clock += 61_000; await feed.tick();
  const bad = tg.of('sendAnimation');
  check('a cached file_id Telegram refuses → one fresh upload, the new id cached', bad.length === 2 && !bad[0].multipart && bad[1].multipart && JSON.parse(fs.readFileSync(cacheFile, 'utf8')).buy.fileId === `FILE_buy.mp4_${tg.n}` && tg.of('sendMessage').length === 0);
  tg.fail = null;
  // caption length: a batch longer than 1024 visible characters goes out as text; a short batch as the animation
  const t0 = { side: 'buy', team: false, tx: `0x${'ab'.repeat(32)}`, block: 5, key: 'k', ethWei: eth('0.01').toString(), leewayWei: tok(1_000_000).toString(), trader: addr(0xbeef), sqrtPriceX96: SQRT_1E8.toString(), time: clock };
  const batch12 = formatBatch(Array.from({ length: 12 }, (_, i) => ({ ...t0, key: `b${i}` })), { now: clock });
  const big = `${batch12}\n${'<i>A long line of text.</i> '.repeat(30)}`;
  const small = formatTrade(t0, { now: clock });
  check('captionLength counts what Telegram counts (tags out, entities decoded): a 12-line batch fits as a caption although its HTML is longer than 1024', captionLength('<b>a &amp; b</b> <a href="https://x">link</a>') === 10 && captionLength(small) < CAPTION_MAX && captionLength(batch12) < CAPTION_MAX && batch12.length > CAPTION_MAX && captionLength(big) > CAPTION_MAX, `${captionLength(small)} ${captionLength(batch12)} ${batch12.length} ${captionLength(big)}`);
  tg.clear(); let r = null;
  r = await feed.isBuyChat(CHAT) && (await (async () => { const b = mkBotFeed(makeChain(), {}, { tg, cacheFile }); return b; })());
  await r.bot.post(CHAT, big, { animation: 'buy' });
  check('a caption over 1024 characters → the text message only (no sendAnimation call)', tg.of('sendAnimation').length === 0 && tg.of('sendMessage').length === 1 && tg.of('sendMessage')[0].body.text === big);
  tg.clear(); await r.bot.post(CHAT, small, { animation: 'buy' });
  check('a caption that fits → the animation', tg.of('sendAnimation').length === 1 && tg.of('sendMessage').length === 0);
  let refusedA = 0; for (const target of [OTHER, 606, CHAT2]) { try { await r.bot.post(target, small, { animation: 'buy' }); } catch { refusedA++; } }
  check('with an animation too, bot.post refuses every chat that is not configured (never a DM)', refusedA === 3 && tg.of('sendAnimation').length === 1);
  // PROBOT_BUY_GIF=0 → text only
  const off = makeChain(); const o2 = mkBotFeed(off, { PROBOT_BUY_GIF: '0' });
  await o2.feed.tick(); off.swap({ block: off.head + 1, eth: -eth('0.02'), lw: tok(2_000_000), from: addr(0x9b1) }); off.head += 5; clock += 1000; await o2.feed.tick();
  check('PROBOT_BUY_GIF=0 → plain text posts, no sendAnimation', o2.tg.of('sendAnimation').length === 0 && o2.tg.of('sendMessage').length === 1);
  check('animations.mjs holds the only sendAnimation call; bot.mjs still one sendMessage', (fs.readFileSync(path.join(HERE, '..', 'animations.mjs'), 'utf8').match(/'sendAnimation'/g) || []).length === 2 && !/'sendAnimation'/.test(fs.readFileSync(path.join(HERE, '..', 'bot.mjs'), 'utf8')));
  check('logs never contain the bot token', lg.every((l) => !l.includes(BOT_TOKEN.split(':')[1])));
}

/* ---------- 13. one-shot backfill (PROBOT_BUY_BACKFILL_MINUTES) ---------- */
{
  price.mode = 'ok';
  check('backfill off by default (0); bad values refused', parseBuyConfig({ PROBOT_BUY_CHATS: CHAT }).backfillMin === 0 && parseBuyConfig({ PROBOT_BUY_CHATS: CHAT, PROBOT_BUY_BACKFILL_MINUTES: 'lots' }).backfillMin === 0 && parseBuyConfig({ PROBOT_BUY_CHATS: CHAT, PROBOT_BUY_BACKFILL_MINUTES: '120' }).backfillMin === 120);
  // the chain makes 10 blocks a second: 120 minutes = 72,000 blocks
  const stateFile = path.join(tmp, 'backfill', 'buys.json');
  const chain = makeChain(); chain.head = 2_000_000;
  const a = mkFeed(chain, {}, { stateFile });
  // feature off: the live feed starts, nothing older is touched
  chain.swap({ block: chain.head - 30_000, eth: -eth('0.033'), lw: tok(3_300_000), from: addr(0xbf0) });
  await a.feed.tick();
  check('feature off: no backfill, nothing older posted, state.backfill stays null', a.sent.length === 0 && a.feed.state().backfill === null && a.feed.state().backfillQueue.length === 0);
  const h = chain.head; // the live feed's cursor is h − 2
  // buys before the live start: 3 h ago (outside 120 min), 100 min, 90 min, 30 min, 5 min ago; one under the minimum; one sell
  chain.swap({ block: h - 108_000, eth: -eth('0.09'), lw: tok(9_000_000), from: addr(0xbf1) });
  chain.swap({ block: h - 60_000, eth: -eth('0.011'), lw: tok(1_100_000), from: addr(0xbf2) });
  chain.swap({ block: h - 54_000, eth: -eth('0.0145'), lw: tok(1_450_000), from: DEPLOYER });
  chain.swap({ block: h - 18_000, eth: -eth('0.0005'), lw: tok(50_000), from: addr(0xbf4) });
  chain.swap({ block: h - 17_000, eth: eth('0.2'), lw: -tok(20_000_000), from: addr(0xbf5) });
  chain.swap({ block: h - 3000, eth: -eth('0.012'), lw: tok(1_200_000), from: addr(0xbf6) });
  // a live buy after the start, posted by the live feed before the backfill is switched on
  chain.swap({ block: h + 1, eth: -eth('0.013'), lw: tok(1_300_000), from: addr(0xbf7) });
  chain.head = h + 5; clock += 1000; await a.feed.tick();
  check('the live feed posted the new buy', a.sent.length === 1 && /0\.013 ETH/.test(a.sent[0].text));
  // the owner sets PROBOT_BUY_BACKFILL_MINUTES=120 and restarts
  const b = mkFeed(chain, { PROBOT_BUY_BACKFILL_MINUTES: '120' }, { stateFile });
  await b.feed.tick();
  const st = b.feed.state();
  check('backfill: the buys of the last 120 min not posted before, oldest first (4: 100, 90, 50 and 5 min ago), the first posted at once',
    st.backfill && st.backfill.minutes === 120 && st.backfill.found === 4 && b.sent.length === 1 && /0\.011 ETH/.test(b.sent[0].text), JSON.stringify(st.backfill));
  check('backfill: the 3 h old buy (outside the window), the dust buy and the sell are not posted; the live 0.013 not repeated', !/0\.09 ETH|0\.0005|0\.013 ETH/.test(b.sent.map((s) => s.text).join('\n')));
  check('backfill posts say how long ago', /100 min ago|1 h ago/.test(b.sent[0].text), b.sent[0].text.split('\n').slice(-3).join(' | '));
  // rate: one post every 3 s
  await b.feed.tick();
  check('rate limit: no second backfill post within 3 s', b.sent.length === 1 && b.feed.nextDelay({}) >= 1000 && b.feed.nextDelay({}) <= 3000);
  clock += 3000; await b.feed.tick(); clock += 3000; await b.feed.tick(); clock += 3000; await b.feed.tick(); clock += 3000; await b.feed.tick();
  const bt = b.sent.map((s) => s.text);
  check('backfill: all 4 posted, one per 3 s, in chain order (0.011, team 0.0145, 0.033, 0.012)', b.sent.length === 4 && /0\.011 ETH/.test(bt[0]) && /buy &amp; burn \(team\)[\s\S]*0\.0145 ETH/.test(bt[1]) && /0\.033 ETH/.test(bt[2]) && /0\.012 ETH/.test(bt[3]) && b.feed.state().backfillQueue.length === 0, bt.map((x) => x.split('\n')[2]).join(' | '));
  feedTexts.push(...bt);
  // restart with the env still set: never again
  const c = mkFeed(chain, { PROBOT_BUY_BACKFILL_MINUTES: '120' }, { stateFile });
  for (let i = 0; i < 3; i++) { clock += 3000; await c.feed.tick(); }
  check('restart with PROBOT_BUY_BACKFILL_MINUTES still set → it does not run again (logged: remove the line)', c.sent.length === 0 && c.feed.state().backfill.found === 4 && logs.some((l) => /already ran at .* never runs twice/.test(l)));
  // a restart in the middle of the backfill continues the saved queue, without a new scan
  const chain2 = makeChain(); chain2.head = 3_000_000; const sf2 = path.join(tmp, 'backfill2', 'buys.json');
  const d0 = mkFeed(chain2, {}, { stateFile: sf2 }); await d0.feed.tick(); const h2 = chain2.head;
  for (let i = 0; i < 40; i++) chain2.swap({ block: h2 - 60_000 + i * 1000, eth: -eth('0.002'), lw: tok(200_000 + i), from: addr(0xc00 + i) });
  const d = mkFeed(chain2, { PROBOT_BUY_BACKFILL_MINUTES: '120' }, { stateFile: sf2 });
  await d.feed.tick();
  const q = d.feed.state().backfillQueue;
  check('more than 30 buys → at most 30 posts: the oldest 11 in one batched post first, then 29 single posts', d.feed.state().backfill.found === 40 && d.feed.state().backfill.posts === 30 && d.sent.length === 1 && /11 \$LEEWAY buys/.test(d.sent[0].text) && q.length === 29, `${d.feed.state().backfill.posts} ${d.sent[0]?.text.split('\n')[0]}`);
  clock += 3000; await d.feed.tick();
  const e = mkFeed(chain2, { PROBOT_BUY_BACKFILL_MINUTES: '120' }, { stateFile: sf2 });
  const callsBefore = chain2.ranges.length;
  for (let i = 0; i < 40; i++) { clock += 3000; await e.feed.tick(); }
  check('a restart mid-backfill posts the rest of the saved queue, once, without scanning again', d.sent.length + e.sent.length === 30 && chain2.ranges.length - callsBefore <= 40 && e.feed.state().backfillQueue.length === 0 && new Set([...d.sent, ...e.sent].map((s) => s.text)).size === 30);
}

/* ---------- 14. hand-over: leeway-probot's buys.json and buys-media.json copied into the Crew data dir ---------- */
// The DEPLOY step: with leeway-probot stopped, `install -m 600 -o 1000 -g 1000` both files from /var/lib/leeway-probot
// into /var/lib/leeway-crew, then start the Crew service. Here: the bot-only runner wired as probot/bot.mjs main, the
// Crew runner built by crew/server.mjs createCrewBuyFeed with the Crew bot's polling health, the same fake chain.
{
  price.mode = 'ok';
  const { createCrewBot } = await import('../../crew/bot.mjs');
  const { createCrewBuyFeed } = await import('../../crew/server.mjs');
  const { HERE: CREW_HERE, makeExclusions, normalizeCrewConfig } = await import('../../crew/lib/config.mjs');
  const { openStore } = await import('../../crew/lib/store.mjs');
  const exclFile = path.join(tmp, 'excluded-h.json'); fs.writeFileSync(exclFile, JSON.stringify({ addresses: [] }));
  const ccfg = normalizeCrewConfig({ ...JSON.parse(fs.readFileSync(path.join(CREW_HERE, 'config.json'), 'utf8')), exclusionsFile: exclFile }, CREW_HERE, {});
  const ENV = { PROBOT_BUY_CHATS: CHAT }; // production: PROBOT_BUY_CHATS only, copied into crew.env as is
  const probotDir = path.join(tmp, 'handover', 'leeway-probot'); const crewDir = path.join(tmp, 'handover', 'leeway-crew');
  fs.mkdirSync(probotDir, { recursive: true }); fs.mkdirSync(crewDir, { recursive: true });
  const chain = makeChain();
  const posts = (tg) => [...tg.of('sendAnimation').map((c) => ({ ...c, text: c.body.caption })), ...tg.of('sendMessage').map((c) => ({ ...c, text: c.body.text }))];

  // the bot-only service, as probot/bot.mjs main wires it
  const ptg = makeTgA(); let pbot = null; const plog = [];
  const pfeed = createBuyFeedFromEnv({ env: ENV, dataDir: probotDir, rpcUrl: 'https://rpc.test', rpcFetch: chain.fetch, fetchImpl: priceFetch, now, send: (c, t, o) => pbot.post(c, t, o), canPost: () => !!pbot && pbot.pollHealthy(), log: (m) => plog.push(m) });
  pbot = createProBot({ token: BOT_TOKEN, front: createPublicCommands({ sources: sourcesA, now, buys: pfeed }), buys: pfeed, fetchImpl: ptg.fetch, now, log: (m) => plog.push(m), username: 'LeewayProBot', animationCacheFile: path.join(probotDir, 'buys-media.json') });
  await pbot.pollOnce({ timeout: 0 });
  await pfeed.tick(); const h = chain.head;
  chain.swap({ block: h + 1, eth: -eth('0.051'), lw: tok(5_100_000), from: addr(0xd01) });
  chain.swap({ block: h + 2, eth: -eth('0.0146'), lw: tok(1_460_000), from: DEPLOYER });
  chain.head = h + 6; clock += 1000; await pfeed.tick();
  const pPosts = posts(ptg);
  check('hand-over setup: leeway-probot posted 2 buys as animations, uploading buy.mp4 and burn.mp4 once each', pPosts.length === 2 && ptg.of('sendAnimation').filter((c) => c.multipart).length === 2 && /0\.051 ETH/.test(pPosts[0].text) && /0\.0146 ETH/.test(pPosts[1].text));
  const media = JSON.parse(fs.readFileSync(path.join(probotDir, 'buys-media.json'), 'utf8'));
  const pState = JSON.parse(fs.readFileSync(path.join(probotDir, 'buys.json'), 'utf8'));
  check('hand-over setup: probot\'s data dir holds buys.json (cursor, posted keys) and buys-media.json (both file_ids)', pState.cursor === h + 4 && pState.seen.length === 2 && typeof media.buy?.fileId === 'string' && typeof media.burn?.fileId === 'string');

  // probot stops (docker compose down). A buy lands on chain during the switch, before the Crew service starts.
  chain.swap({ block: h + 8, eth: -eth('0.022'), lw: tok(2_200_000), from: addr(0xd02) });
  chain.head = h + 12;
  // the DEPLOY step: both files copied as they are
  for (const f of ['buys.json', 'buys-media.json']) fs.copyFileSync(path.join(probotDir, f), path.join(crewDir, f));

  // the Crew service: createCrewBuyFeed from the same env, the Crew bot's polling health as canPost
  const ctg = makeTgA(); let cbot = null; const clog = [];
  const cStore = openStore(':memory:', { cfg: ccfg, now });
  const crewFeed = await createCrewBuyFeed({ env: ENV, token: BOT_TOKEN, dataDir: crewDir, rpcUrl: 'https://rpc.test', rpcFetch: chain.fetch, fetchImpl: priceFetch, telegramFetch: ctg.fetch, now, canPost: () => !!cbot && cbot.pollHealthy(), log: (m) => clog.push(m) });
  cbot = createCrewBot({ token: BOT_TOKEN, store: cStore, cfg: ccfg, linker: { issueCode: () => ({ url: 'https://leeway.icu/crew/join.html#c=T' }) }, holding: {}, exclusions: makeExclusions(ccfg), now, log: () => {}, fetchImpl: ctg.fetch, front: createPublicCommands({ sources: sourcesA, now, buys: crewFeed.buys }) });
  check('Crew feed picks up the copied buys.json: the same cursor and posted keys, no fresh start at the chain head', crewFeed.buys.state().cursor === pState.cursor && crewFeed.buys.state().seen.length === 2 && !clog.some((l) => /starting at block/.test(l)), clog.join(' | '));
  check('Crew animation sender picks up the copied buys-media.json (both file_ids)', crewFeed.animations.cache().buy?.fileId === media.buy.fileId && crewFeed.animations.cache().burn?.fileId === media.burn.fileId);
  clock += 1000; await crewFeed.buys.tick();
  check('Crew feed: no post before the Crew bot has polled Telegram (it may not hold the token yet); the switch buy waits', posts(ctg).length === 0 && crewFeed.buys.state().pending.length === 1);
  await cbot.pollOnce({ timeout: 0 }); clock += 1000; await crewFeed.buys.tick();
  const cPosts = posts(ctg);
  check('after the hand-over only the buy made during the switch is posted, once; the 2 buys probot posted are not reposted', cPosts.length === 1 && /0\.022 ETH/.test(cPosts[0].text) && !/0\.051 ETH|0\.0146 ETH/.test(cPosts.map((p) => p.text).join('\n')) && String(cPosts[0].body.chat_id) === CHAT, cPosts.map((p) => p.text.split('\n')[2]).join(' | '));
  check('no animation uploaded twice: the Crew post reuses probot\'s cached buy.mp4 file_id (a JSON call, no multipart upload)', ctg.of('sendAnimation').length === 1 && !ctg.of('sendAnimation')[0].multipart && ctg.of('sendAnimation')[0].body.animation === media.buy.fileId);
  chain.swap({ block: h + 13, eth: -eth('0.0147'), lw: tok(1_470_000), from: DEPLOYER });
  chain.head = h + 17; clock += 1000; await crewFeed.buys.tick();
  check('a team buy-and-burn after the hand-over reuses probot\'s cached burn.mp4 file_id too', ctg.of('sendAnimation').length === 2 && !ctg.of('sendAnimation')[1].multipart && ctg.of('sendAnimation')[1].body.animation === media.burn.fileId && ctg.of('sendAnimation').every((c) => !c.multipart));
  // a reorg rewind over the hand-over blocks (the cursor's block hash changed) re-reads them: the posted keys keep them out
  const cs = JSON.parse(fs.readFileSync(path.join(crewDir, 'buys.json'), 'utf8'));
  chain.salt[cs.cursor] = 'bb'; clock += 1000; await crewFeed.buys.tick();
  check('a reorg rewind re-reads the blocks around the hand-over and still posts nothing twice', posts(ctg).length === 2 && clog.some((l) => /reorg/.test(l)));
  // a restart of the Crew service on its own state: nothing again
  const ctg2 = makeTgA();
  const again = await createCrewBuyFeed({ env: ENV, token: BOT_TOKEN, dataDir: crewDir, rpcUrl: 'https://rpc.test', rpcFetch: chain.fetch, fetchImpl: priceFetch, telegramFetch: ctg2.fetch, now, canPost: () => true, log: () => {} });
  for (let i = 0; i < 3; i++) { clock += 16_000; await again.buys.tick(); }
  check('a Crew restart on the copied-then-advanced state posts nothing again', posts(ctg2).length === 0);
  check('Crew feed logs never contain the bot token', clog.every((l) => !l.includes(BOT_TOKEN.split(':')[1])));

  // rollback to leeway-probot: the Crew files copied back, so probot neither reposts nor uploads again
  for (const f of ['buys.json', 'buys-media.json']) fs.copyFileSync(path.join(crewDir, f), path.join(probotDir, f));
  const rtg = makeTgA(); let rbot = null;
  const rfeed = createBuyFeedFromEnv({ env: ENV, dataDir: probotDir, rpcUrl: 'https://rpc.test', rpcFetch: chain.fetch, fetchImpl: priceFetch, now, send: (c, t, o) => rbot.post(c, t, o), canPost: () => !!rbot && rbot.pollHealthy(), log: () => {} });
  rbot = createProBot({ token: BOT_TOKEN, front: createPublicCommands({ sources: sourcesA, now, buys: rfeed }), buys: rfeed, fetchImpl: rtg.fetch, now, log: () => {}, username: 'LeewayProBot', animationCacheFile: path.join(probotDir, 'buys-media.json') });
  await rbot.pollOnce({ timeout: 0 }); clock += 1000; await rfeed.tick();
  chain.swap({ block: chain.head + 1, eth: -eth('0.033'), lw: tok(3_300_000), from: addr(0xd03) }); chain.head += 5; clock += 1000; await rfeed.tick();
  const rPosts = posts(rtg);
  check('rollback with the Crew state copied back: probot posts only the new buy, with the cached file_id (no repost, no upload)', rPosts.length === 1 && /0\.033 ETH/.test(rPosts[0].text) && rtg.of('sendAnimation').every((c) => !c.multipart));

  // why the copy matters: a Crew data dir without the files starts at the chain head (the switch buy is skipped)
  // and uploads the animation again
  const emptyDir = path.join(tmp, 'handover', 'crew-without-copy'); fs.mkdirSync(emptyDir, { recursive: true });
  const etg = makeTgA(); const elog = [];
  const bare = await createCrewBuyFeed({ env: ENV, token: BOT_TOKEN, dataDir: emptyDir, rpcUrl: 'https://rpc.test', rpcFetch: chain.fetch, fetchImpl: priceFetch, telegramFetch: etg.fetch, now, canPost: () => true, log: (m) => elog.push(m) });
  await bare.buys.tick();
  chain.swap({ block: chain.head + 1, eth: -eth('0.044'), lw: tok(4_400_000), from: addr(0xd04) }); chain.head += 5; clock += 1000; await bare.buys.tick();
  check('without the copy: a fresh start at the chain head, and the first post uploads buy.mp4 again', elog.some((l) => /starting at block/.test(l)) && etg.of('sendAnimation').length === 1 && etg.of('sendAnimation')[0].multipart);

  // the same env names as leeway-probot reach the Crew feed; empty PROBOT_BUY_CHATS = off
  const full = await createCrewBuyFeed({ env: { PROBOT_BUY_CHATS: `${CHAT},${CHAT2}`, PROBOT_BUY_MIN_ETH: '0.01', PROBOT_BUY_SELLS: '1', PROBOT_BUY_TEAM: 'hide', PROBOT_BUY_GIF: '0', PROBOT_BUY_BACKFILL_MINUTES: '120' }, token: BOT_TOKEN, dataDir: null, rpcUrl: 'https://rpc.test', rpcFetch: chain.fetch, fetchImpl: priceFetch, telegramFetch: makeTgA().fetch, now, log: () => {} });
  const fc = full.buys.config;
  check('Crew feed reads PROBOT_BUY_CHATS, _MIN_ETH, _SELLS, _TEAM, _GIF and _BACKFILL_MINUTES under the same names', fc.chats.length === 2 && fc.minWei === eth('0.01') && fc.sells === true && fc.team === 'hide' && fc.gif === false && fc.backfillMin === 120, JSON.stringify(fc, (k, v) => (typeof v === 'bigint' ? String(v) : v)));
  check('Crew feed is off (null) without PROBOT_BUY_CHATS', (await createCrewBuyFeed({ env: {}, token: BOT_TOKEN, telegramFetch: makeTgA().fetch, log: () => {} })) === null);
  let refusedC = 0; for (const target of [OTHER, 606, '606', CHAT2]) { try { await crewFeed.post(target, 'x', { animation: 'buy' }); } catch { refusedC++; } }
  check('Crew feed post() refuses every chat that is not configured, and every user id (never a DM)', refusedC === 4);
}

/* ---------- 15. dev fee per trade (from the receipt), dollars first ---------- */
{
  price.mode = 'ok';
  // a real fee event (tx 0x9c9a321e…, block 135,880,387: 0.048337 ETH into the pool, the fee 4% of the 0.050351 ETH paid)
  const REAL_TX = '0x9c9a321ec4f9fea16b9d993f25583a81e920d32e7025db19d9fcd6fe94284fde';
  const realFee = { address: POOL_HOOK, topics: [FEE_TOPIC, POOL_ID], data: `0x${word(0n)}${word(503514221690966n)}${word(1510542665072899n)}`, blockNumber: hex(135880387), logIndex: '0x13', transactionHash: REAL_TX };
  const e = decodeFeeLog(realFee);
  check('decodeFeeLog: the real fee event → [0, hook fee, creator tax]', e && e.w0 === 0n && e.hookFee === 503514221690966n && e.creatorTax === 1510542665072899n && e.block === 135880387 && e.tx === REAL_TX);
  const buyer = addr(0x84ef);
  const rcpt = (logs, lw = tok(6_207_642)) => ({ status: '0x1', from: buyer, logs: [lw > 0n ? { address: TOKEN, topics: [TRANSFER, topicAddr(POOL_MANAGER), topicAddr(buyer)], data: `0x${word(lw)}` } : { address: TOKEN, topics: [TRANSFER, topicAddr(buyer), topicAddr(POOL_MANAGER)], data: `0x${word(-lw)}` }, ...logs] });
  const swap = [{ tx: REAL_TX, block: 135880387, logIndex: 17, amount0: -48337365282332777n, amount1: tok(6_207_642), sqrtPriceX96: SQRT_1E8 }];
  const f = tradeFees(rcpt([realFee]));
  check('tradeFees: fee = hook fee + creator tax (4% of the ETH paid, to the wei rounding); dev fee = creator tax + the hook fee − the protocol\'s 30% of it', f && f.feeWei === 2014056886763865n && f.devFeeWei === 1863002620256576n && f.devFeeWei === creatorShare(503514221690966n, 1510542665072899n) && (48337365282332777n + f.feeWei) - f.feeWei * 25n < 25n);
  const t = classifyTrade(swap, rcpt([realFee]));
  check('classifyTrade puts devFeeWei, feeWei and the computed share of the ETH paid (3.7%) on the trade', t?.devFeeWei === '1863002620256576' && t.feeWei === '2014056886763865' && t.devFeePct === '3.7', JSON.stringify(t));
  const other = (o) => tradeFees(rcpt([{ ...realFee, ...o }]));
  check('fee events of another pool, another contract, another event, or with a short data field are ignored', other({ topics: [FEE_TOPIC, `0x${'1'.repeat(64)}`] }) === null && other({ address: addr(5) }) === null && other({ address: POOL_MANAGER }) === null && other({ topics: [SWAP_TOPIC, POOL_ID] }) === null && other({ data: '0x1234' }) === null && other({ topics: [FEE_TOPIC] }) === null);
  check('a fee event with a non-zero first word (a part with an unknown recipient) → no dev fee at all', other({ data: `0x${word(1n)}${word(503514221690966n)}${word(1510542665072899n)}` }) === null);
  const none = classifyTrade(swap, rcpt([]));
  check('no fee event in the receipt → no devFeeWei on the trade (never estimated)', none && none.devFeeWei === undefined && none.feeWei === undefined && none.devFeePct === undefined);
  check('two fee events in one transaction (two swaps of the pool) → summed', tradeFees(rcpt([realFee, { ...realFee, logIndex: '0x20' }]))?.devFeeWei === creatorShare(2n * 503514221690966n, 2n * 1510542665072899n));
  check('a buy and a sell in one transaction → the dev fee, but no percentage (no single base)', classifyTrade([swap[0], { ...swap[0], logIndex: 30, amount0: 1_000_000n, amount1: -tok(1) }], rcpt([realFee]))?.devFeePct === undefined);
  // a real sell (tx 0xa2d6fb76…): 0.001577 ETH out of the pool, fee 4% of it
  const sellFee = { ...realFee, data: `0x${word(0n)}${word(15770490789096n)}${word(47311472367288n)}` };
  const st = classifyTrade([{ ...swap[0], amount0: 1577049078909622n, amount1: -tok(149_044) }], rcpt([sellFee], -tok(149_044)));
  check('a sell pays the fee too (4% of the ETH out of the pool): dev fee 0.0000583 ETH, 3.7%', st?.side === 'sell' && st.devFeeWei === '58350815919656' && st.devFeePct === '3.7', JSON.stringify(st));

  // formatting
  const ctx = { ethUsd: 2000, circulatingWei: (10n ** 27n - DEAD_BAL).toString(), now: clock };
  const tt = { ...t, time: clock };
  const m = formatTrade(tt, ctx); feedTexts.push(m);
  const lines = m.split('\n');
  check('buy post: "🧑‍💻 Dev fee (3.7%): ≈ $3.73 (0.00186 ETH)" (dollars first) right after "Spent"', lines[lines.findIndex((l) => l.startsWith('💸 Spent:')) + 1] === '🧑‍💻 Dev fee: <b>≈ $3.73</b> (0.00186 ETH) · 3% tax + 0.7% hook share' && htmlOk(m), m);
  check('buy post: "Spent" is what the buyer paid, the pool fee included (0.048337 + 0.002014 = 0.050351 ETH)', m.includes('💸 Spent: <b>0.0504 ETH</b> (~$101)'), m);
  const noUsd = formatTrade(tt, { ...ctx, ethUsd: null }); feedTexts.push(noUsd);
  check('no ETH/USD price → the dev fee in ETH only (no ≈, no $)', noUsd.includes('🧑‍💻 Dev fee: <b>0.00186 ETH</b> · 3% tax + 0.7% hook share\n') && !/~\$|≈|\$\d/.test(noUsd), noUsd);
  check('no fee event → no dev fee line', !/Dev fee/.test(formatTrade({ ...none, time: clock }, ctx)));
  const team = formatTrade({ ...tt, team: true, trader: DEPLOYER }, ctx); feedTexts.push(team);
  check('team buy-and-burn: the dev fee is shown, marked as paid by the team wallet to itself, the team label kept', team.startsWith('🔥 <b>$LEEWAY buy &amp; burn (team)</b>') && team.includes('🧑‍💻 Dev fee: <b>≈ $3.73</b> (0.00186 ETH) · 3% tax + 0.7% hook share, paid by the team wallet to itself') && htmlOk(team), team);
  const sellMsg = formatTrade({ ...st, time: clock }, ctx); feedTexts.push(sellMsg);
  const sl = sellMsg.split('\n');
  check('sell post: the dev fee line right after "Got"', sl[sl.findIndex((l) => l.startsWith('💸 Got:')) + 1] === '🧑‍💻 Dev fee: <b>≈ $0.12</b> (0.00005835 ETH) · 3% tax + 0.7% hook share' && htmlOk(sellMsg), sellMsg);
  const evil = formatTrade({ ...tt, devFeeWei: '<b>1</b>', devFeePct: '"><script>' }, ctx);
  const evilPct = formatTrade({ ...tt, devFeePct: '3<i>' }, ctx);
  check('escaping: a malformed dev fee is left out, a malformed percentage is not echoed', !/Dev fee/.test(evil) && !/<script|<i>/.test(evil + evilPct) && evilPct.includes('🧑‍💻 Dev fee: <b>≈ $3.73</b> (0.00186 ETH)') && htmlOk(evil) && htmlOk(evilPct), evilPct);
  const b3 = [{ ...tt, key: 'd1' }, { ...tt, key: 'd2', devFeeWei: eth('0.002').toString() }, { ...tt, key: 'd3', team: true, trader: DEPLOYER, devFeeWei: eth('0.001').toString() }];
  const bm = formatBatch(b3, ctx); feedTexts.push(bm);
  check('batch: the total dev fee of the batch, the team\'s own part named', bm.includes('🧑‍💻 Dev fee: <b>≈ $9.73</b> (0.00486 ETH), 0.001 ETH of it from the team buy &amp; burn, paid to itself') && htmlOk(bm), bm);
  const bOrg = formatBatch(b3.slice(0, 2), { ...ctx, ethUsd: null });
  check('batch without team buys or a price: just the total in ETH', bOrg.includes('🧑‍💻 Dev fee: <b>0.00386 ETH</b>\n'), bOrg);
  check('batch with one trade whose fee event was not read → no batch dev fee (never a partial sum)', !/Dev fee/.test(formatBatch([...b3, { ...none, key: 'd4', time: clock }], ctx)));
  const recent = formatRecent([{ ...tt, key: 'r1' }, { ...none, key: 'r2', time: clock }], ctx, { minWei: eth('0.001') });
  feedTexts.push(recent);
  check('/buys: "dev fee ≈ $3.73" per buy where it was read (ETH without a price), nothing for the other; no since-launch total', /· dev fee ≈ \$3\.73 ·/.test(recent) && /· dev fee 0\.00186 ETH ·/.test(formatRecent([{ ...tt, key: 'r1' }], { ...ctx, ethUsd: null })) && (recent.match(/dev fee/gi) || []).length === 1 && !/since launch|earned/i.test(recent) && htmlOk(recent), recent);
  check('fmtUsdApprox: ≈ $4.85 · ≈ $1,234 · &lt; $0.01 · null without a price', fmtUsdApprox(eth('0.002425'), 2000) === '≈ $4.85' && fmtUsdApprox(eth('0.617'), 2000) === '≈ $1,234' && fmtUsdApprox(1000n, 2000) === '&lt; $0.01' && fmtUsdApprox(eth('1'), null) === null);

  // the feed: the dev fee comes from the receipt it already reads (no extra RPC call), posts and batches carry it
  const chain = makeChain(); const { feed, sent } = mkFeed(chain);
  await feed.tick(); const h = chain.head;
  chain.swap({ block: h + 1, eth: -48337365282332777n, lw: tok(6_207_642), from: addr(0xdf1), fee: { hookFee: 503514221690966n, creatorTax: 1510542665072899n } });
  chain.swap({ block: h + 2, eth: -eth('0.02'), lw: tok(2_000_000), from: addr(0xdf2) }); // no fee event in its receipt
  chain.head = h + 5; clock += 1000;
  const calls0 = chain.calls.length; await feed.tick();
  const perMethod = (m) => chain.calls.slice(calls0).filter((c) => c === m).length;
  check('live buy: the post carries "Dev fee (3.7%): ≈ $3.73 (0.00186 ETH)"; the buy without a fee event has no line', sent.length === 2 && sent[0].text.includes('🧑‍💻 Dev fee: <b>≈ $3.73</b> (0.00186 ETH) · 3% tax + 0.7% hook share') && /0\.02 ETH/.test(sent[1].text) && !/Dev fee/.test(sent[1].text), sent.map((x) => x.text).join(' | '));
  check('no extra RPC call for the dev fee: one eth_getLogs and one receipt per transaction, as before', perMethod('eth_getLogs') === 1 && perMethod('eth_getTransactionReceipt') === 2, chain.calls.slice(calls0).join(','));
  feedTexts.push(...sent.map((x) => x.text));
  const bc = makeChain(); const bf = mkFeed(bc, { PROBOT_BUY_BATCH_PER_MIN: '1', PROBOT_BUY_BATCH: '1' });
  await bf.feed.tick(); const hb = bc.head;
  for (let i = 0; i < 3; i++) bc.swap({ block: hb + 1 + i, eth: -eth('0.0483'), lw: tok(6_000_000), from: addr(0xdb0 + i), fee: { hookFee: eth('0.0005'), creatorTax: eth('0.0015') } });
  bc.head = hb + 10; clock += 1000; await bf.feed.tick();
  check('batched post: the dev fee total of the batch, dollars first (3 × 0.00185 = 0.00555 ETH ≈ $11.10)', bf.sent.length === 1 && bf.sent[0].text.includes('🧑‍💻 Dev fee: <b>≈ $11.10</b> (0.00555 ETH)') && htmlOk(bf.sent[0].text), bf.sent[0]?.text);
  feedTexts.push(bf.sent[0].text);
  const sc = makeChain(); const sf = mkFeed(sc, { PROBOT_BUY_SELLS: '1' });
  await sf.feed.tick(); const hs = sc.head;
  sc.swap({ block: hs + 1, eth: 1577049078909622n, lw: -tok(149_044), from: addr(0xd5e), fee: { hookFee: 15770490789096n, creatorTax: 47311472367288n } }); // the real sell 0xa2d6fb76…
  sc.head = hs + 5; clock += 1000; await sf.feed.tick();
  const sp = sf.sent[0]?.text || ''; const spl = sp.split('\n');
  check('PROBOT_BUY_SELLS=1: a sell post carries its dev fee right after "Got" (3.7% of the ETH out of the pool)', sf.sent.length === 1 && spl[spl.findIndex((l) => l.startsWith('💸 Got:')) + 1] === '🧑‍💻 Dev fee: <b>≈ $0.12</b> (0.00005835 ETH) · 3% tax + 0.7% hook share' && htmlOk(sp), sp);
  feedTexts.push(sp);
  check('dev fee wording: plain facts (no rewards, yield, APY, profit, passive or income)', !/reward|yield|\bAPY\b|profit|passive|income/i.test(feedTexts.join('\n')) && feedTexts.some((x) => /Dev fee/.test(x)));
}

/* ---------- 11. wording: facts only ---------- */
{
  const all = feedTexts.join('\n').replace(/<[^>]+>/g, '');
  check('feed texts were collected', feedTexts.length > 15);
  check('no hype or predictions: no moon, 100x, pump, gem, lambo, rocket, "will", "soon", "next", "guaranteed"',
    !/\bmoon|\b\d+\s?x\b|\bpump|\bgem\b|\blambo|🚀|\bwill\b|\bsoon\b|\bnext\b|guarantee|\bbullish|\bape\b|\bsend it\b|\bwagmi\b|\bNFA\b|\bLFG\b/i.test(all), (all.match(/.{0,30}(moon|\d+\s?x\b|pump|gem\b|lambo|will\b|soon|next|guarantee|bullish).{0,30}/i) || [])[0]);
  check('every link in the feed points to Blockscout or the GeckoTerminal pool page', [...feedTexts.join('\n').matchAll(/href="([^"]+)"/g)].every((m) => /^https:\/\/(robinhoodchain\.blockscout\.com\/(tx|address)\/0x[0-9a-f]+|www\.geckoterminal\.com\/robinhood\/pools\/0x[0-9a-f]{64})$/.test(m[1])));
  check('every feed text fits one Telegram message', feedTexts.every((t) => t.length <= 4096));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} buy feed check(s) FAILED` : `all ${passed} buy feed checks passed`}`);
process.exit(failed ? 1 : 0);
