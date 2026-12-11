// Radar bot helpers: plans config, per-subscriber webhook secrets, webhook body checks and alert rendering.
// Nothing here touches the network or the disk except loadPlans.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeHtml as esc } from '../contest/lib.mjs';
import { parseTokens } from '../payments/verify-burn.mjs';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PLANS = path.join(HERE, 'plans.json');
export const DAY = 24 * 3600_000;
export const RETENTION_MS = 7 * DAY; // alert text and replay hashes are kept at most this long
export const MAX_BODY = 16 * 1024;
export const FEED_ID_RE = /^[0-9a-f]{32}$/;

/* ---------- plans ---------- */

/**
 * plans.json -> { plans: [{ id, name, periodDays, priceWei|null, priceTokens|null, maxPeriodsPerPayment }], payment,
 * launched, hostedBy, usdEstimate }.
 * Throws with a clear message on a malformed file. priceTokens must be a whole number of tokens (the payment code uses
 * the 6 decimals below the token) or null (not on sale).
 */
export function parsePlans(raw) {
  const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!j || !Array.isArray(j.plans) || !j.plans.length) throw new Error('plans.json: "plans" must be a non-empty list');
  const ids = new Set();
  const plans = j.plans.map((p, i) => {
    const where = `plans.json: plan #${i + 1}`;
    if (!p || typeof p.id !== 'string' || !/^[a-z0-9-]{1,20}$/.test(p.id) || ids.has(p.id)) throw new Error(`${where}: id must be unique, a-z 0-9 -`);
    ids.add(p.id);
    if (!Number.isInteger(p.periodDays) || p.periodDays < 1 || p.periodDays > 3650) throw new Error(`${where}: periodDays must be 1..3650`);
    const maxP = p.maxPeriodsPerPayment ?? 1;
    if (!Number.isInteger(maxP) || maxP < 1 || maxP > 100) throw new Error(`${where}: maxPeriodsPerPayment must be 1..100`);
    let priceWei = null;
    if (p.priceTokens !== null && p.priceTokens !== undefined) {
      const s = String(p.priceTokens);
      if (!/^[1-9]\d{0,14}$/.test(s)) throw new Error(`${where}: priceTokens must be null or a whole number of $LEEWAY above 0`);
      priceWei = parseTokens(s);
    }
    return { id: p.id, name: String(p.name || p.id).slice(0, 60), periodDays: p.periodDays, priceTokens: priceWei === null ? null : String(p.priceTokens), priceWei, maxPeriodsPerPayment: maxP };
  });
  const pay = j.payment || {};
  const num = (v, def, min, max, k) => { const n = v ?? def; if (typeof n !== 'number' || !(n >= min && n <= max)) throw new Error(`plans.json: payment.${k} must be ${min}..${max}`); return n; };
  const payment = {
    codeTtlHours: num(pay.codeTtlHours, 24, 1, 168, 'codeTtlHours'),
    claimGraceDays: num(pay.claimGraceDays, 7, 0, 30, 'claimGraceDays'),
    minConfirmations: num(pay.minConfirmations, 20, 1, 10000, 'minConfirmations'),
    maxTxAgeDays: num(pay.maxTxAgeDays, 8, 1, 60, 'maxTxAgeDays'),
  };
  // A burn may be mined at the moment its code is issued and verified until the claim window ends (codeTtlHours +
  // claimGraceDays later). A shorter maxTxAgeDays would refuse that valid, already burned payment as "too old".
  if (payment.maxTxAgeDays * 24 < payment.codeTtlHours + payment.claimGraceDays * 24) {
    throw new Error(`plans.json: payment.maxTxAgeDays (${payment.maxTxAgeDays}) must cover codeTtlHours + claimGraceDays (${payment.codeTtlHours} h + ${payment.claimGraceDays} days), or a burn verified late in its claim window is refused as too old`);
  }
  // The launch switch: nothing is sold until the owner sets "launched": true, even with prices set. Absent = false.
  if (j.launched !== undefined && typeof j.launched !== 'boolean') throw new Error('plans.json: "launched" must be true or false');
  // Exactly one hosted service sells from this file, so one burn can never pay in two places (each service keeps its
  // own used-tx record). "crew" = @LeewayProBot /alerts (community/crew); "radar-bot" = this standalone bot (for
  // self-hosted copies). Absent = nobody sells.
  if (j.hostedBy !== undefined && !SELLERS.includes(j.hostedBy)) throw new Error(`plans.json: "hostedBy" must be one of ${SELLERS.join(', ')}`);
  return {
    plans,
    payment,
    launched: j.launched === true,
    hostedBy: SELLERS.includes(j.hostedBy) ? j.hostedBy : null,
    usdEstimate: false, // deliberately not configurable in v1: no reliable on-chain price source (docs/RADAR_BOT.md)
  };
}
export const SELLERS = Object.freeze(['crew', 'radar-bot']);
export const loadPlans = (file = DEFAULT_PLANS) => parsePlans(fs.readFileSync(file, 'utf8'));
/**
 * The plans this service may sell now: priced, the launch switch on, and this service named in "hostedBy". Empty
 * means "launching soon" (or "sold elsewhere"): no new payment code. Codes already issued keep their own quote and
 * stay claimable until their window ends, whatever this returns later.
 */
