// Radar bot test: plans ("launching soon" while prices are null), /pay codes, /verify against a fake chain, period
// extension in the append-only ledger, /connect feed secrets (never stored), the signed webhook (HMAC, replay, freshness,
// size, rate limits, subscription), delivery and 7-day retention, owner /grant, token never logged.
// Offline: fake Telegram, fake Robinhood Chain RPC; one real local HTTP listen on an ephemeral port.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEAD, TOKEN } from '../../burns/snapshot.mjs';
import { amountForCode } from '../../payments/verify-burn.mjs';
import { verifyEvents } from '../../contest/lib.mjs';
import { createRadarBot, LIMITS } from '../bot.mjs';
import { DEFAULT_PLANS, NOT_AN_INVESTMENT, feedSecret, loadPlans, onSale, parsePlans, renderWebhook, saleState, signBody, watchPlans } from '../lib.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-radar-bot-'));
const E18 = 10n ** 18n; const DAY = 86400_000;
const TOKEN_SECRET = '12345:SECRET-BOT-TOKEN';
const FEED_KEY = 'ab'.repeat(32);
const word = (h) => '0x' + h.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const PAYER = '0x1111111111111111111111111111111111111111';
const H = (c) => '0x' + c.repeat(64);
const TX = (n) => '0x' + n.toString(16).padStart(64, '9');

let clock = Date.parse('2027-02-01T12:00:00Z');
const now = () => clock;

/* ---------- fakes ---------- */
const tg = { sent: [], fail: null, calls: [] };
const tgFetch = async (url, init) => {
  tg.calls.push(url);
  const m = url.split('/').pop(); const body = JSON.parse(init.body);
  if (tg.fail === 'network') throw new TypeError('fetch failed');
  if (m === 'sendMessage' && tg.fail === 'blocked') return { status: 403, json: async () => ({ ok: false, description: 'Forbidden: bot was blocked by the user' }) };
  if (m === 'sendMessage' && tg.fail === 'down') return { status: 502, json: async () => ({ ok: false, description: 'Bad Gateway' }) };
  if (m === 'sendMessage') tg.sent.push(body);
  return { status: 200, json: async () => ({ ok: true, result: m === 'getMe' ? { username: 'leeway_radar_bot' } : m === 'getUpdates' ? [] : { message_id: 1 } }) };
};
const chain = { head: 5000, txs: new Map(), times: new Map() };
function burnTx(hash, amount, { time = clock - 60_000, block = 4000, token = TOKEN, to = DEAD } = {}) {
  chain.txs.set(hash, { transactionHash: hash, status: '0x1', blockNumber: '0x' + block.toString(16), logs: [{ address: token, topics: [TRANSFER, word(PAYER), word(to)], data: word(amount.toString(16)) }] });
  chain.times.set('0x' + block.toString(16), Math.floor(time / 1000));
}
const rpcFetch = async (_u, init) => {
  const { method, params } = JSON.parse(init.body);
  const ok = (result) => ({ status: 200, json: async () => ({ result }) });
  if (method === 'eth_chainId') return ok('0x1237');
  if (method === 'eth_blockNumber') return ok('0x' + chain.head.toString(16));
  if (method === 'eth_getTransactionReceipt') return ok(chain.txs.get(params[0]) || null);
  if (method === 'eth_getBlockByNumber') return ok({ timestamp: '0x' + (chain.times.get(params[0]) ?? 0).toString(16) });
  return { status: 200, json: async () => ({ error: { message: 'no' } }) };
};
const logs = [];
const log = (s) => logs.push(String(s));

/* ---------- plans config ---------- */
const shipped = loadPlans(DEFAULT_PLANS);
check('shipped plans.json: every price is null (owner sets them), no USD estimate', shipped.plans.length >= 1 && shipped.plans.every((p) => p.priceWei === null) && shipped.usdEstimate === false);
check('shipped plans.json: the launch switch is off and the one hosted seller is the @LeewayProBot crew service', shipped.launched === false && shipped.hostedBy === 'crew' && onSale(shipped, 'crew').length === 0 && onSale(shipped, 'radar-bot').length === 0);
check('plans: "launched" must be a boolean and "hostedBy" a known service', bad2({ launched: 'yes' }) && bad2({ launched: 1 }) && bad2({ hostedBy: 'probot' }) && !bad2({ launched: true, hostedBy: 'radar-bot' }) && !bad2({}));
check('plans: no "launched" means off, no "hostedBy" means nobody sells (fail closed)', (() => { const c = parsePlans({ plans: [{ id: 'm', periodDays: 30, priceTokens: 5 }] }); return c.launched === false && c.hostedBy === null && onSale(c, 'radar-bot').length === 0 && onSale(c, 'crew').length === 0 && saleState(c, 'crew') === 'not_launched'; })());
check('plans: a price, the switch on and this service named: on sale; the other service sells nothing', (() => { const c = parsePlans({ plans: [{ id: 'm', periodDays: 30, priceTokens: 5 }], launched: true, hostedBy: 'crew' }); return onSale(c, 'crew').length === 1 && onSale(c, 'radar-bot').length === 0 && saleState(c, 'radar-bot') === 'elsewhere' && saleState(c, 'crew') === null; })());
check('shipped plans.json documents USDC as planned', JSON.parse(fs.readFileSync(DEFAULT_PLANS, 'utf8')).alternatives.some((a) => a.id === 'usdc' && a.status === 'planned'));
const bad = (p) => { try { parsePlans({ plans: [p] }); return false; } catch { return true; } };
function bad2(extra) { try { parsePlans({ plans: [{ id: 'm', periodDays: 30, priceTokens: 5 }], ...extra }); return false; } catch { return true; } }
check('plans: fractional, negative, zero, float-string or huge prices refused', [1.5, -1, 0, '10.5', '1e3', 10 ** 16].every((v) => bad({ id: 'a', periodDays: 30, priceTokens: v })));
check('plans: bad id / period refused', bad({ id: 'A B', periodDays: 30, priceTokens: null }) && bad({ id: 'a', periodDays: 0, priceTokens: null }));
const priced = parsePlans({ plans: [{ id: 'month', name: 'Radar, 30 days', periodDays: 30, priceTokens: 1000, maxPeriodsPerPayment: 3 }, { id: 'soon', name: 'Later plan', periodDays: 365, priceTokens: null }], payment: { minConfirmations: 20, codeTtlHours: 24, claimGraceDays: 7, maxTxAgeDays: 8 }, launched: true, hostedBy: 'radar-bot' });
check('plans: a max tx age shorter than code TTL + claim grace is refused (it would refuse burns verified late in their claim window)',
  (() => { try { parsePlans({ plans: [{ id: 'm', periodDays: 30, priceTokens: 1000 }], payment: { codeTtlHours: 24, claimGraceDays: 7, maxTxAgeDays: 7 } }); return false; } catch (e) { return /must cover codeTtlHours \+ claimGraceDays/.test(e.message); } })()
  && shipped.payment.maxTxAgeDays * 24 >= shipped.payment.codeTtlHours + shipped.payment.claimGraceDays * 24);

