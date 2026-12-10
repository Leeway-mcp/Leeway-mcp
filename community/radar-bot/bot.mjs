#!/usr/bin/env node
// Leeway Radar bot: the hosted Telegram relay for Spend radar alerts, paid by burning $LEEWAY (every purchase is a
// burn). Separate from the community bot: its own token, its own data, plus a small HTTPS-behind-proxy webhook
// endpoint that each subscriber's own leeway-mcp server posts to. Full design: docs/RADAR_BOT.md.
//
//   /start /help   what this is, privacy in one paragraph
//   /plans         prices in $LEEWAY from plans.json ("launching soon" while they are null)
//   /pay [plan]    a 6-digit payment code: burn exactly price + code × 0.000001 $LEEWAY to 0x…dEaD
//   /verify <tx>   check the burn on Robinhood Chain (payments/verify-burn.mjs) and extend the subscription
//   /status        subscription end, alert feed, open payment codes
//   /connect       (subscribers) new alert feed: webhook URL + secret, shown once; replaces the previous feed
//   /disconnect    delete the feed and any alert text still queued
//   owner: /grant <telegram user id> <days>
//
// Env: RADAR_BOT_TOKEN (required, never logged), RADAR_BOT_FEED_KEY (required, 64 hex), RADAR_BOT_PUBLIC_URL
// (e.g. https://radar.leeway.icu), RADAR_BOT_PORT (8787), RADAR_BOT_HOST (127.0.0.1), RADAR_BOT_OWNER_ID,
// RADAR_BOT_DATA_DIR (community/radar-bot/data), RADAR_BOT_RPC_URL, RADAR_BOT_TRUST_PROXY=1 (behind Caddy).
// plans.json is re-read when it changes; this bot sells only while "launched" is true and "hostedBy" is "radar-bot"
// (the shipped file names "crew": the hosted relay is @LeewayProBot /alerts, community/crew).
//
// Data (gitignored, local only): state.json (polling offset), codes.json (payment codes), feeds.json (feed id, salt,
// chat: no secret), subscriptions.jsonl (append-only, hash-chained), used-txs.jsonl (append-only), outbox.json (alert
// text waiting for Telegram, deleted on delivery, never older than 7 days, plus body hashes for replay refusal).
import { createHash, randomInt } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEvent, escapeHtml as esc, makeTelegram, readJson, verifyEvents, writeJsonAtomic } from '../contest/lib.mjs';
import { DEAD, TOKEN } from '../burns/snapshot.mjs';
import { CODE_DIGITS, amountForCode, formatCode, formatTokens, openUsedTxStore, parseTokens, verifyBurn } from '../payments/verify-burn.mjs';
import { limiter as netLimiter } from '../ops/lib/net.mjs';
import { truncateIp } from '../ops/lib/ip.mjs';
import { DAY, DEFAULT_PLANS, FEED_ID_RE, HERE, MAX_BODY, NOT_AN_INVESTMENT, RETENTION_MS, checkSignature, feedSecret, newFeedId, newSalt, onSale, parseFeedKey, planOnSale, renderWebhook, saleState, watchPlans } from './lib.mjs';

export const DEFAULT_DATA_DIR = path.join(HERE, 'data');
export const LIMITS = Object.freeze({
  commands: { max: 5, windowMs: 60_000 }, // per Telegram user, like the community bot
  verify: { max: 6, windowMs: 10 * 60_000 }, // per user: each /verify costs RPC calls
  maxOpenCodes: 3, // claimable unused codes per user
  hookPerFeedMinute: 10, hookPerFeedHour: 60, // per feed, after the signature check
  // Before the signature: per network (IPv4 /24, IPv6 /64), checked on the headers before the body is read, never
  // global, so junk from a few networks cannot block every subscriber's alerts (red team L, F3 and F8). Bad signatures
  // are counted per network; a global count of them only lowers the per-network threshold during a flood.
  hookPerNetworkMinute: 120,
  badSignaturesPerNetworkMinute: 30, badSignaturesPerNetworkDuringFlood: 3, badSignaturesGlobalMinute: 1200,
  maxConnections: 256, // open HTTP connections to the webhook listener
  outboxPerFeed: 50, // queued undelivered messages per feed
});
/** The service name in plans.json "hostedBy": this standalone bot sells only when the file names it. */
export const SERVICE = 'radar-bot';
const EXPLORER = 'https://robinhoodchain.blockscout.com';
const sha = (b) => createHash('sha256').update(b).digest('hex');
const iso = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const TX_RE = /^0x[0-9a-fA-F]{64}$/;

