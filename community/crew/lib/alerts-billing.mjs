// Agent alerts for people who are not crew: the burn-to-pay path of the Radar bot (docs/RADAR_BOT.md), moved into the
// Crew service. Crew members never need it: the hosted relay is included with an active pass (lib/alerts.mjs).
//
// Same rules as community/radar-bot: plans and prices from radar-bot/plans.json (null = "launching soon", nothing can
// be paid), a 6-digit payment code carried in the last decimals of the burned amount, the burn checked on Robinhood
// Chain by payments/verify-burn.mjs (receipt, $LEEWAY to 0x…dEaD, amount, confirmations, age, code window, never used
// before), and an append-only, hash-chained subscription ledger. The difference: codes live in crew.db
// (alert_pay_codes, deleted by /delete and after their claim window), and the commands are /alerts plans, /alerts pay
// and /alerts verify on @LeewayProBot.
//
// Data (in the crew data directory, gitignored): alerts-billing/subscriptions.jsonl (append-only, hash-chained:
// Telegram user id, plan, tx, amount, payer, period) and alerts-billing/used-txs.jsonl (append-only). Both are the
// payment record and are kept for the life of the service; /delete does not remove them (privacy.html#crew says so).
import { createHmac, randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GENESIS, canonical, escapeHtml as esc, hashOf } from '../../contest/lib.mjs';
import { DEAD, TOKEN } from '../../burns/snapshot.mjs';
import { CODE_DIGITS, amountForCode, formatCode, formatTokens, openUsedTxStore, parseTokens, verifyBurn } from '../../payments/verify-burn.mjs';
import { limiter } from '../../ops/lib/net.mjs';
import { DAY, DEFAULT_PLANS, NOT_AN_INVESTMENT, onSale, planOnSale, saleState, watchPlans } from '../../radar-bot/lib.mjs';

/** The service name in radar-bot/plans.json "hostedBy": this service sells only when the file names it. */
export const SERVICE = 'crew';

export const BILLING_LIMITS = Object.freeze({ verify: { max: 6, windowMs: 10 * 60_000 }, maxOpenCodes: 3 });
const EXPLORER = 'https://robinhoodchain.blockscout.com';
const TX_RE = /^0x[0-9a-fA-F]{64}$/;
const iso = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

/* ---------- the payment ledger: append-only, chained, keyed when CREW_LEDGER_KEY is set ---------- */
/** CREW_LEDGER_KEY: 64+ hex characters (openssl rand -hex 32), or null when unset. Throws on a malformed key. */
export function ledgerKeyOf(v) {
  if (Buffer.isBuffer(v)) return v;
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (!/^[0-9a-fA-F]{64,}$/.test(s)) throw new Error('CREW_LEDGER_KEY must be at least 64 hex characters (openssl rand -hex 32)');
  return Buffer.from(s, 'hex');
}
/**
 * The link of one entry: HMAC-SHA256(key, canonical entry) when keyed, so whoever can write the data directory but
 * not read the environment cannot forge or rewrite the chain; plain SHA-256 otherwise (start-up warns).
 */
const linkOf = (key, entry) => (key ? createHmac('sha256', key).update(canonical(entry)).digest('hex') : hashOf(entry));
const readLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()) : []);
/** -> { ok, entries } | { ok: false, badLine, error } */
export function verifyLedger(file, key) {
  const lines = readLines(file);
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    let e;
    try { e = JSON.parse(lines[i]); } catch { return { ok: false, badLine: i + 1, error: 'not JSON' }; }
    const { hash, ...rest } = e;
    if (e.seq !== i + 1) return { ok: false, badLine: i + 1, error: 'seq out of order' };
    if (e.prev !== prev) return { ok: false, badLine: i + 1, error: 'prev mismatch' };
    if (!!e.keyed !== !!key) return { ok: false, badLine: i + 1, error: key ? 'an unkeyed entry in a keyed ledger' : 'a keyed entry: set CREW_LEDGER_KEY to check it' };
    if (hash !== linkOf(key, rest)) return { ok: false, badLine: i + 1, error: 'hash mismatch' };
    prev = hash;
  }
  return { ok: true, entries: lines.length };
}
function appendLedger(file, key, event) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = readLines(file);
  const last = lines.length ? JSON.parse(lines[lines.length - 1]) : null;
  const entry = { seq: (last?.seq ?? 0) + 1, ...event, keyed: !!key, prev: last?.hash ?? GENESIS };
  entry.hash = linkOf(key, entry);
  fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
  return entry;
}