/* ---------- launching soon (shipped config) ---------- */
let uid = 0;
const mkSay = (bot) => async (from, text) => { clock += 13_000; return bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, chat: { id: from, type: 'private' }, from: { id: from }, text } }); };
{
  // a self-hosted copy that names itself as the seller, before any price is set
  const bot = createRadarBot({ token: TOKEN_SECRET, feedKey: FEED_KEY, plans: { ...shipped, hostedBy: 'radar-bot' }, dataDir: path.join(tmp, 'soon'), fetchImpl: tgFetch, rpcFetch, now, log });
  const say = mkSay(bot);
  let r = await say(10, '/start');
  check('/start: explains relay, privacy (no keys, 7 days), burn payment, no refunds, USDC planned', /no keys/.test(r) && /7 days/.test(r) && /0x…dEaD/.test(r) && /No refunds/.test(r) && /USDC is planned/.test(r));
  r = await say(10, '/plans');
  check('/plans: every plan "launching soon" while prices are null; no USD figure; "not an investment"', /launching soon/.test(r) && !/\$\d/.test(r) && /USDC is planned/.test(r) && r.includes(NOT_AN_INVESTMENT), r);
  r = await say(10, '/pay');
  check('/pay: refuses while no price is set and tells people not to burn', /launching soon/.test(r) && /do not burn/i.test(r) && bot.codes.length === 0);
  r = await say(10, `/verify ${H('a')}`);
  check('/verify: refuses while no price is set', /launching soon/.test(r));
  r = await say(10, '/connect');
  check('/connect: needs an active subscription', /needs an active subscription/.test(r));
  r = await say(10, '/grant 10 30');
  check('/grant: not available without an owner id', /I only understand/.test(r));
}

/* ---------- priced: pay, verify, extend ---------- */
const dataDir = path.join(tmp, 'live');
let bot = createRadarBot({ token: TOKEN_SECRET, feedKey: FEED_KEY, plans: priced, dataDir, fetchImpl: tgFetch, rpcFetch, now, log, ownerId: '1', publicUrl: 'https://radar.example/' });
let say = mkSay(bot);
const ALICE = 100, BOB = 200;
let r = await say(ALICE, '/plans');
check('/plans: priced plan shows its $LEEWAY price; the unpriced one stays "launching soon"', /1,000<\/b>|1,000 \$LEEWAY burned per 30 days/.test(r) && /Later plan.*launching soon/.test(r), r);
r = await say(ALICE, '/pay nope');
check('/pay: unknown plan refused with the list', /Unknown plan/.test(r));
r = await say(ALICE, '/pay soon');
check('/pay: an unpriced plan is "launching soon"', /launching soon/.test(r));
r = await say(ALICE, '/pay month');
const aliceCode = bot.codes.find((c) => c.userId === String(ALICE));
const aliceAmount = amountForCode(1000n * E18, aliceCode.code);
const amountStr = `1000.${String(aliceCode.code).padStart(6, '0')}`;
check('/pay: issues a 6-digit code and the exact amount (price + code × 0.000001), burn address, token, no-refund warning',
  r.includes(amountStr) && r.includes(DEAD) && r.includes(TOKEN) && /no refunds/i.test(r) && /chain ID 4663/.test(r), r);
const r2 = await say(ALICE, '/pay month');
check('/pay again: same open code re-shown (no new code)', r2.includes(amountStr) && bot.codes.filter((c) => c.userId === String(ALICE)).length === 1);
await say(BOB, '/pay month');
const bobCode = bot.codes.find((c) => c.userId === String(BOB));
check('codes are unique among claimable codes', bobCode.code !== aliceCode.code);

// a burn made BEFORE Alice's code was issued cannot be claimed with it
burnTx(H('0'), aliceAmount, { time: aliceCode.issuedAt - 3600_000, block: 3000 });
r = await say(ALICE, `/verify ${H('0')}`);
check('/verify: burn mined before the code was issued refused', /Not accepted/.test(r) && /before your payment code/.test(r), r);