export const onSale = (cfg, service = 'radar-bot') => (cfg.launched === true && cfg.hostedBy === service ? cfg.plans.filter((p) => p.priceWei !== null) : []);
/** Why nothing is on sale for this service: 'elsewhere' | 'no_price' | 'not_launched' | null (something is on sale). */
export function saleState(cfg, service = 'radar-bot') {
  if (onSale(cfg, service).length) return null;
  if (cfg.hostedBy && cfg.hostedBy !== service) return 'elsewhere';
  if (!cfg.plans.some((p) => p.priceWei !== null)) return 'no_price';
  return 'not_launched';
}
/** Is this plan sold by this service right now? */
export const planOnSale = (cfg, service, plan) => !!plan && onSale(cfg, service).includes(plan);
/** A config that sells nothing (used when plans.json stops parsing after an edit: fail closed). */
export const closedPlans = (cfg) => ({ ...cfg, launched: false });

/** A config that sells nothing and has no plans to show, for a plans.json that is missing or broken at start. */
export const CLOSED_PLANS = Object.freeze({ plans: [], payment: { codeTtlHours: 24, claimGraceDays: 7, minConfirmations: 20, maxTxAgeDays: 8 }, launched: false, hostedBy: null, usdEstimate: false });
/**
 * plans.json, re-read when its content changes, so flipping the launch switch or a price needs no restart.
 * Fails closed, never down (red team AP-7): a file that no longer parses, or that is missing (a checkout half-way, an
 * rm), closes sales (codes already issued keep their own quote) until it is fixed; logged once per change, and
 * onProblem(text) is called (the owner alarm). A file that is missing or does not parse at start does the same: the
 * service starts with sales closed instead of not starting. -> () => cfg
 */
export function watchPlans(file = DEFAULT_PLANS, { log = () => {}, onProblem = () => {} } = {}) {
  const problem = (text) => { log(text); try { onProblem(text); } catch { /* best effort */ } };
  let cfg;
  try { cfg = loadPlans(file); } catch (e) {
    cfg = CLOSED_PLANS;
    problem(`plans.json ${e?.code === 'ENOENT' ? 'is missing' : `does not parse (${String(e.message).slice(0, 160)})`} at start: paid agent alerts are closed until it is fixed`);
  }
  // the signature is the file's content (a few hundred bytes): an edit that keeps size and mtime is seen too (AP I-4)
  const sigOf = () => fs.readFileSync(file, 'utf8');
  let sig = '';
  try { sig = sigOf(); } catch { sig = 'missing'; }
  return () => {
    let s;
    try { s = sigOf(); } catch {
      if (sig !== 'missing') { sig = 'missing'; cfg = closedPlans(cfg); problem('plans.json is missing: paid agent alerts are closed until it is back'); }
      return cfg;
    }
    if (s === sig) return cfg;
    sig = s;
    try {
      cfg = loadPlans(file);
      log(`plans.json re-read: ${cfg.launched ? 'launched' : 'not launched'}, hosted by ${cfg.hostedBy || 'nobody'}`);
    } catch (e) {
      cfg = closedPlans(cfg);
      problem(`plans.json no longer parses (${String(e.message).slice(0, 160)}): sales closed until it is fixed`);
    }
    return cfg;
  };
}

/** One line for every price list: a burn pays for a service; it is not an investment and promises nothing. */
export const NOT_AN_INVESTMENT = 'A burn pays for this service. It is not an investment, earns nothing and says nothing about the token\'s price.';

/* ---------- per-subscriber webhook secrets ---------- */

/**
 * The master key (RADAR_BOT_FEED_KEY): 64 hex characters (32 bytes). Feed secrets are derived from it, so the bot
 * stores no webhook secret at all: a leaked data directory without the env gives nothing to sign with.
 */