/**
 * @param {object} o
 * @param {object} o.store      the crew store (alert_pay_codes)
 * @param {string} o.dataDir    the crew data directory; the payment record goes to <dataDir>/alerts-billing/
 * @param {object} [o.plans]    parsed plans (radar-bot/lib.mjs parsePlans), fixed (tests); default radar-bot/plans.json,
 *                              re-read when it changes (the launch switch and prices need no restart)
 * @param {string} [o.plansFile] another plans file to watch
 * @param {string} [o.rpcUrl]   Robinhood Chain RPC for the burn check
 * @param {Function} [o.rpcFetch] fetch for the RPC (tests: fake)
 * @param {Buffer|string} [o.ledgerKey] CREW_LEDGER_KEY: keys the payment ledger chain (HMAC); unset = plain hashes, with a warning
 */
export function createAlertsBilling(o) {
  const { store } = o;
  const now = o.now || Date.now;
  const log = o.log || (() => {});
  const plansOf = o.plans ? () => o.plans : watchPlans(o.plansFile || DEFAULT_PLANS, { log });
  const dir = path.join(o.dataDir, 'alerts-billing');
  const files = { subs: path.join(dir, 'subscriptions.jsonl'), used: path.join(dir, 'used-txs.jsonl') };
  fs.mkdirSync(dir, { recursive: true });
  const ledgerKey = ledgerKeyOf(o.ledgerKey);
  if (!ledgerKey) log('alerts billing: CREW_LEDGER_KEY is not set: the payment ledger is chained with plain SHA-256, so anyone who can write the data directory could rewrite it. Set it before the first payment.');
  const chain = verifyLedger(files.subs, ledgerKey);
  if (!chain.ok) throw new Error(`alerts-billing/subscriptions.jsonl fails verification at line ${chain.badLine} (${chain.error}): restore it from a backup, never edit it by hand`);
  const used = openUsedTxStore(files.used);
  const verifyLimit = limiter(BILLING_LIMITS.verify.max, BILLING_LIMITS.verify.windowMs, now);

  // subscriptions, replayed from the append-only ledger: `until` per Telegram user id
  const until = new Map(); const ledgerTx = new Set();
  const apply = (e) => { if (e.until) until.set(String(e.userId), Math.max(until.get(String(e.userId)) || 0, Date.parse(e.until))); if (e.tx) ledgerTx.add(e.tx); };
  if (fs.existsSync(files.subs)) for (const l of fs.readFileSync(files.subs, 'utf8').split('\n')) if (l.trim()) apply(JSON.parse(l));
  const record = (e) => { const entry = appendLedger(files.subs, ledgerKey, { ...e, at: new Date(now()).toISOString() }); apply(entry); return entry; };
  /** Extends from max(now, current end): a burn never shortens or overlaps a paid period. */
  const extend = (uid, days, fields) => {
    const from = Math.max(now(), until.get(String(uid)) || 0);
    return record({ ...fields, userId: String(uid), days, from: new Date(from).toISOString(), until: new Date(from + days * DAY).toISOString() });
  };
  // A crash between "tx marked used" and "ledger appended" is repaired at start from the used-tx record.
  for (const u of used.all()) {
    if (u.userId && !ledgerTx.has(u.tx) && Number.isInteger(u.days)) {
      extend(u.userId, u.days, { type: 'extend', plan: u.plan, periods: u.periods, tx: u.tx, amount: u.amount, payer: u.from, repaired: true });
      log(`alerts billing: repaired a paid period for a used tx ${u.tx.slice(0, 10)}…`);
    }
  }

  /** End of the burn-paid period (ms), or 0 when none is running. */
  const activeUntil = (tgUserId) => { const u = until.get(String(tgUserId)) || 0; return u > now() ? u : 0; };
  const planById = (id) => plansOf().plans.find((p) => p.id === id) || null;
  const openCodes = (tg) => store.payCodesOf(tg).filter((c) => !c.usedTx && now() <= c.claimUntil);
  /**
   * The price a payment code was issued at. A code carries its own quote (price, period, max periods), so a price
   * change, a plan taken off sale or the launch switch turned off never turns a burn made for the code into an
   * underpayment or a refusal. A code stored before quotes existed falls back to the plan while it is on sale.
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
  const SOLD_ELSEWHERE = 'The paid relay is not sold in this bot: it takes no payment here. Please do not burn anything for it.';

  function plansText() {
    const cfg = plansOf(); const state = saleState(cfg, SERVICE);
    const L = ['<b>Agent alerts without Crew Pass: plans</b>', 'Crew members get the hosted relay included (/crew). Everyone else can pay for it by burning $LEEWAY:'];
    for (const p of cfg.plans) L.push(`• <b>${esc(p.name)}</b> (<code>${esc(p.id)}</code>): ${planOnSale(cfg, SERVICE, p) ? `${esc(formatTokens(p.priceWei))} $LEEWAY burned per ${esc(p.periodDays)} days` : 'launching soon'}`);
    L.push('');
    if (state === 'elsewhere') L.push(SOLD_ELSEWHERE);
    else if (state) L.push('Not on sale yet: the paid relay is launching soon. Nothing can be paid now.');
    else L.push('Pay with /alerts pay &lt;plan&gt;. The price is in $LEEWAY only; no USD estimate is shown (no reliable on-chain price on Robinhood Chain yet).');
    L.push('Burned tokens are gone for good: no refunds. The relay code is open source (MIT): you can also run your own for free.');
    L.push(NOT_AN_INVESTMENT);
    return L.join('\n');
  }

  function pay({ tgUserId, chatId }, arg) {
    const uid = String(tgUserId); const cfg = plansOf(); const sale = onSale(cfg, SERVICE);
    if (!sale.length) return saleState(cfg, SERVICE) === 'elsewhere' ? SOLD_ELSEWHERE : 'The paid relay is launching soon: it is not on sale yet, so no payment is accepted. Please do not burn anything for it now. Crew members get agent alerts included (/crew).';
    const plan = arg ? planById(String(arg).toLowerCase()) : sale[0];
    if (!plan) return `Unknown plan. Plans: ${cfg.plans.map((p) => `<code>${esc(p.id)}</code>`).join(', ')}`;
    if (!planOnSale(cfg, SERVICE, plan)) return `<b>${esc(plan.name)}</b> is launching soon: not on sale yet.`;
    const t = now();
    // re-show an open code only while it was issued at today's price (after a price change the old code stays claimable
    // at its own price for a burn already made, and a new code shows the new price)
    let c = openCodes(uid).find((x) => x.plan === plan.id && t < x.expiresAt && quoteOf(x)?.priceWei === plan.priceWei);
    if (!c) {
      if (openCodes(uid).length >= BILLING_LIMITS.maxOpenCodes) return 'You already have several open payment codes. Use /alerts verify &lt;tx&gt; for a burn you made, or wait for a code to expire (/alerts).';
      const reserved = store.reservedPayCodes(t); // used codes included, until their claim window ends
      let code = null;
      for (let i = 0; i < 100 && code === null; i++) { const k = randomCode(); if (!reserved.has(k)) code = k; }
      if (code === null) return 'No payment code is free right now. Please try again later.';
      const expiresAt = t + cfg.payment.codeTtlHours * 3600_000;
      c = store.addPayCode({ code, tgUserId: uid, chatId: String(chatId), plan: plan.id, issuedAt: t, expiresAt, claimUntil: expiresAt + cfg.payment.claimGraceDays * DAY, priceWei: plan.priceWei.toString(), periodDays: plan.periodDays, maxPeriods: plan.maxPeriodsPerPayment });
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
      'Then send /alerts verify &lt;transaction hash&gt;.',
      '',
      'Burned tokens are gone for good: no refunds, and a wrong amount or address cannot be undone. Never send to any other address. The team never DMs first and never asks for a key or seed phrase.',
      NOT_AN_INVESTMENT,
    ].join('\n');
  }

  async function verify({ tgUserId, chatId }, arg) {
    const uid = String(tgUserId);
    if (!TX_RE.test(arg)) return 'Send /alerts verify followed by the transaction hash (0x + 64 hex characters).';
    // only codes with a quote can be paid: while nothing was ever on sale, /alerts pay issues no code
    const mine = openCodes(uid).filter((c) => quoteOf(c));
    if (!mine.length) {
      const st = saleState(plansOf(), SERVICE);
      if (st === 'elsewhere') return SOLD_ELSEWHERE;
      if (st) return 'The paid relay is launching soon: no payment is accepted yet.';
      return openCodes(uid).length ? 'Your payment code is for a plan that is no longer on sale. Send /alerts pay again.' : 'You have no open payment code. Send /alerts pay first, then burn the amount it shows.';
    }
    if (verifyLimit.hit(uid)) return 'Too many checks. Please wait a few minutes.';
    const minAmount = mine.reduce((m, c) => { const q = quoteOf(c).priceWei; return m === null || q < m ? q : m; }, null);
    const cfg = plansOf();
    let r;
    try {
      r = await verifyBurn({
        tx: arg, minAmount, used, now, ...(o.rpcUrl && { rpcUrl: o.rpcUrl }), ...(o.rpcFetch && { fetchImpl: o.rpcFetch }),
        minConfirmations: cfg.payment.minConfirmations, maxAgeSec: cfg.payment.maxTxAgeDays * 86400,
        codes: mine.map((c) => ({ code: c.code, notBefore: c.issuedAt - 60_000, notAfter: c.expiresAt, minAmount: quoteOf(c).priceWei, rec: c })),
        meta: (res) => { const q = quoteOf(res.matched.rec); const periods = Math.min(q.maxPeriods, Number(res.amount / q.priceWei)); return { userId: uid, plan: res.matched.rec.plan, priceWei: q.priceWei.toString(), periods, days: periods * q.periodDays }; },
      });
    } catch (e) { log(`alerts billing: verify failed: ${String(e.message).slice(0, 160)}`); return 'I could not read Robinhood Chain right now. Please try again in a few minutes.'; }
    if (!r.ok) return `Not accepted: ${esc(r.message)}`;
    // verifyBurn already wrote the used-tx record (synchronously, with the plan and days): now the code and the ledger
    const u = used.get(r.tx);
    store.usePayCode(r.matched.rec.id, r.tx);
    const e = extend(uid, u.days, { type: 'extend', plan: u.plan, periods: u.periods, tx: r.tx, amount: r.amount.toString(), payer: r.from });
    store.audit('alerts.burn_paid', store.getMemberByTg(uid)?.id ?? null, `days=${u.days}`);
    return [
      '<b>Payment accepted</b>',
      `Burned ${esc(formatTokens(r.amount))} $LEEWAY from <code>${esc(r.payers.join(', '))}</code> (block ${esc(r.blockNumber)}): ${esc(`${EXPLORER}/tx/${r.tx}`)}`,
      `Agent alerts are paid until <b>${esc(iso(Date.parse(e.until)))}</b> (+${esc(u.days)} days).`,
      'Next: /alerts to connect your server (or check your feed).',
    ].join('\n');
  }

  /** Owner: /alerts grant <telegram user id> <days> (beta testers). Recorded in the ledger as type grant. */
  function grant(arg) {
    const m = /^(\d{1,15})\s+(\d{1,4})$/.exec(String(arg).trim());
    if (!m || Number(m[2]) < 1) return 'Usage: /alerts grant &lt;telegram user id&gt; &lt;days&gt;';
    const e = extend(m[1], Number(m[2]), { type: 'grant', by: 'owner' });
    return `Granted ${esc(m[2])} days of agent alerts to ${esc(m[1])}: paid until ${esc(iso(Date.parse(e.until)))}.`;
  }

  /** Lines for /alerts: the burn-paid period and open codes. */
  function statusLines(tgUserId) {
    const L = []; const u = activeUntil(tgUserId);
    if (u) L.push(`Burn-paid period: until <b>${esc(iso(u))}</b>.`);
    for (const c of openCodes(tgUserId)) { const q = quoteOf(c); L.push(`Open payment code <code>${esc(formatCode(c.code))}</code> (${esc(c.plan)}${q ? `, ${esc(formatTokens(q.priceWei))} $LEEWAY per period` : ''}): burn by ${esc(iso(c.expiresAt))}, verify by ${esc(iso(c.claimUntil))}.`); }
    return L;
  }

  /** Has this Telegram user a running paid period or an open payment code? (they keep /alerts after the switch goes off) */
  const engaged = (tgUserId) => activeUntil(tgUserId) > 0 || openCodes(tgUserId).length > 0;

  return { activeUntil, engaged, plansText, pay, verify, grant, statusLines, onSale: () => onSale(plansOf(), SERVICE).length > 0, saleState: () => saleState(plansOf(), SERVICE), files, verifyLedger: () => verifyLedger(files.subs, ledgerKey), keyed: !!ledgerKey };
}