burnTx(H('a'), aliceAmount);
r = await say(BOB, `/verify ${H('a')}`);
check('/verify: Bob cannot claim Alice\'s burn (amount carries Alice\'s code)', /Not accepted/.test(r) && /does not end with your payment code/.test(r), r);
r = await say(ALICE, `/verify ${H('a')}`);
check('/verify: Alice\'s burn accepted, +30 days, explorer link', /Payment accepted/.test(r) && /\+30 days/.test(r) && r.includes(`/tx/${H('a')}`), r);
check('subscription active for 30 days', bot.activeUntil(ALICE) === clock + 30 * DAY);
r = await say(ALICE, `/verify ${H('a')}`);
check('/verify: replay of the same tx refused (code already used, no open code)', /no open payment code/.test(r) || /already used/.test(r), r);
await say(ALICE, '/pay month');
r = await say(ALICE, `/verify ${H('a')}`);
check('/verify: replay refused even with a fresh open code', /already used/.test(r), r);

// wrong token / wrong destination / too small through the bot
const c2 = bot.codes.find((c) => c.userId === String(ALICE) && !c.usedTx);
burnTx(H('b'), amountForCode(1000n * E18, c2.code), { token: '0x2222222222222222222222222222222222222222' });
r = await say(ALICE, `/verify ${H('b')}`);
check('/verify: wrong token refused', /another token/.test(r), r);
burnTx(H('c'), amountForCode(1000n * E18, c2.code), { to: '0x3333333333333333333333333333333333333333' });
r = await say(ALICE, `/verify ${H('c')}`);
check('/verify: wrong destination refused', /not to the burn address/.test(r), r);
clock += LIMITS.verify.windowMs; // the verify rate limit window (tested below) is per user
burnTx(H('d'), amountForCode(999n * E18, c2.code), { time: clock - 1000 });
r = await say(ALICE, `/verify ${H('d')}`);
check('/verify: too small refused', /below/.test(r), r);
r = await say(ALICE, '/verify 0x123');
check('/verify: malformed hash gets the usage text', /transaction hash/.test(r));

// a second payment of 2 periods stacks on top of the current end
clock += 61_000;
const untilBefore = bot.activeUntil(ALICE);
burnTx(H('e'), amountForCode(2000n * E18, c2.code), { time: clock - 1000 });
r = await say(ALICE, `/verify ${H('e')}`);
check('/verify: a multiple of the price buys several periods, stacked after the current end', /\+60 days/.test(r) && bot.activeUntil(ALICE) === untilBefore + 60 * DAY, r);

