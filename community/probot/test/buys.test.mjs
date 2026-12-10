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
  formatBatch, formatTrade, marketCapEth, parseBuyConfig, parseEth,
} from '../buys.mjs';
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
  c.swap = ({ block, eth, lw, from = addr(0xb0b), to = null, sqrt = SQRT_1E8, transfers = null, removed = false, poolId = POOL_ID, status = '0x1' }) => {
    const tx = `0x${(++c.txn).toString(16).padStart(64, 'c')}`;
    const data = `0x${word(eth)}${word(lw)}${word(sqrt)}${word(123n)}${word(0n)}${word(0n)}`;
    c.logs.push({ address: POOL_MANAGER, topics: [SWAP_TOPIC, poolId, topicAddr(ROUTER)], data, blockNumber: hex(block), logIndex: '0x2', transactionHash: tx, removed });
    const who = to || from;
    const tr = transfers || (lw > 0n ? [[POOL_MANAGER, who, lw]] : lw < 0n ? [[who, POOL_MANAGER, -lw]] : []);
    c.receipts[tx] = { status, from, to: ROUTER, logs: tr.map(([a, b, v]) => ({ address: TOKEN, topics: [TRANSFER, topicAddr(a), topicAddr(b)], data: `0x${word(v)}` })) };
    return tx;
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
  check('defaults: min 0.001 ETH, 2 confirmations, sells off, team buys labelled, batch above 4 a minute', c.enabled && c.chats.length === 2 && c.minWei === eth('0.001') && c.confirmations === 2 && c.sells === false && c.team === 'label' && c.batchPerMin === 4);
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
    && m.includes(`👤 Buyer: <a href="https://robinhoodchain.blockscout.com/address/${addr(0xbeef)}">0x0000…beef</a>`) && m.includes(`<a href="https://robinhoodchain.blockscout.com/tx/0x${'ab'.repeat(32)}">Transaction</a>`), m);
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
  const chain = makeChain(); const { feed, sent } = mkFeed(chain, { PROBOT_BUY_BATCH_PER_MIN: '4' });
  await feed.tick(); const h = chain.head;
  for (let i = 0; i < 6; i++) chain.swap({ block: h + 1 + i, eth: -eth(`0.0${i + 1}`), lw: tok(1_000_000 * (i + 1)), from: addr(0xf0 + i) });
  chain.head = h + 10; await feed.tick();
  check('6 buys at once with a limit of 4 a minute → one batched message listing all 6', sent.length === 1 && /6 \$LEEWAY buys/.test(sent[0].text) && (sent[0].text.match(/^🟢 0\.0/gm) || []).length === 6, sent.map((s) => s.text).join(' | '));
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
  if (g === null) {
    console.log('· Crew Pass bot at this commit answers private chats only: group /buys is served once crew/bot.mjs routes groups to the front door (crew/launch-ready)');
  } else {
    clock += 31_000;
    const cb = await crew.handleUpdate({ update_id: 2, message: { message_id: 2, chat: { id: Number(CHAT), type: 'supergroup' }, from: { id: 10 }, text: '/buys', date: Math.floor(clock / 1000) } });
    check('Crew Pass bot (groups through the front door): /buys in the configured group answers from the same feed', /Latest \$LEEWAY buys/.test(cb || ''), cb);
    const co = await crew.handleUpdate({ update_id: 3, message: { message_id: 3, chat: { id: OTHER, type: 'supergroup' }, from: { id: 11 }, text: '/buys', date: Math.floor(clock / 1000) } });
    check('Crew Pass bot: /buys in another group → silence', co === null);
  }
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