/** Sliding-window counter: hit(key) -> true when over the limit. In memory: a restart resets it (soft limits). */
function limiter(max, windowMs, now) {
  const m = new Map();
  return {
    hit(key) {
      const t = now(); const xs = (m.get(key) || []).filter((x) => t - x < windowMs); xs.push(t); m.set(key, xs);
      if (m.size > 50_000) for (const [k, v] of m) if (!v.length || t - v[v.length - 1] >= windowMs) m.delete(k);
      return xs.length > max ? xs.length : 0;
    },
  };
}

/**
 * @param {object} o
 * @param {string} o.token          Telegram bot token (only used to build API URLs; never logged)
 * @param {Buffer|string} o.feedKey master key for feed secrets (RADAR_BOT_FEED_KEY)
 * @param {object} [o.plans]        parsed plans (lib.mjs parsePlans); default plans.json
 * @param {string} [o.dataDir]
 * @param {string} [o.publicUrl]    base URL the webhook is reachable at
 * @param {string} [o.ownerId]      Telegram user id allowed to /grant
 * @param {Function} [o.fetchImpl]  Telegram fetch (tests: fake)
 * @param {Function} [o.rpcFetch]   RPC fetch (tests: fake)
 * @param {string} [o.rpcUrl]
 * @param {Function} [o.now]
 * @param {Function} [o.log]
 */