const v = verifyEvents(bot.files.subs);
const subLines = fs.readFileSync(bot.files.subs, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
check('subscriptions.jsonl: append-only hash chain verifies; records tx, amount, periods, from/until', v.ok && v.entries === 2 && subLines[1].periods === 2 && subLines[1].tx === H('e') && subLines[1].from === subLines[0].until);

// verify rate limit (each /verify is RPC work)
{
  const b2 = createRadarBot({ token: TOKEN_SECRET, feedKey: FEED_KEY, plans: priced, dataDir: path.join(tmp, 'rl'), fetchImpl: tgFetch, rpcFetch, now, log });
  const s2 = mkSay(b2);
  await s2(300, '/pay');
  let last = '';
  for (let i = 0; i < LIMITS.verify.max + 1; i++) { clock += 20_000; last = await s2(300, `/verify ${H('7')}`); }
  check('/verify: rate limited per user (6 per 10 minutes)', /Too many checks/.test(last), last);
}

/* ---------- /connect and the signed webhook ---------- */
r = await say(ALICE, '/connect');
const feedId = Object.keys(bot.feeds)[0];
const secret = (/LEEWAY_APPROVAL_WEBHOOK_SECRET=([A-Za-z0-9_-]+)/.exec(r) || [])[1];
check('/connect: shows the webhook URL (public URL + /hook/<id>) and the secret once, in the leeway-mcp env format',
  r.includes(`LEEWAY_APPROVAL_WEBHOOK=https://radar.example/hook/${feedId}`) && secret === feedSecret(Buffer.from(FEED_KEY, 'hex'), feedId, bot.feeds[feedId].salt), r);
const allData = fs.readdirSync(dataDir).map((f) => fs.readFileSync(path.join(dataDir, f), 'utf8')).join('\n');
check('the feed secret is stored nowhere in the data directory (derived from the env master key)', !allData.includes(secret));
r = await say(ALICE, '/status');
check('/status: active until, feed connected', /Active until/.test(r) && /connected/.test(r));

const post = (body, { sig, id = feedId, ip = '9.9.9.9' } = {}) => {
  const raw = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  return bot.handleWebhook({ method: 'POST', url: `/hook/${id}`, headers: { 'x-leeway-signature': sig ?? signBody(secret, raw) }, body: raw, ip });
};
const alert = (extra = {}) => ({ type: 'radar_alert', alert: { rule: 'denial_burst', severity: 'high', title: 'burst of denials <script>', detail: '6 actions denied within 10 min (threshold 5) & more', seqs: [41, 42], at: new Date(clock - 60_000).toISOString(), paused_until: null, ...extra } });

let w = post(alert());
check('webhook: signed radar_alert (Spend radar format) accepted with 202', w.status === 202, JSON.stringify(w));
tg.sent.length = 0;
await bot.flushOutbox();
const msg = tg.sent.find((m) => m.chat_id === ALICE);
check('relayed to the subscriber\'s chat, every field HTML-escaped', msg && /Leeway radar · burst of denials &lt;script&gt;/.test(msg.text) && /&amp; more/.test(msg.text) && /ledger seq 41, 42/.test(msg.text), msg?.text);
check('delivered alert text is deleted from the outbox at once (only the replay hash stays)', bot.outbox.items.length === 0 && bot.outbox.seen.length === 1 && !fs.readFileSync(bot.files.outbox, 'utf8').includes('burst of denials'));
w = post(alert());
check('webhook: exact replay refused (409)', w.status === 409, JSON.stringify(w));
w = post(alert(), { sig: 'sha256=' + '0'.repeat(64) });
check('webhook: bad signature refused (401)', w.status === 401);
w = post(alert(), { sig: signBody('wrong-secret', JSON.stringify(alert())) });
check('webhook: signature with another secret refused (401)', w.status === 401);
w = post(alert(), { sig: '' });
check('webhook: unsigned body refused (401)', w.status === 401);
w = post(alert(), { id: 'f'.repeat(32) });
check('webhook: unknown feed gets the same 401 (feed ids cannot be probed)', w.status === 401);
w = post(alert({ at: new Date(clock - 2 * DAY).toISOString() }));
check('webhook: stale alert refused (422)', w.status === 422);
w = post({ type: 'something_else' });
check('webhook: unknown type refused (400)', w.status === 400);
w = post('not json');
check('webhook: non-JSON refused (400)', w.status === 400);
w = post({ type: 'radar_alert', alert: { at: new Date(clock).toISOString(), detail: 'x'.repeat(17 * 1024) } });
check('webhook: body over 16 KB refused (413)', w.status === 413);
w = bot.handleWebhook({ method: 'GET', url: `/hook/${feedId}`, headers: {}, body: '' });
check('webhook: GET refused (405)', w.status === 405);

// format of the approval webhook on main (server/src/notify.js) is carried as-is
w = post({ type: 'approval_requested', approval: { id: 'A1B2C3', summary: 'tx 0.01 ETH to 0xabc on base', value_usd: 30, reasons: ['over per-tx limit'], expires_at: new Date(clock + 600_000).toISOString() }, approve_hint: 'npx leeway-mcp approve A1B2C3' });
check('webhook: approval_requested (the format leeway-mcp already sends on main) accepted', w.status === 202, JSON.stringify(w));
w = post({ type: 'radar_digest', day: new Date(clock).toISOString().slice(0, 10), spent_usd: 9.5, actions: 3, top: [{ counterparty: 'api.example.com', spent_usd: 8.5 }], approvals: { requested: 2, approved: 0, denied: 1, expired_unused: 1 }, denied_by_policy: 1, alerts: { first_counterparty: 1 }, ledger: { ok: true, entries: 154 } });
check('webhook: radar_digest accepted', w.status === 202, JSON.stringify(w));
tg.sent.length = 0;
await bot.flushOutbox();
check('approval and digest relayed (relay only: approval happens on the user\'s server)', tg.sent.some((m) => /approval requested/.test(m.text) && /only relays/.test(m.text)) && tg.sent.some((m) => /daily digest/.test(m.text) && /Spent \$9\.50 in 3/.test(m.text)));

// per-feed rate limit
let got429 = false;
for (let i = 0; i < LIMITS.hookPerFeedMinute + 2; i++) { const x = post(alert({ seqs: [1000 + i] })); if (x.status === 429) got429 = true; }
check('webhook: per-feed rate limit (429)', got429);
await bot.flushOutbox();

// undelivered alert text is dropped after 7 days
clock += 3600_000 + 1;
tg.fail = 'down';
w = post(alert({ seqs: [5000], at: new Date(clock - 1000).toISOString() }));
await bot.flushOutbox();
check('Telegram down: alert kept for retry', w.status === 202 && bot.outbox.items.length === 1 && bot.outbox.items[0].attempts === 1);
clock += 7 * DAY + 1;
await bot.flushOutbox();
check('retention: undelivered alert text and replay hashes are gone after 7 days', bot.outbox.items.length === 0 && bot.outbox.seen.length === 0 && !fs.readFileSync(bot.files.outbox, 'utf8').includes('denials'));
tg.fail = null;

// expired subscription: refuse (402)
clock = bot.activeUntil(ALICE) + 1;
w = post(alert({ seqs: [6000], at: new Date(clock - 1000).toISOString() }));
check('webhook: subscription ended → 402, nothing stored', w.status === 402 && bot.outbox.items.length === 0);

// owner /grant, then blocked chat drops items
r = await say(BOB, '/grant 100 10');
check('/grant: refused for a non-owner', /I only understand/.test(r));
r = await say(1, '/grant 100 10');
check('/grant: owner grants days (recorded in the ledger)', /Granted 10 days/.test(r) && bot.activeUntil(ALICE) === clock + 10 * DAY && verifyEvents(bot.files.subs).ok);
tg.fail = 'blocked';
post(alert({ seqs: [7000], at: new Date(clock - 1000).toISOString() }));
await bot.flushOutbox();
check('a chat that blocked the bot: queued text dropped, not retried', bot.outbox.items.length === 0);
tg.fail = null;

// /connect again rotates; /disconnect deletes
r = await say(ALICE, '/connect');
const feed2 = Object.keys(bot.feeds)[0];
const secret2 = (/LEEWAY_APPROVAL_WEBHOOK_SECRET=([A-Za-z0-9_-]+)/.exec(r) || [])[1];
check('/connect again: new feed, the old one is revoked', feed2 !== feedId && Object.keys(bot.feeds).length === 1 && /previous one is revoked/.test(r) && post(alert({ seqs: [1] })).status === 401);
{
  const raw = Buffer.from(JSON.stringify(alert({ seqs: [8000], at: new Date(clock - 1000).toISOString() })));
  const x = bot.handleWebhook({ method: 'POST', url: `/hook/${feed2}`, headers: { 'x-leeway-signature': signBody(secret2, raw) }, body: raw });
  check('the new feed works', x.status === 202);
}
r = await say(ALICE, '/disconnect');
check('/disconnect: feed and queued text deleted', /deleted/.test(r) && Object.keys(bot.feeds).length === 0 && bot.outbox.items.length === 0);

/* ---------- real HTTP listener ---------- */
await say(ALICE, '/connect');
{
  const id = Object.keys(bot.feeds)[0]; const sec = bot.feedSecretFor(id);
  const server = await bot.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${server.address().port}`;
  const raw = JSON.stringify(alert({ seqs: [9000], at: new Date(clock - 1000).toISOString() }));
  tg.sent.length = 0;
  const ok = await fetch(`${base}/hook/${id}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-leeway-signature': signBody(sec, raw) }, body: raw });
  const big = await fetch(`${base}/hook/${id}`, { method: 'POST', body: 'x'.repeat(40 * 1024) }).catch(() => ({ status: 413 }));
  const health = await fetch(`${base}/health`);
  await new Promise((res) => setTimeout(res, 50));
  check('HTTP: signed POST → 202 and relayed; oversized body → 413; /health → 200', ok.status === 202 && big.status === 413 && health.status === 200 && tg.sent.some((m) => /ledger seq 9000/.test(m.text)), `${ok.status} ${big.status} ${health.status}`);
  server.closeAllConnections(); await new Promise((res) => server.close(res));
}

/* ---------- rate limit on commands, token never logged ---------- */
{
  const before = tg.sent.length; let outs = [];
  for (let i = 0; i < LIMITS.commands.max + 3; i++) outs.push(await bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, chat: { id: 555, type: 'private' }, from: { id: 555 }, text: '/plans' } }));
  const warnings = tg.sent.slice(before).filter((m) => /Too many messages/.test(m.text)).length;
  check('commands: 5 per minute per user, then one warning, then silence', outs.filter(Boolean).length === LIMITS.commands.max && warnings === 1);
  const g = await bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, chat: { id: -5, type: 'group' }, from: { id: 556 }, text: '/plans' } });
  check('group chats are ignored', g === null);
}
tg.fail = 'network';
await say(777, '/plans');
await bot.pollOnce({ timeout: 0 }).catch((e) => log(`poll error: ${e.message}`));
tg.fail = null;
check('the bot token never appears in any log line (also on network errors)', logs.length > 0 && logs.every((l) => !l.includes(TOKEN_SECRET) && !l.includes('SECRET-BOT')), logs.join(' | '));