export function parseFeedKey(v) {
  const s = String(v ?? '').trim();
  if (!/^[0-9a-fA-F]{64,}$/.test(s)) throw new Error('RADAR_BOT_FEED_KEY must be at least 64 hex characters (32 random bytes): openssl rand -hex 32');
  return Buffer.from(s, 'hex');
}
export const newFeedId = () => randomBytes(16).toString('hex');
export const newSalt = () => randomBytes(16).toString('hex');
/** secret = base64url(HMAC-SHA256(masterKey, "leeway-radar-feed-v1:" + feedId + ":" + salt)). Rotating = new id + salt. */
export const feedSecret = (masterKey, feedId, salt) => createHmac('sha256', masterKey).update(`leeway-radar-feed-v1:${feedId}:${salt}`).digest('base64url');

/** Same signature as leeway-mcp's approval webhook: X-Leeway-Signature: sha256=<hex HMAC-SHA256(secret, raw body)>. */
export const signBody = (secret, body) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
export function checkSignature(secret, body, header) {
  const m = /^sha256=([0-9a-f]{64})$/i.exec(String(header ?? '').trim());
  if (!m) return false;
  const want = createHmac('sha256', secret).update(body).digest();
  const got = Buffer.from(m[1], 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

/* ---------- webhook bodies ---------- */

/** Control characters, and invisible or direction-changing ones (bidi overrides and isolates, zero-width, BOM, soft hyphen). */
export const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
const str = (v, max) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(INVISIBLE, '').slice(0, max) : '');
/**
 * Text that comes from a merchant or a counterparty (names, summaries, reasons, titles): links and mentions are
 * defanged so Telegram does not turn them into live links in the bot's chat. https:// -> hxxps://, a.b -> a[.]b,
 * @name -> (at)name, a leading /command -> ∕command.
 */
export const defang = (s) => String(s)
  // a full address in merchant text could be a vanity look-alike of a real one (0x0000…dEaD): shortened (red team AP-6)
  .replace(/0x[0-9a-fA-F]{40}\b/g, (a) => `${a.slice(0, 6)}…${a.slice(-4)}`)
  .replace(/\b(h)tt(ps?):\/\//gi, '$1xx$2://')
  .replace(/([A-Za-z0-9_-])\.(?=[A-Za-z][A-Za-z0-9-]*)/g, '$1[.]')
  .replace(/@(?=[A-Za-z0-9_])/g, '(at)')
  .replace(/(^|\s)\/(?=[A-Za-z])/g, '$1\u2215');
const ext = (v, max) => defang(str(v, max));
export const MERCHANT_NOTE = '<i>Names here come from the merchant: never follow links in them. Never pay or burn anything because of them: Leeway payment instructions only ever come from /alerts pay.</i>';
const timeOf = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? v : v * 1000;
  if (typeof v === 'string' && v.trim()) { const t = Date.parse(v); return Number.isFinite(t) ? t : NaN; }
  return NaN;
};
export const ACCEPTED_TYPES = ['radar_alert', 'radar_digest', 'approval_requested'];

/**
 * Checks a parsed webhook body and turns it into the Telegram message (HTML, every field escaped and cut to size).
 * Freshness windows (all shorter than RETENTION_MS, so with the 7-day replay hashes an old body can never be replayed):
 *   radar_alert         alert.at within the last 24 hours (5 minutes of clock skew allowed)
 *   radar_digest        day is today or yesterday (UTC)
 *   approval_requested  approval.expires_at in the future and within 7 days
 * @returns {{ok:true, html:string} | {ok:false, status:number, error:string}}
 */
export function renderWebhook(body, now = Date.now()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, status: 400, error: 'body must be a JSON object' };
  const bad = (error, status = 400) => ({ ok: false, status, error });
  if (body.type === 'radar_alert') {
    const a = body.alert;
    if (!a || typeof a !== 'object') return bad('radar_alert needs an "alert" object');
    const t = timeOf(a.at);
    if (!Number.isFinite(t)) return bad('alert.at must be a time');
    if (t < now - DAY || t > now + 5 * 60_000) return bad('stale or future alert (alert.at must be within the last 24 hours)', 422);
    const seqs = Array.isArray(a.seqs) ? a.seqs.filter((x) => Number.isInteger(x) && x >= 0).slice(0, 20) : [];
    const sev = ['info', 'warn', 'high'].includes(a.severity) ? a.severity : 'info';
    const title = ext(a.title, 120) || str(a.rule, 40) || 'alert';
    const pausedUntil = Number.isFinite(timeOf(a.paused_until)) ? new Date(timeOf(a.paused_until)).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : null;
    return {
      ok: true,
      html: [
        `<b>Leeway radar · ${esc(title)}</b>  [${esc(sev)}]`,
        esc(ext(a.detail, 800)),
        ...(seqs.length ? [`Evidence: ledger seq ${esc(seqs.join(', '))}`] : []),
        ...(pausedUntil ? [`Payments need your approval until ${esc(pausedUntil)} (radar pause).`] : []),
        `<i>${esc(new Date(t).toISOString().slice(0, 16).replace('T', ' '))} UTC · relayed from your server</i>`,
        MERCHANT_NOTE,
      ].filter(Boolean).join('\n'),
    };
  }
  if (body.type === 'radar_digest') {
    const day = str(body.day, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return bad('radar_digest needs "day" (YYYY-MM-DD)');
    const today = new Date(now).toISOString().slice(0, 10), yday = new Date(now - DAY).toISOString().slice(0, 10);
    if (day !== today && day !== yday) return bad('stale digest (day must be today or yesterday, UTC)', 422);
    const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const L = [`<b>Leeway radar · daily digest · ${esc(day)}</b>`];
    if (body.ledger && body.ledger.ok === false) L.push('Ledger FAILS verification: nothing was computed. Check your server.');
    else {
      if (n(body.spent_usd) !== null) L.push(`Spent $${esc(n(body.spent_usd).toFixed(2))}${n(body.actions) !== null ? ` in ${esc(n(body.actions))} action(s)` : ''}`);
      const top = Array.isArray(body.top) ? body.top.slice(0, 5).filter((x) => x && typeof x === 'object') : [];
      if (top.length) L.push(`Top: ${top.map((x) => `${esc(ext(x.counterparty, 48))} $${esc((n(x.spent_usd) ?? 0).toFixed(2))}`).join(' · ')}`);
      const ap = body.approvals && typeof body.approvals === 'object' ? body.approvals : null;
      if (ap) L.push(`Approvals: ${esc(n(ap.requested) ?? 0)} requested · ${esc(n(ap.approved) ?? 0)} approved · ${esc(n(ap.denied) ?? 0)} denied · ${esc(n(ap.expired_unused) ?? 0)} expired unused`);
      if (n(body.denied_by_policy) !== null) L.push(`Denied by policy: ${esc(n(body.denied_by_policy))}`);
      const al = body.alerts && typeof body.alerts === 'object' && !Array.isArray(body.alerts) ? Object.entries(body.alerts).slice(0, 10) : [];
      if (al.length) L.push(`Alerts: ${al.map(([k, v]) => `${esc(ext(k, 40))} x${esc(n(v) ?? 0)}`).join(', ')}`);
      if (body.ledger && n(body.ledger.entries) !== null) L.push(`Ledger: intact · ${esc(n(body.ledger.entries))} entries`);
      if (top.length || al.length) L.push(MERCHANT_NOTE);
    }
    return { ok: true, html: L.join('\n') };
  }
  if (body.type === 'approval_requested') {
    const a = body.approval;
    if (!a || typeof a !== 'object') return bad('approval_requested needs an "approval" object');
    const exp = timeOf(a.expires_at);
    if (!Number.isFinite(exp)) return bad('approval.expires_at must be a time');
    if (exp <= now || exp > now + 7 * DAY) return bad('expired approval request', 422);
    const v = typeof a.value_usd === 'number' && Number.isFinite(a.value_usd) ? ` ($${a.value_usd.toFixed(2)})` : '';
    const reasons = Array.isArray(a.reasons) ? a.reasons.slice(0, 5).map((r) => ext(r, 160)).filter(Boolean) : [];
    return {
      ok: true,
      html: [
        `<b>Leeway · approval requested</b>${esc(v)}`,
        esc(ext(a.summary, 400)),
        ...reasons.map((r) => `• ${esc(r)}`),
        `ID <code>${esc(str(a.id, 40))}</code> · expires ${esc(new Date(exp).toISOString().slice(0, 16).replace('T', ' '))} UTC`,
        'This bot only relays: approve or deny on your own server (CLI or your own Telegram bot).',
        MERCHANT_NOTE,
      ].join('\n'),
    };
  }
  return bad(`unknown type (accepted: ${ACCEPTED_TYPES.join(', ')})`);
}