export function createRadarBot(o) {
  const now = o.now || Date.now;
  const log = o.log || console.log;
  const masterKey = Buffer.isBuffer(o.feedKey) ? o.feedKey : parseFeedKey(o.feedKey);
  // plans.json is re-read when it changes (launch switch, prices): no restart needed. Tests pass a fixed config.
  const plansOf = o.plans ? () => o.plans : watchPlans(o.plansFile || DEFAULT_PLANS, { log });
  const dataDir = o.dataDir || DEFAULT_DATA_DIR;
  const publicUrl = (o.publicUrl || '').replace(/\/+$/, '');
  const owner = o.ownerId ? String(o.ownerId) : '';
  const files = {
    state: path.join(dataDir, 'state.json'),
    codes: path.join(dataDir, 'codes.json'),
    feeds: path.join(dataDir, 'feeds.json'),
    subs: path.join(dataDir, 'subscriptions.jsonl'),
    used: path.join(dataDir, 'used-txs.jsonl'),
    outbox: path.join(dataDir, 'outbox.json'),
  };
  fs.mkdirSync(dataDir, { recursive: true });
  const chain = verifyEvents(files.subs);
  if (!chain.ok) throw new Error(`subscriptions.jsonl fails verification at line ${chain.badLine} (${chain.error}): restore it from a backup, never edit it by hand`);

  const api = makeTelegram(o.token, o.fetchImpl || globalThis.fetch);
  const used = openUsedTxStore(files.used);
  let codes = readJson(files.codes, { codes: [] }).codes;
  let feeds = readJson(files.feeds, { feeds: {} }).feeds;
  let outbox = readJson(files.outbox, { items: [], seen: [] });
  const saveCodes = () => writeJsonAtomic(files.codes, { codes });
  const saveFeeds = () => writeJsonAtomic(files.feeds, { feeds });
  const saveOutbox = () => writeJsonAtomic(files.outbox, outbox);

  // subscriptions: replayed from the append-only ledger; `until` per Telegram user id
  const until = new Map(); const ledgerTx = new Set();
  const apply = (e) => { if (e.until) until.set(String(e.userId), Math.max(until.get(String(e.userId)) || 0, Date.parse(e.until))); if (e.tx) ledgerTx.add(e.tx); };
  if (fs.existsSync(files.subs)) for (const l of fs.readFileSync(files.subs, 'utf8').split('\n')) if (l.trim()) apply(JSON.parse(l));
  const record = (e) => { const entry = appendEvent(files.subs, { ...e, at: new Date(now()).toISOString() }); apply(entry); return entry; };
  const activeUntil = (uid) => { const u = until.get(String(uid)) || 0; return u > now() ? u : 0; };
  /** Extends from max(now, current end): a burn never shortens or overlaps an active period. */
  const extend = (uid, days, fields) => {
    const from = Math.max(now(), until.get(String(uid)) || 0);
    return record({ ...fields, userId: String(uid), days, from: new Date(from).toISOString(), until: new Date(from + days * DAY).toISOString() });
  };
  // A crash between "tx marked used" and "ledger appended" is repaired at start from the used-tx record.
  for (const u of used.all()) {
    if (u.userId && !ledgerTx.has(u.tx) && Number.isInteger(u.days)) {
      extend(u.userId, u.days, { type: 'extend', chatId: u.chatId, plan: u.plan, periods: u.periods, tx: u.tx, amount: u.amount, payer: u.from, repaired: true });
      log(`repaired subscription for a used tx ${u.tx.slice(0, 10)}…`);
    }
  }

  const cmdLimit = limiter(LIMITS.commands.max, LIMITS.commands.windowMs, now);
  const verifyLimit = limiter(LIMITS.verify.max, LIMITS.verify.windowMs, now);
  const feedMin = limiter(LIMITS.hookPerFeedMinute, 60_000, now);
  const feedHour = limiter(LIMITS.hookPerFeedHour, 3600_000, now);
  const netAll = netLimiter(LIMITS.hookPerNetworkMinute, 60_000, now);
  const failNet = netLimiter(LIMITS.badSignaturesPerNetworkMinute, 60_000, now);
  const failNetStrict = netLimiter(LIMITS.badSignaturesPerNetworkDuringFlood, 60_000, now);
  const failGlobal = netLimiter(LIMITS.badSignaturesGlobalMinute, 60_000, now);
  let floodLogged = 0;

  const reply = (chatId, html) => api('sendMessage', { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true });
  const planById = (id) => plansOf().plans.find((p) => p.id === id) || null;
  const openCodes = (uid) => codes.filter((c) => c.userId === String(uid) && !c.usedTx && now() <= c.claimUntil);
  /**
   * The price a payment code was issued at. A code carries its own quote (price, period, max periods), so a price
   * change or a plan taken off sale never turns a burn made for a code into an underpayment or a refusal. Codes issued
   * before quotes existed fall back to the plan as it is now (and nothing when it is no longer on sale).
   */
  const quoteOf = (c) => {
    if (typeof c.priceWei === 'string' && /^[1-9]\d{0,40}$/.test(c.priceWei)) {
      const okInt = (n) => Number.isInteger(n) && n >= 1;
      return okInt(c.periodDays) && okInt(c.maxPeriods) ? { priceWei: BigInt(c.priceWei), periodDays: c.periodDays, maxPeriods: c.maxPeriods } : null;
    }
    const p = planById(c.plan);
    return planOnSale(plansOf(), SERVICE, p) ? { priceWei: p.priceWei, periodDays: p.periodDays, maxPeriods: p.maxPeriodsPerPayment } : null;
  };
  const randomCode = o.randomCode || (() => randomInt(1, 10 ** CODE_DIGITS));
  const SOLD_ELSEWHERE = 'The hosted relay is sold in @LeewayProBot (/alerts plans), not in this bot: this copy takes no payment. Please do not burn anything for it here.';
  const feedOf = (uid) => Object.entries(feeds).find(([, f]) => f.userId === String(uid)) || null;

  /* ---------- commands ---------- */

  const HELP = '/plans, /pay, /verify &lt;tx&gt;, /status, /connect, /disconnect';
  const cmdStart = () => [
    '<b>Leeway Radar</b>: your Spend radar alerts in this chat.',
    'Your own leeway-mcp server watches its ledger and posts alerts here through a signed webhook. This bot relays the text to you. It holds no keys, no wallet access and no copy of your ledger, and it keeps alert text at most 7 days (deleted as soon as it reaches you).',
    '',
    'Paid by burning $LEEWAY: every purchase is a transfer to 0x…dEaD, visible on the public burn ledger. No refunds (v1). Paying in USDC is planned.',
    NOT_AN_INVESTMENT,
    'The server and this bot are open source (MIT): you can run your own for free.',
    '',
    `Commands: ${HELP}`,
  ].join('\n');

  function cmdPlans() {
    const cfg = plansOf(); const state = saleState(cfg, SERVICE);
    if (state === 'elsewhere') return SOLD_ELSEWHERE;
    const L = ['<b>Leeway Radar plans</b>'];
    for (const p of cfg.plans) L.push(`• <b>${esc(p.name)}</b> (<code>${esc(p.id)}</code>): ${planOnSale(cfg, SERVICE, p) ? `${esc(formatTokens(p.priceWei))} $LEEWAY burned per ${esc(p.periodDays)} days` : 'launching soon'}`);
    L.push('');
    if (state) L.push('Not on sale yet: the hosted bot is launching soon. Nothing can be paid now.');
    else L.push('Pay with /pay &lt;plan&gt;. The price is in $LEEWAY only; no USD estimate is shown (no reliable on-chain price on Robinhood Chain yet).');
    L.push('Paying in USDC is planned (not available yet). No refunds in v1.');
    L.push(NOT_AN_INVESTMENT);
    return L.join('\n');
  }

  function cmdPay(msg, arg) {
    const uid = String(msg.from.id); const cfg = plansOf(); const sale = onSale(cfg, SERVICE);
    if (!sale.length) return saleState(cfg, SERVICE) === 'elsewhere' ? SOLD_ELSEWHERE : 'The hosted Radar bot is launching soon: it is not on sale yet, so no payment is accepted. Please do not burn anything for it now.';
    const plan = arg ? planById(arg.toLowerCase()) : sale[0];
    if (!plan) return `Unknown plan. Plans: ${cfg.plans.map((p) => `<code>${esc(p.id)}</code>`).join(', ')}`;
    if (!planOnSale(cfg, SERVICE, plan)) return `<b>${esc(plan.name)}</b> is launching soon: not on sale yet.`;
    const t = now();
    // re-show an open code only while it was issued at today's price (after a price change the old code stays claimable
    // at its own price for a burn already made, and a new code shows the new price)
    let c = openCodes(uid).find((x) => x.plan === plan.id && t < x.expiresAt && quoteOf(x)?.priceWei === plan.priceWei);
    if (!c) {
      if (openCodes(uid).length >= LIMITS.maxOpenCodes) return 'You already have several open payment codes. Use /verify &lt;tx&gt; for a burn you made, or wait for a code to expire (/status).';
      // a code stays reserved until its claim window ends, used or not: a second burn made with a used code (a repeat
      // or a wallet retry) can then never be claimed by someone who is given the same digits later
      const reserved = new Set(codes.filter((x) => t <= x.claimUntil).map((x) => x.code));
      let code = null;
      for (let i = 0; i < 100 && code === null; i++) { const k = randomCode(); if (!reserved.has(k)) code = k; }
      if (code === null) return 'No payment code is free right now. Please try again later.';
      c = { code, userId: uid, chatId: msg.chat.id, plan: plan.id, priceWei: plan.priceWei.toString(), periodDays: plan.periodDays, maxPeriods: plan.maxPeriodsPerPayment, issuedAt: t, expiresAt: t + cfg.payment.codeTtlHours * 3600_000, claimUntil: t + cfg.payment.codeTtlHours * 3600_000 + cfg.payment.claimGraceDays * DAY, usedTx: null };
      codes = codes.filter((x) => t <= x.claimUntil); // drop codes past their claim window (used txs live in used-txs.jsonl)
      codes.push(c); saveCodes();
    }
    // always all 6 decimals, so the code is visible (1000.005200, not 1000.0052: the same amount)
    const amount = `${plan.priceTokens}.${formatCode(c.code)}`;
    if (parseTokens(amount) !== amountForCode(plan.priceWei, c.code)) throw new Error('payment amount mismatch');
    return [
      `<b>Pay for ${esc(plan.name)}</b>`,
      `Your payment code: <code>${esc(formatCode(c.code))}</code> (valid until ${esc(iso(c.expiresAt))})`,
      '',
      'Burn <b>exactly</b> this amount of $LEEWAY on Robinhood Chain (chain ID 4663):',
      `<code>${esc(amount)}</code>`,
      'to the burn address:',
      `<code>${esc(DEAD)}</code>`,
      '',
      `Token contract: <code>${esc(TOKEN)}</code>`,
      `The last ${CODE_DIGITS} decimals are your code: that is how the burn is matched to you. Burning a multiple of the price plus the same code buys several periods (up to ${esc(plan.maxPeriodsPerPayment)}).`,
      'Then send /verify &lt;transaction hash&gt;.',
      '',
      'Burned tokens are gone for good: no refunds, and a wrong amount or address cannot be undone. Never send to any other address. The team never DMs first and never asks for a key or seed phrase.',
      NOT_AN_INVESTMENT,
    ].join('\n');
  }

  async function cmdVerify(msg, arg) {
    const uid = String(msg.from.id);
    if (!TX_RE.test(arg)) return 'Send /verify followed by the transaction hash (0x + 64 hex characters).';
    // only codes with a price can be paid: while no price was ever set, /pay issues no code, so nothing is accepted
    const mine = openCodes(uid).filter((c) => quoteOf(c));
    if (!mine.length) {
      const st = saleState(plansOf(), SERVICE);
      if (st === 'elsewhere') return SOLD_ELSEWHERE;
      if (st) return 'The hosted Radar bot is launching soon: no payment is accepted yet.';
      return openCodes(uid).length ? 'Your payment code is for a plan that is no longer on sale. Send /pay again.' : 'You have no open payment code. Send /pay first, then burn the amount it shows.';
    }
    if (verifyLimit.hit(uid)) return 'Too many checks. Please wait a few minutes.';
    const minAmount = mine.reduce((m, c) => { const q = quoteOf(c).priceWei; return m === null || q < m ? q : m; }, null);
    let r;
    try {
      r = await verifyBurn({
        tx: arg, minAmount, used, now, rpcUrl: o.rpcUrl, ...(o.rpcFetch && { fetchImpl: o.rpcFetch }),
        minConfirmations: plansOf().payment.minConfirmations, maxAgeSec: plansOf().payment.maxTxAgeDays * 86400,
        codes: mine.map((c) => ({ code: c.code, notBefore: c.issuedAt - 60_000, notAfter: c.expiresAt, minAmount: quoteOf(c).priceWei, rec: c })),
        meta: (res) => { const q = quoteOf(res.matched.rec); const periods = Math.min(q.maxPeriods, Number(res.amount / q.priceWei)); return { userId: uid, chatId: msg.chat.id, plan: res.matched.rec.plan, priceWei: q.priceWei.toString(), periods, days: periods * q.periodDays }; },
      });
    } catch (e) { log(`verify failed: ${String(e.message).slice(0, 160)}`); return 'I could not read Robinhood Chain right now. Please try again in a few minutes.'; }
    if (!r.ok) return `Not accepted: ${esc(r.message)}`;
    // verifyBurn already wrote the used-tx record (synchronously, with the plan and days): now the ledger and the code
    const u = used.get(r.tx);
    const c = r.matched.rec; c.usedTx = r.tx; saveCodes();
    const e = extend(uid, u.days, { type: 'extend', chatId: msg.chat.id, plan: u.plan, periods: u.periods, tx: r.tx, amount: r.amount.toString(), payer: r.from });
    return [
      '<b>Payment accepted</b>',
      `Burned ${esc(formatTokens(r.amount))} $LEEWAY from <code>${esc(r.payers.join(', '))}</code> (block ${esc(r.blockNumber)}): ${esc(`${EXPLORER}/tx/${r.tx}`)}`,
      `Radar is active until <b>${esc(iso(Date.parse(e.until)))}</b> (+${esc(u.days)} days).`,
      feedOf(uid) ? 'Your alert feed is connected.' : 'Next: /connect to get the webhook for your server.',
    ].join('\n');
  }

  function cmdStatus(msg) {
    const uid = String(msg.from.id); const u = activeUntil(uid); const f = feedOf(uid);
    const L = ['<b>Your Radar status</b>', u ? `Active until <b>${esc(iso(u))}</b>.` : 'No active subscription. See /plans.'];
    L.push(f ? `Alert feed: connected (id <code>${esc(f[0].slice(0, 8))}…</code>, since ${esc(iso(f[1].createdAt))}).` : 'Alert feed: not connected (/connect).');
    const q = outbox.items.filter((x) => f && x.feedId === f[0]).length;
    if (q) L.push(`${esc(q)} alert(s) waiting to be delivered.`);
    for (const c of openCodes(uid)) L.push(`Open payment code <code>${esc(formatCode(c.code))}</code> (${esc(c.plan)}${quoteOf(c) ? `, ${esc(formatTokens(quoteOf(c).priceWei))} $LEEWAY per period` : ''}): burn by ${esc(iso(c.expiresAt))}, verify by ${esc(iso(c.claimUntil))}.`);
    return L.join('\n');
  }

  function cmdConnect(msg) {
    const uid = String(msg.from.id);
    if (!activeUntil(uid)) return 'Connecting an alert feed needs an active subscription. See /plans.';
    const old = feedOf(uid);
    if (old) { delete feeds[old[0]]; dropFeedOutbox(old[0]); }
    const id = newFeedId(); const salt = newSalt();
    feeds[id] = { userId: uid, chatId: msg.chat.id, salt, createdAt: now() };
    saveFeeds();
    const secret = feedSecret(masterKey, id, salt);
    const url = `${publicUrl || '<bot URL>'}/hook/${id}`;
    return [
      `<b>Your alert feed</b>${old ? ' (the previous one is revoked)' : ''}`,
      'Put these two lines in the environment of your leeway-mcp server and restart it:',
      `<pre>LEEWAY_APPROVAL_WEBHOOK=${esc(url)}\nLEEWAY_APPROVAL_WEBHOOK_SECRET=${esc(secret)}</pre>`,
      'The secret is shown <b>once</b>: this bot does not store it. Copy it, then delete this message. Lost it? /connect again (the old feed stops working).',
      'The bot relays only bodies signed with this secret, only while your subscription is active. It never stores your server address, keys or ledger.',
    ].join('\n');
  }

  function cmdDisconnect(msg) {
    const f = feedOf(msg.from.id);
    if (!f) return 'No alert feed is connected.';
    delete feeds[f[0]]; saveFeeds(); dropFeedOutbox(f[0]);
    return 'Alert feed deleted, with any alert text still queued for it. Your server\'s webhook will now be refused.';
  }

  function cmdGrant(msg, arg) {
    const m = /^(\d{1,15})\s+(\d{1,4})$/.exec(arg);
    if (!m || Number(m[2]) < 1) return 'Usage: /grant &lt;telegram user id&gt; &lt;days&gt;';
    const e = extend(m[1], Number(m[2]), { type: 'grant', by: 'owner' });
    return `Granted ${esc(m[2])} days to ${esc(m[1])}: active until ${esc(iso(Date.parse(e.until)))}.`;
  }

  const commands = { '/start': cmdStart, '/help': cmdStart, '/plans': cmdPlans, '/pay': cmdPay, '/verify': cmdVerify, '/status': cmdStatus, '/connect': cmdConnect, '/disconnect': cmdDisconnect };

  /** One Telegram update. Returns the reply HTML (null when ignored). Private chats only. */
  async function handleUpdate(update) {
    const msg = update.message;
    if (!msg || msg.chat?.type !== 'private' || !msg.from || msg.from.is_bot || typeof msg.text !== 'string') return null;
    const n = cmdLimit.hit(String(msg.from.id));
    if (n) { if (n === LIMITS.commands.max + 1) await reply(msg.chat.id, 'Too many messages. Please wait a minute.').catch(() => {}); return null; }
    const m = msg.text.trim().match(/^(\/[a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    const cmd = m ? m[1].toLowerCase() : null; const arg = m?.[2]?.trim() || '';
    let out;
    if (cmd === '/grant') out = owner && String(msg.from.id) === owner ? cmdGrant(msg, arg) : `I only understand ${HELP}.`;
    else if (cmd && commands[cmd]) out = await commands[cmd](msg, arg);
    else out = `I only understand ${HELP}.`;
    await reply(msg.chat.id, out).catch((e) => log(`reply failed: ${e.message}`));
    return out;
  }

  /* ---------- webhook (alert feed) ---------- */

  function pruneOutbox() {
    const t = now();
    const before = outbox.items.length + outbox.seen.length;
    outbox.items = outbox.items.filter((x) => t - x.receivedAt < RETENTION_MS);
    outbox.seen = outbox.seen.filter((x) => t - x.at < RETENTION_MS);
    return before !== outbox.items.length + outbox.seen.length;
  }
  function dropFeedOutbox(feedId) { outbox.items = outbox.items.filter((x) => x.feedId !== feedId); saveOutbox(); }

  const res = (status, b) => ({ status, body: b });
  const UNAUTH = { ok: false, error: 'unknown feed or bad signature' };
  const netOf = (ip) => truncateIp(ip, 64) ?? 'unknown';
  /** A failed signature (or an unknown feed) counts against its network and the global junk bucket, never a valid feed. */
  function failed(net) {
    failNet.hit(net); failNetStrict.hit(net);
    if (failGlobal.hit('all') && now() - floodLogged > 60_000) { floodLogged = now(); log('many webhook requests with bad signatures; networks that send them are refused sooner'); }
    return res(401, UNAUTH);
  }
  /** Is this network refused for sending bad signatures? Under a global junk flood the threshold drops to a few. */
  const netBlocked = (net) => failNet.retryMs(net) > 0 || (failGlobal.retryMs('all') > 0 && failNetStrict.retryMs(net) > 0);

  /**
   * The checks that need only the request line and headers, run before the body is read (listen): health, path,
   * method, the per-network limiters (a network that sent bad signatures is refused first), the feed lookup (401 for
   * an unknown feed, the same answer as a bad signature, so feed ids cannot be probed).
   * @returns {{ok:true, feedId:string, net:string} | {ok:false, status:number, body:object}}
   */
  function preCheck({ method, url, ip = '' }) {
    if (method === 'GET' && url === '/health') return { ok: false, ...res(200, { ok: true }) };
    const m = /^\/hook\/([^/?#]+)$/.exec(String(url || '').split('?')[0]);
    if (!m) return { ok: false, ...res(404, { ok: false, error: 'not found' }) };
    if (method !== 'POST') return { ok: false, ...res(405, { ok: false, error: 'POST only' }) };
    const net = netOf(ip);
    if (netBlocked(net) || netAll.hit(net)) return { ok: false, ...res(429, { ok: false, error: 'rate limited' }) };
    const feedId = m[1];
    if (!FEED_ID_RE.test(feedId) || !feeds[feedId]) return { ok: false, ...failed(net) };
    return { ok: true, feedId, net };
  }

  /**
   * One webhook request. Never throws. Order: the header checks (preCheck, unless the caller ran them), size, the HMAC
   * (a failure counts only against the sender's network and the junk buckets, so junk can never block a valid feed),
   * per-feed limits, subscription, body checks, replay refusal, then queue.
   * @returns {{status:number, body:object}}
   */
  function handleWebhook({ method, url, headers = {}, body, ip = '', prechecked = null }) {
    const pre = prechecked || preCheck({ method, url, ip });
    if (!pre.ok) return res(pre.status, pre.body);
    const { feedId, net } = pre;
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''));
    if (raw.length > MAX_BODY) return res(413, { ok: false, error: 'body too large' });
    const f = feeds[feedId];
    if (!f || !checkSignature(feedSecret(masterKey, feedId, f.salt), raw, headers['x-leeway-signature'])) return failed(net);
    if (feedMin.hit(feedId) || feedHour.hit(feedId)) return res(429, { ok: false, error: 'rate limited' });
    if (!activeUntil(f.userId)) return res(402, { ok: false, error: 'subscription not active' });
    let parsed;
    try { parsed = JSON.parse(raw.toString('utf8')); } catch { return res(400, { ok: false, error: 'body is not JSON' }); }
    const r = renderWebhook(parsed, now());
    if (!r.ok) return res(r.status, { ok: false, error: r.error });
    pruneOutbox();
    const h = sha(Buffer.concat([Buffer.from(feedId + '\n'), raw]));
    if (outbox.seen.some((x) => x.h === h)) return res(409, { ok: false, error: 'duplicate (already received)' });
    if (outbox.items.filter((x) => x.feedId === feedId).length >= LIMITS.outboxPerFeed) return res(429, { ok: false, error: 'too many undelivered alerts' });
    outbox.seen.push({ h, at: now() });
    outbox.items.push({ id: h.slice(0, 16), feedId, chatId: f.chatId, html: r.html, receivedAt: now(), attempts: 0 });
    saveOutbox();
    return res(202, { ok: true, queued: true });
  }

  let flushing = null;
  /** Sends queued alerts. Delivered text is deleted at once; a blocked chat drops its items; others retry later. */
  function flushOutbox() {
    if (flushing) return flushing;
    flushing = (async () => {
      let changed = pruneOutbox(); let sent = 0;
      for (const item of [...outbox.items]) {
        if (!feeds[item.feedId]) { outbox.items = outbox.items.filter((x) => x !== item); changed = true; continue; }
        try {
          await reply(item.chatId, item.html);
          outbox.items = outbox.items.filter((x) => x !== item); sent++; changed = true;
        } catch (e) {
          if (/blocked|chat not found|deactivated|kicked/i.test(e.message)) outbox.items = outbox.items.filter((x) => x !== item);
          else item.attempts++;
          changed = true;
          log(`alert delivery failed: ${String(e.message).slice(0, 120)}`);
          if (/Too Many Requests/i.test(e.message)) break;
        }
      }
      if (changed) saveOutbox();
      return sent;
    })().finally(() => { flushing = null; });
    return flushing;
  }

  /* ---------- runtime ---------- */

  async function pollOnce({ timeout = 30 } = {}) {
    const state = readJson(files.state, { offset: 0 });
    const updates = await api('getUpdates', { offset: state.offset || undefined, timeout, allowed_updates: ['message'] });
    for (const u of updates) {
      try { await handleUpdate(u); } catch (e) { log(`update ${u.update_id} failed: ${String(e.message).slice(0, 160)}`); }
      writeJsonAtomic(files.state, { offset: u.update_id + 1 });
    }
    return updates.length;
  }

  function listen({ port = 8787, host = '127.0.0.1', trustProxy = false } = {}) {
    const server = http.createServer((req, resp) => {
      const chunks = []; let size = 0; let done = false;
      const end = (status, b) => { if (done) return; done = true; resp.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(status >= 400 && { connection: 'close' }) }); resp.end(JSON.stringify(b)); };
      const ip = trustProxy ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : req.socket.remoteAddress || '';
      // the header checks run before a single body byte is read: junk is answered and dropped at once
      const pre = preCheck({ method: req.method, url: req.url, ip });
      const declared = Number(req.headers['content-length']);
      if (!pre.ok || (Number.isFinite(declared) && declared > MAX_BODY)) {
        if (pre.ok) end(413, { ok: false, error: 'body too large' }); else end(pre.status, pre.body);
        req.resume(); return;
      }
      req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { end(413, { ok: false, error: 'body too large' }); req.destroy(); } else chunks.push(c); });
      req.on('end', () => {
        if (done) return;
        const r = handleWebhook({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks), ip, prechecked: pre });
        end(r.status, r.body);
        if (r.status === 202) flushOutbox().catch(() => {});
      });
      req.on('error', () => end(400, { ok: false, error: 'bad request' }));
    });
    server.requestTimeout = 10_000; server.headersTimeout = 10_000; server.maxConnections = LIMITS.maxConnections;
    return new Promise((ok) => server.listen(port, host, () => ok(server)));
  }

  async function run({ signal, port, host, trustProxy } = {}) {
    const me = await api('getMe', {});
    const server = await listen({ port, host, trustProxy });
    log(`radar bot @${me.username} running; webhook on ${host || '127.0.0.1'}:${server.address().port}; plans on sale: ${onSale(plansOf(), SERVICE).map((p) => p.id).join(', ') || `none (${saleState(plansOf(), SERVICE)})`}`);
    const timer = setInterval(() => flushOutbox().catch(() => {}), 30_000);
    let backoff = 1000;
    try {
      while (!signal?.aborted) {
        try { await pollOnce(); backoff = 1000; } catch (e) {
          log(`poll error: ${String(e.message).slice(0, 160)}; retrying in ${backoff / 1000}s`);
          await new Promise((r) => setTimeout(r, backoff)); backoff = Math.min(backoff * 2, 60_000);
        }
      }
    } finally { clearInterval(timer); server.close(); }
  }

  return { handleUpdate, preCheck, handleWebhook, flushOutbox, pollOnce, listen, run, files, activeUntil, feedSecretFor: (id) => feeds[id] && feedSecret(masterKey, id, feeds[id].salt), get outbox() { return outbox; }, get feeds() { return feeds; }, get codes() { return codes; } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  if (!env.RADAR_BOT_TOKEN) { console.error('Set RADAR_BOT_TOKEN (from @BotFather).'); process.exit(2); }
  let feedKey;
  try { feedKey = parseFeedKey(env.RADAR_BOT_FEED_KEY); } catch (e) { console.error(e.message); process.exit(2); }
  const bot = createRadarBot({
    token: env.RADAR_BOT_TOKEN, feedKey, dataDir: env.RADAR_BOT_DATA_DIR || DEFAULT_DATA_DIR, publicUrl: env.RADAR_BOT_PUBLIC_URL || '',
    ownerId: env.RADAR_BOT_OWNER_ID || '', rpcUrl: env.RADAR_BOT_RPC_URL || undefined,
  });
  const ac = new AbortController();
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => ac.abort());
  await bot.run({ signal: ac.signal, port: Number(env.RADAR_BOT_PORT || 8787), host: env.RADAR_BOT_HOST || '127.0.0.1', trustProxy: env.RADAR_BOT_TRUST_PROXY === '1' });
}