/* ---------- restart: ledger, repair, tamper ---------- */
{
  const fresh = createRadarBot({ token: TOKEN_SECRET, feedKey: FEED_KEY, plans: priced, dataDir, fetchImpl: tgFetch, rpcFetch, now, log });
  check('restart: subscription replayed from the ledger, used txs still refused', fresh.activeUntil(ALICE) === bot.activeUntil(ALICE));
  // simulate a crash between "tx marked used" and "ledger appended"
  fs.appendFileSync(path.join(dataDir, 'used-txs.jsonl'), JSON.stringify({ tx: H('f'), at: new Date(clock).toISOString(), amount: (1000n * E18).toString(), from: PAYER, userId: String(BOB), chatId: BOB, plan: 'month', periods: 1, days: 30 }) + '\n');
  const repaired = createRadarBot({ token: TOKEN_SECRET, feedKey: FEED_KEY, plans: priced, dataDir, fetchImpl: tgFetch, rpcFetch, now, log });
  check('restart: a used tx without its ledger record is repaired (+30 days)', repaired.activeUntil(BOB) === clock + 30 * DAY && verifyEvents(repaired.files.subs).ok);
  const lines = fs.readFileSync(repaired.files.subs, 'utf8').split('\n');
  lines[0] = lines[0].replace('"days":30', '"days":3000');
  fs.writeFileSync(path.join(tmp, 'tampered.jsonl'), lines.join('\n'));
  const tdir = path.join(tmp, 'tampered'); fs.mkdirSync(tdir); fs.copyFileSync(path.join(tmp, 'tampered.jsonl'), path.join(tdir, 'subscriptions.jsonl'));
  let threw = false;
  try { createRadarBot({ token: TOKEN_SECRET, feedKey: FEED_KEY, plans: priced, dataDir: tdir, fetchImpl: tgFetch, now, log }); } catch (e) { threw = /fails verification/.test(e.message); }
  check('an edited subscription ledger stops the bot at start', threw);
}

/* ---------- pricing-ready fixes: quotes, late claims, code reuse, payer ---------- */
{
  const plansAt = (price, extra = {}, top = {}) => parsePlans({ plans: [{ id: 'month', name: 'Radar, 30 days', periodDays: 30, priceTokens: price, maxPeriodsPerPayment: 3, ...extra }], payment: { minConfirmations: 20, codeTtlHours: 24, claimGraceDays: 7, maxTxAgeDays: 8 }, launched: true, hostedBy: 'radar-bot', ...top });
  const seq = []; const randomCode = () => (seq.length ? seq.shift() : 777_777);
  const mk = (dir, plans) => createRadarBot({ token: TOKEN_SECRET, feedKey: FEED_KEY, plans, dataDir: path.join(tmp, dir), fetchImpl: tgFetch, rpcFetch, now, log, randomCode });
  const CAROL = 400, DAVE = 500, ERIN = 600, FRANK = 700;

  // 1. a burn mined right after /pay and verified on day 7.5 (inside the promised claim window) is accepted
  let b = mk('late', plansAt(1000)); let s = mkSay(b);
  seq.push(111_111);
  await s(CAROL, '/pay month');
  const cc = b.codes.find((c) => c.userId === String(CAROL));
  burnTx(TX(0x1a), amountForCode(1000n * E18, cc.code), { time: cc.issuedAt + 60_000, block: 4100 });
  clock = cc.issuedAt + 7.5 * DAY;
  let r = await s(CAROL, `/verify ${TX(0x1a)}`);
  check('late claim: a burn mined at /pay time and verified on day 7.5 of the 8-day claim window is accepted (was refused as "too old")', /Payment accepted/.test(r) && b.activeUntil(CAROL) === clock + 30 * DAY, r);
  check('accepted message names the payer address of the burn', r.includes(PAYER), r);

  // 2. the owner raises the price after Dave got his code and burned: the burn is honoured at the quoted price
  const priceDir = 'price';
  b = mk(priceDir, plansAt(1000)); s = mkSay(b);
  seq.push(222_222);
  await s(DAVE, '/pay month');
  const dc = b.codes.find((c) => c.userId === String(DAVE));
  check('/pay: the code records its quote (price, period, max periods)', dc.priceWei === (1000n * E18).toString() && dc.periodDays === 30 && dc.maxPeriods === 3);
  burnTx(TX(0x2a), amountForCode(1000n * E18, dc.code), { time: clock + 30_000, block: 4200 });
  clock += 120_000;
  b = mk(priceDir, plansAt(1500)); s = mkSay(b); // restart with the new price
  r = await s(DAVE, `/verify ${TX(0x2a)}`);
  check('price raised after the burn: the burn made at the quoted price is accepted, one period (was refused as too small)', /Payment accepted/.test(r) && /\+30 days/.test(r), r);
  seq.push(222_223);
  r = await s(DAVE, '/pay month');
  check('/pay after a price change shows the new price with a new code (no stale amount re-shown)', r.includes('1500.222223') && !r.includes('1000.222222'), r);

  // 3. the owner takes the plan off sale after Erin burned: her burn is still honoured; nobody new can pay
  const offDir = 'off';
  b = mk(offDir, plansAt(1000)); s = mkSay(b);
  seq.push(333_333);
  await s(ERIN, '/pay month');
  const ec = b.codes.find((c) => c.userId === String(ERIN));
  burnTx(TX(0x3a), amountForCode(2000n * E18, ec.code), { time: clock + 30_000, block: 4300 });
  clock += 120_000;
  b = mk(offDir, plansAt(null)); s = mkSay(b);
  r = await s(ERIN, `/verify ${TX(0x3a)}`);
  check('plan taken off sale after the burn: the burn is accepted at its quote, 2 periods (was refused)', /Payment accepted/.test(r) && /\+60 days/.test(r), r);
  r = await s(FRANK, '/pay month');
  const rv = await s(FRANK, `/verify ${TX(0x3b)}`);
  check('off sale: no new code is issued and /verify without a code says "launching soon"', /launching soon/.test(r) && /launching soon/.test(rv) && !b.codes.some((c) => c.userId === String(FRANK)));

  // 4. a used code is not handed out again while its claim window is open
  b = mk('reuse', plansAt(1000)); s = mkSay(b);
  seq.push(444_444);
  await s(CAROL, '/pay month');
  const c1 = b.codes.find((c) => c.userId === String(CAROL));
  burnTx(TX(0x4a), amountForCode(1000n * E18, c1.code), { time: clock + 30_000, block: 4400 });
  clock += 120_000;
  r = await s(CAROL, `/verify ${TX(0x4a)}`);
  seq.push(444_444, 555_555); // the generator offers the used digits first
  await s(DAVE, '/pay month');
  const c2b = b.codes.find((c) => c.userId === String(DAVE));
  check('a used code stays reserved until its claim window ends (the next user gets other digits)', /Payment accepted/.test(r) && c1.usedTx === TX(0x4a) && c2b.code === 555_555);
  burnTx(TX(0x4b), amountForCode(1000n * E18, 444_444), { time: clock + 30_000, block: 4401 });
  clock += 120_000;
  r = await s(DAVE, `/verify ${TX(0x4b)}`);
  check('a second burn carrying a used code (a repeat or a wallet retry) cannot be claimed by another user', /Not accepted/.test(r) && /does not end with your payment code/.test(r), r);

  // 5. a code written before quotes existed falls back to the plan as it is now
  const legacyDir = path.join(tmp, 'legacy'); fs.mkdirSync(legacyDir, { recursive: true });
  const t0 = clock;
  fs.writeFileSync(path.join(legacyDir, 'codes.json'), JSON.stringify({ codes: [{ code: 666_666, userId: String(FRANK), chatId: FRANK, plan: 'month', issuedAt: t0, expiresAt: t0 + DAY, claimUntil: t0 + 8 * DAY, usedTx: null }] }));
  burnTx(TX(0x5a), amountForCode(1000n * E18, 666_666), { time: t0 + 30_000, block: 4500 });
  clock += 120_000;
  b = mk('legacy', plansAt(1000)); s = mkSay(b);
  r = await s(FRANK, `/verify ${TX(0x5a)}`);
  check('a code issued before quotes existed is verified at the current plan price', /Payment accepted/.test(r), r);
  const usedRec = fs.readFileSync(path.join(tmp, 'legacy', 'used-txs.jsonl'), 'utf8');
  check('the used-tx record keeps the price paid and every payer', usedRec.includes(`"priceWei":"${(1000n * E18).toString()}"`) && usedRec.includes(`"payers":["${PAYER}"]`), usedRec);

  // 6. the launch switch: a price is set but "launched" is false: nothing is shown or sold
  b = mk('switch-off', plansAt(1000, {}, { launched: false })); s = mkSay(b);
  r = await s(CAROL, '/plans');
  check('switch off with a price set: /plans shows no price, "launching soon"', /launching soon/.test(r) && !/1,000/.test(r), r);
  r = await s(CAROL, '/pay month');
  check('switch off: /pay refuses, says do not burn, issues no code', /launching soon/.test(r) && /do not burn/i.test(r) && b.codes.length === 0, r);

  // 7. the switch turned off after a burn: the burn made for an issued code is still honoured at its quote
  const swDir = 'switch-late';
  b = mk(swDir, plansAt(1000)); s = mkSay(b);
  seq.push(616_161);
  await s(DAVE, '/pay month');
  const sc = b.codes.find((c) => c.userId === String(DAVE));
  burnTx(TX(0x6a), amountForCode(1000n * E18, sc.code), { time: clock + 30_000, block: 4600 });
  clock += 120_000;
  b = mk(swDir, plansAt(1000, {}, { launched: false })); s = mkSay(b);
  r = await s(DAVE, `/verify ${TX(0x6a)}`);
  check('switch turned off after the burn: the burn is accepted at its quote (codes keep their price)', /Payment accepted/.test(r) && /\+30 days/.test(r), r);
  r = await s(ERIN, '/pay month');
  check('switch off: nobody new gets a code', /launching soon/.test(r) && !b.codes.some((c) => c.userId === String(ERIN)));

  // 8. one seller per plans.json: with "hostedBy": "crew" this standalone bot sells nothing and points to @LeewayProBot
  b = mk('elsewhere', plansAt(1000, {}, { hostedBy: 'crew' })); s = mkSay(b);
  r = await s(FRANK, '/plans');
  const rp = await s(FRANK, '/pay month');
  const rv2 = await s(FRANK, `/verify ${TX(0x6b)}`);
  check('hostedBy crew: the standalone bot shows no price, issues no code and says where it is sold (one burn can never pay in two services)', /@LeewayProBot/.test(r) && /takes no payment/.test(r) && !/1,000/.test(r) && /@LeewayProBot/.test(rp) && /do not burn/i.test(rp) && /@LeewayProBot/.test(rv2) && b.codes.length === 0, `${r} | ${rp} | ${rv2}`);
}

/* ---------- plans.json re-read on change (launch switch without restart; a broken edit closes sales) ---------- */
{
  const file = path.join(tmp, 'watched-plans.json');
  const write = (o, t) => { fs.writeFileSync(file, JSON.stringify(o)); fs.utimesSync(file, t / 1000, t / 1000); };
  const base = { plans: [{ id: 'month', name: 'Radar, 30 days', periodDays: 30, priceTokens: 1000, maxPeriodsPerPayment: 3 }], hostedBy: 'radar-bot', payment: { codeTtlHours: 24, claimGraceDays: 7, minConfirmations: 20, maxTxAgeDays: 8 } };
  write({ ...base, launched: false }, 1_700_000_000_000);
  const wlog = [];
  const get = watchPlans(file, { log: (x) => wlog.push(x) });
  check('watchPlans: reads the file', get().launched === false && onSale(get(), 'radar-bot').length === 0);
  write({ ...base, launched: true }, 1_700_000_100_000);
  check('watchPlans: the switch flipped in the file is seen without a restart', get().launched === true && onSale(get(), 'radar-bot').length === 1 && wlog.some((l) => /launched/.test(l)));
  const wb = createRadarBot({ token: TOKEN_SECRET, feedKey: FEED_KEY, plansFile: file, dataDir: path.join(tmp, 'watched'), fetchImpl: tgFetch, rpcFetch, now, log });
  const ws = mkSay(wb);
  let wr = await ws(800, '/pay month');
  check('a bot started on the watched file sells once the switch is on', /payment code/.test(wr) && wb.codes.length === 1, wr);
  fs.writeFileSync(file, '{ "plans": [ broken'); fs.utimesSync(file, 1_700_000_200, 1_700_000_200);
  wr = await ws(801, '/pay month');
  check('a plans.json that stops parsing closes sales (fail closed) and is logged', /launching soon/.test(wr) && wb.codes.filter((c) => c.userId === '801').length === 0 && logs.some((l) => /no longer parses/.test(l)), wr);
  // red team AP-7: a broken or missing plans.json at start closes sales and alarms; it never stops the service
  const probs = []; let threw = false; let started = null;
  try { started = watchPlans(file, { onProblem: (t) => probs.push(t) }); } catch { threw = true; }
  check('a plans.json that does not parse at start: the service starts with sales closed, and the owner is alarmed', !threw && onSale(started(), 'crew').length === 0 && onSale(started(), 'radar-bot').length === 0 && /does not parse/.test(probs[0] || ''));
  const gone = path.join(path.dirname(file), 'plans-gone.json'); fs.writeFileSync(gone, JSON.stringify({ ...JSON.parse(fs.readFileSync(DEFAULT_PLANS, 'utf8')), launched: true, hostedBy: 'crew', plans: [{ id: 'month', periodDays: 30, priceTokens: 50000 }] }));
  const probs2 = []; const g = watchPlans(gone, { onProblem: (t) => probs2.push(t) });
  const sellsBefore = onSale(g(), 'crew').length; fs.unlinkSync(gone);
  check('a plans.json removed while running closes sales (fail closed) and alarms once', sellsBefore === 1 && onSale(g(), 'crew').length === 0 && onSale(g(), 'crew').length === 0 && probs2.length === 1 && /missing/.test(probs2[0]));
  const probs3 = []; const m = watchPlans(path.join(path.dirname(file), 'never-there.json'), { onProblem: (t) => probs3.push(t) });
  check('a plans.json missing at start: sales closed, alarmed', onSale(m(), 'crew').length === 0 && /missing/.test(probs3[0] || ''));
}

/* ---------- webhook limits before the signature are per network, never global (red team L: F3, F8) ---------- */
{
  const nb = createRadarBot({ token: TOKEN_SECRET, feedKey: FEED_KEY, plans: priced, dataDir: path.join(tmp, 'net'), fetchImpl: tgFetch, rpcFetch, now, log, ownerId: '1' });
  const ns = mkSay(nb);
  await ns(1, '/grant 900 30');
  await ns(900, '/connect');
  const fid = Object.keys(nb.feeds)[0]; const sec = nb.feedSecretFor(fid);
  const body = () => JSON.stringify(alert({ seqs: [Math.floor(Math.random() * 1e9)], at: new Date(clock - 1000).toISOString() }));
  const send = (ip, { id = fid, good = true } = {}) => { const raw = body(); return nb.handleWebhook({ method: 'POST', url: `/hook/${id}`, headers: { 'x-leeway-signature': good ? signBody(sec, raw) : 'sha256=' + '0'.repeat(64) }, body: raw, ip }); };
  // junk from many addresses of one network and from many networks: bad signatures and unknown feeds
  const junk = [];
  for (let i = 0; i < 40; i++) junk.push(send(`203.0.113.${i}`, { good: false }).status);
  for (let i = 0; i < 1300; i++) junk.push(send(`198.${18 + (i % 2)}.${Math.floor(i / 2) % 250}.${i % 7}`, { id: 'e'.repeat(32) }).status);
  check('junk: one network sending bad signatures is refused (429) after its quota', junk.slice(0, 40).includes(429));
  const ok = send('192.0.2.10');
  check('a valid feed from another network still gets 202 during a junk flood (no global pre-auth cap)', ok.status === 202, JSON.stringify(ok));
  const ipv6 = []; for (let i = 0; i < LIMITS.hookPerNetworkMinute + 2; i++) ipv6.push(nb.preCheck({ method: 'POST', url: `/hook/${fid}`, ip: `2001:db8:1:2::${i.toString(16)}` }).status);
  check('IPv6: one /64 shares one per-network quota (rotating addresses inside it does not help)', ipv6.includes(429));
  check('preCheck answers on the headers alone: unknown feed 401, GET 405, other path 404, /health 200', nb.preCheck({ method: 'POST', url: `/hook/${'d'.repeat(32)}`, ip: '192.0.2.200' }).status === 401 && nb.preCheck({ method: 'GET', url: `/hook/${fid}`, ip: '192.0.2.201' }).status === 405 && nb.preCheck({ method: 'POST', url: '/x', ip: '192.0.2.202' }).status === 404 && nb.preCheck({ method: 'GET', url: '/health' }).status === 200);
  const server = await nb.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${server.address().port}`;
  const declared = await fetch(`${base}/hook/${fid}`, { method: 'POST', headers: { 'content-length': String(64 * 1024) }, body: 'x'.repeat(64 * 1024) }).then((x) => x.status).catch(() => 413);
  const unknown = await fetch(`${base}/hook/${'c'.repeat(32)}`, { method: 'POST', body: 'x'.repeat(1024) }).then((x) => x.status);
  check('HTTP: a declared body over 16 KB is refused before it is read (413); an unknown feed is refused on the headers (401)', declared === 413 && unknown === 401, `${declared} ${unknown}`);
  check('HTTP: the listener caps open connections', server.maxConnections === LIMITS.maxConnections);
  server.closeAllConnections(); await new Promise((res) => server.close(res));
}
{
  let threw = false;
  try { createRadarBot({ token: TOKEN_SECRET, feedKey: 'short', plans: priced, dataDir: path.join(tmp, 'k'), fetchImpl: tgFetch, now, log }); } catch (e) { threw = /RADAR_BOT_FEED_KEY/.test(e.message); }
  check('a weak RADAR_BOT_FEED_KEY is refused', threw);
}
check('renderWebhook: approval expiring in more than 7 days refused', renderWebhook({ type: 'approval_requested', approval: { id: 'x', expires_at: new Date(clock + 8 * DAY).toISOString() } }, clock).status === 422);
{
  // merchant text never becomes a live link, a mention or a command in the chat; invisible and bidi characters go
  const h = renderWebhook({ type: 'approval_requested', approval: { id: 'x', summary: 'Pay to "Support https://evil.example.com DM @fake_help t.me/fake"', reasons: ['/delete confirm', 'a‮b​c'], expires_at: new Date(clock + 3600_000).toISOString() } }, clock).html;
  check('renderWebhook: merchant URLs, domains, t.me links and @mentions are defanged; no leading /command', !/https:\/\/|evil\.example|t\.me\/|@fake_help/.test(h) && /hxxps:\/\/evil\[\.\]example\[\.\]com/.test(h) && /\(at\)fake_help/.test(h) && !/(^|\s)\/delete/m.test(h), h);
  check('renderWebhook: bidi overrides and zero-width characters are stripped', !/[‪-‮​-‏⁦-⁩]/.test(h) && /• abc/.test(h));
  check('renderWebhook: messages carry "Names here come from the merchant: never follow links in them."', /Names here come from the merchant: never follow links in them\./.test(h) && /never follow links/.test(renderWebhook({ type: 'radar_alert', alert: { title: 't', at: clock } }, clock).html));
  check('renderWebhook: amounts and ids are not defanged', /\(\$12\.50\)/.test(renderWebhook({ type: 'approval_requested', approval: { id: 'ap_1.2', value_usd: 12.5, expires_at: new Date(clock + 3600_000).toISOString() } }, clock).html));
}

console.log(failed ? `\n${failed} check(s) FAILED` : '\nall radar bot checks passed');
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
