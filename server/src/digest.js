// "Your agents this week": the owner's weekly digest in the Telegram owner chat (docs/DIGEST.md). Off by default:
// LEEWAY_TELEGRAM_DIGEST=weekly turns it on; LEEWAY_TELEGRAM_DIGEST_DAY (mon..sun, default mon) and
// LEEWAY_TELEGRAM_DIGEST_UTC_HOUR (0-23, default 9) say when. `leeway-mcp digest preview` prints it here, `digest send-now`
// sends it at once.
//
//   - Composed on this machine, from this machine's ledger only, and only from a ledger whose hash chain verifies (a
//     ledger that fails says so and nothing is computed from it). The money figures are the `ledger export` totals of
//     the same range (buildExport: exact decimal sums, rounded half-up to cents), so the digest and an export never
//     disagree. Approvals, refusals, sessions and STOPs are counted from the same verified snapshot; "anything unusual"
//     is the spend radar's own rules (radar.js detect) over the week.
//   - The week: the 7 whole UTC days before the send day (send on Monday: Monday to Sunday of the week before). DST
//     plays no part: every time here is UTC.
//   - Sent through the owner's own Telegram integration (telegram.js sendOwnerCard: the anchored owner chat only, the
//     same bot that sends approval cards). Nothing goes to a Leeway service. The message carries what the radar digest
//     carries: amounts, counts, the counterparty in short form (an address as 0x1234…abcd, a host cut to 40 characters),
//     reason categories (never the reason text), the ledger entry count and head. Never a URL, a memo, a request body,
//     a key or a token.
//   - "Open in app": only when LEEWAY_MINIAPP_URL is set (env-only: where the owner's button points is never a writable
//     file's call). A t.me Mini App link (https://t.me/<bot>/<app>) becomes a URL button with ?startapp=insights (works in
//     any chat); any other https URL becomes a web_app button on <url>#/insights, which Telegram allows in a private
//     chat only (in a group the message goes without a button).
//   - Once per week, across processes and restarts: digest.json next to the ledger records each week by its key (the
//     send day, YYYY-MM-DD), claimed under digest.json.lock before the message is sent. A send that fails (Telegram
//     down) is tried again 15 minutes later, at most 3 times. A send still marked "sending" after 2 minutes was lost
//     with its process and is not repeated (the digest is information, not a control: one missing week is better than
//     two copies). A process that was not running at the send time catches up within 48 hours; after that the week is
//     skipped, never sent days late. digest.json sits in the agent-writable state folder like radar.json: an agent with
//     a shell could mark a week as sent (that only silences a summary; nothing is decided from this file). The next
//     message names a week that has ledger entries and no message recorded as sent (previousWeekGap), and doctor shows
//     the last week sent (THREAT_MODEL S75).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ledgerSnapshot, policy, stateFiles, spendStop } from './policy.js';
import { configErrors } from './config.js';
import { buildExport } from './ledgerexport.js';
import { analyze, detect, radarConfig } from './radar.js';
import { withFileLock } from './lockfile.js';
import { telegramEnabled, telegramChatIsPrivate, sendOwnerCard, escapeTelegramText } from './telegram.js';
import { ownerTrustNow } from './probation.js';
import { familyOf } from './lookalike-core.js';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, WEEK = 7 * DAY;
/** The message title ("Leeway Week" is the channel's Sunday post; this is the owner's own summary). */
export const DIGEST_TITLE = 'Your agents this week';
export const DIGEST_DAYS = Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
const DAY_NAMES = { monday: 'mon', tuesday: 'tue', wednesday: 'wed', thursday: 'thu', friday: 'fri', saturday: 'sat', sunday: 'sun' };
export const DIGEST_LIMITS = Object.freeze({ catchUpMs: 48 * HOUR, retryMs: 15 * MIN, maxAttempts: 3, staleSendingMs: 2 * MIN, keepWeeks: 26, checkEveryMs: 10 * MIN, firstCheckMs: 60_000 });
const VERSION = (() => { try { return String(JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version ?? ''); } catch { return ''; } })();
const isSet = (env, k) => env[k] != null && String(env[k]).trim() !== '';
const TME_RE = /^https:\/\/t\.me\/([A-Za-z][A-Za-z0-9_]{3,31})\/([A-Za-z0-9_]{3,30})\/?$/;

/* ---------------- configuration ---------------- */

/** The Mini App target from LEEWAY_MINIAPP_URL: {kind: 'link'|'web_app', base} or null. Throws on anything else. */
export function parseAppUrl(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const t = TME_RE.exec(s);
  if (t) return { kind: 'link', base: `https://t.me/${t[1]}/${t[2]}` };
  let u;
  try { u = new URL(s); } catch { throw new Error('is not a URL'); }
  if (u.protocol !== 'https:') throw new Error('must be https');
  if (u.username || u.password || u.search || u.hash) throw new Error('must be a plain https URL (no user, query or #fragment)');
  if (u.hostname === 't.me' || u.hostname === 'telegram.me') throw new Error('a t.me link must be https://t.me/<bot username>/<app short name>');
  return { kind: 'web_app', base: u.href };
}

/**
 * Digest settings from `env`. Never throws: an invalid value is an error (the server refuses to start, like every other
 * setting) and the digest stays off.
 * @returns {{cfg: {mode: 'weekly'|'off', day: number (1 = Monday .. 7 = Sunday), dayName: string, hour: number, app: object|null}, errors: string[]}}
 */
export function loadDigestConfig(env = process.env) {
  const errors = [];
  const cfg = { mode: 'off', day: 1, dayName: 'mon', hour: 9, app: null };
  const mode = String(env.LEEWAY_TELEGRAM_DIGEST ?? '').trim().toLowerCase();
  if (mode === 'weekly') cfg.mode = 'weekly';
  else if (!['', 'off', 'false', '0', 'no'].includes(mode)) errors.push(`LEEWAY_TELEGRAM_DIGEST="${env.LEEWAY_TELEGRAM_DIGEST}" is invalid: expected weekly or off`);
  if (isSet(env, 'LEEWAY_TELEGRAM_DIGEST_DAY')) {
    const raw = String(env.LEEWAY_TELEGRAM_DIGEST_DAY).trim().toLowerCase();
    const d = DAY_NAMES[raw] ?? raw;
    if (DIGEST_DAYS.includes(d)) { cfg.dayName = d; cfg.day = DIGEST_DAYS.indexOf(d) + 1; }
    else errors.push(`LEEWAY_TELEGRAM_DIGEST_DAY="${env.LEEWAY_TELEGRAM_DIGEST_DAY}" is invalid: expected a day of the week (mon, tue, wed, thu, fri, sat or sun)`);
  }
  if (isSet(env, 'LEEWAY_TELEGRAM_DIGEST_UTC_HOUR')) {
    const s = String(env.LEEWAY_TELEGRAM_DIGEST_UTC_HOUR).trim();
    if (/^\d{1,2}$/.test(s) && Number(s) <= 23) cfg.hour = Number(s);
    else errors.push(`LEEWAY_TELEGRAM_DIGEST_UTC_HOUR="${env.LEEWAY_TELEGRAM_DIGEST_UTC_HOUR}" is invalid: expected an hour from 0 to 23 (UTC)`);
  }
  try { cfg.app = parseAppUrl(env.LEEWAY_MINIAPP_URL); } catch (e) { errors.push(`LEEWAY_MINIAPP_URL ${e.message}`); }
  if (errors.length) cfg.mode = 'off';
  return { cfg, errors };
}
const loaded = loadDigestConfig();
configErrors.push(...loaded.errors);
/** The settings of this process (read once at start, after the config file was applied). */
export const digestConfig = loaded.cfg;

/* ---------------- the week ---------------- */

const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const startOfDay = (t) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };
/** The latest send time at or before `now` (UTC), in ms. */
export function slotAt(now, cfg = digestConfig) {
  const t = new Date(now).getTime();
  const d0 = startOfDay(t);
  const iso = ((new Date(d0).getUTCDay() + 6) % 7) + 1; // 1 = Monday .. 7 = Sunday
  let slot = d0 - ((iso - cfg.day + 7) % 7) * DAY + cfg.hour * HOUR;
  if (slot > t) slot -= WEEK;
  return slot;
}
/** The next send time after `now`. */
export const nextSlotAfter = (now, cfg = digestConfig) => slotAt(now, cfg) + WEEK;
/**
 * The week a digest sent on the UTC day that starts at `end` covers: the 7 whole UTC days before it.
 * @returns {{from: number, to: number (exclusive), fromDay: string, lastDay: string, key: string}}
 */
export function weekEndingAt(end) {
  const e = startOfDay(end);
  return { from: e - WEEK, to: e, fromDay: dayOf(e - WEEK), lastDay: dayOf(e - DAY), key: dayOf(e) };
}

/* ---------------- composing ---------------- */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dmy = (t) => { const d = new Date(t); return { d: d.getUTCDate(), m: MONTHS[d.getUTCMonth()], y: d.getUTCFullYear() }; };
/** "14–20 Dec 2026", "28 Dec 2026 – 3 Jan 2027", "30 Nov – 6 Dec 2026". */
export function rangeLabel(fromDay, lastDay) {
  const a = dmy(Date.parse(`${fromDay}T00:00:00Z`)), b = dmy(Date.parse(`${lastDay}T00:00:00Z`));
  if (a.y !== b.y) return `${a.d} ${a.m} ${a.y} – ${b.d} ${b.m} ${b.y}`;
  if (a.m !== b.m) return `${a.d} ${a.m} – ${b.d} ${b.m} ${b.y}`;
  return `${a.d}–${b.d} ${b.m} ${b.y}`;
}
const dayLabel = (day) => { const t = Date.parse(`${day}T00:00:00Z`); const x = dmy(t); return `${WEEKDAYS[new Date(t).getUTCDay()]} ${x.d} ${x.m}`; };
const money = (n) => `$${(Number(n) || 0).toFixed(2)}`;
const count = (n) => Number(n || 0).toLocaleString('en-US');
const plural = (n, one, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;
/**
 * The short form of a counterparty, per address family (lookalike-core.js familyOf; hands-on review 1.10, F6: a 43-character
 * Solana id was shown with 39 of its characters): EVM `0x1234…abcd`, Solana `7EcD…FLtV`, Stellar `GABC…WXYZ` (the type
 * letter, then 4), each the first 4 and the last 4 characters. Anything else (a merchant host, `kyberswap:<chain>:<token>`)
 * keeps its words, with every run of 20 or more letters and digits in it (an id inside it) shortened the same way, and is
 * cut to 40 characters. Never the full address, nor most of one.
 */
export function shortParty(v) {
  const s = String(v ?? '').trim();
  if (!s) return 'unknown';
  const fam = familyOf(s);
  if (fam === 'evm' || /^0x[0-9a-fA-F]{12,}$/.test(s)) return `${s.slice(0, 6)}…${s.slice(-4)}`;
  if (fam === 'stellar') return `${s.slice(0, 5)}…${s.slice(-4)}`;
  if (fam === 'solana') return `${s.slice(0, 4)}…${s.slice(-4)}`;
  const t = s.replace(/(0x)?[A-Za-z0-9]{20,}/g, (m) => (m.startsWith('0x') ? `${m.slice(0, 6)}…${m.slice(-4)}` : `${m.slice(0, 4)}…${m.slice(-4)}`));
  return t.length > 40 ? `${t.slice(0, 39)}…` : t;
}
const eventCount = (e) => (e.aggregate ? 0 : 1) + (Number.isInteger(e.dropped) && e.dropped > 0 ? e.dropped : 0);

// A policy refusal's reason text is server-made, but it names amounts, hosts and addresses: the digest shows only its
// category. The order matters (the first pattern that matches wins).
const REASONS = [
  [/spending is stopped|\bstopped\b|spend stop/i, 'spending stopped'],
  [/sanction|OFAC|\bLISTED\b/i, 'sanctions screening'],
  [/malicious|FLAGGED/i, 'flagged address'],
  [/look-?alike|poison/i, 'look-alike address'],
  [/denylist|is denied|denied counterpart/i, 'denylist'],
  [/hard cap/i, 'hard cap'],
  [/per[- ]?(transaction|tx)|per payment/i, 'per-transaction limit'],
  [/daily (limit|cap)|today's spend|daily session cap|daily mandate/i, 'daily limit'],
  [/per hour|transactions per hour|velocity|rate/i, 'rate limit'],
  [/allowlist|not on the list|not listed|only these/i, 'not on the allowlist'],
  [/counterparty (budget|limit)|budget for/i, 'counterparty budget'],
  [/new recipient/i, 'new recipient'],
  [/policy rule "/i, 'policy file rule'],
  [/firewall/i, 'firewall'],
  [/equity|parity|market hours/i, 'stock token guardrails'],
  [/not an active registered agent|agent .* (disabled|unknown)/i, 'unknown agent'],
  [/ledger|reservation/i, 'ledger check'],
  [/x402|merchant|price/i, 'merchant check'],
];
/** The category of one refusal reason (never the text itself). */
export function reasonCategory(r) {
  const s = String(r ?? '');
  for (const [re, label] of REASONS) if (re.test(s)) return label;
  return 'other';
}
// rules left out of the weekly message: unusual_hours fires on most active weeks and says little in a summary (radar
// alerts and `leeway-mcp radar` still show it)
const RADAR_LEFT_OUT = new Set(['first_counterparty', 'x402_price_change', 'ledger_unverified', 'unusual_hours']);
const RADAR_WORDS = { spend_spike: 'spend spike', denial_burst: 'burst of refusals', limit_probing: 'amounts just under a limit', new_contract_method: 'new contract method', approvals_expired: 'approvals expired unused', link_guessing: 'decision link guessing', sanctioned_address: 'sanctioned address', re_signed_nonce: 're-signed nonce', reserved_at_risk: 'reserved amounts at risk' };
const STOP_BY = (by) => (by === 'agent' ? 'the agent' : by === 'breaker' ? 'circuit breaker' : /telegram/i.test(String(by)) ? 'Telegram' : by === 'restored' ? 'restored copy' : 'you');

/**
 * The digest of the week before `end` as data (no HTML). Only a verified ledger is read; the figures are the export's.
 * @param {object} o
 * @param {number} o.end       the send day (any time on it): the week is the 7 whole UTC days before it
 * @param {object} [o.snapshot] ledgerSnapshot() by default
 * @param {object} [o.limits]  the policy (daily limit)
 * @param {object|null} [o.stopNow] spendStop() now (a stop in force), or null
 * @param {object|null} [o.skipped] previousWeekGap(): the week before has no message recorded as sent
 */
export function composeDigest({ end, now = Date.now(), snapshot = ledgerSnapshot(), limits = policy, stopNow = undefined, owner = undefined, version = VERSION, radarCfg = radarConfig, skipped = null } = {}) {
  const wk = weekEndingAt(end ?? now);
  const base = { v: 1, key: wk.key, period: { from: new Date(wk.from).toISOString(), to: new Date(wk.to).toISOString(), fromDay: wk.fromDay, lastDay: wk.lastDay, label: rangeLabel(wk.fromDay, wk.lastDay) }, version };
  if (!snapshot.ok) return { ...base, ok: false, ledger: { ok: false, entries: snapshot.count ?? null, firstBadSeq: snapshot.firstBadSeq ?? null } };
  const x = buildExport({ since: wk.fromDay, until: wk.lastDay, snapshot, allowRewound: true, now: Math.max(now, wk.to) });
  const t = x.totals;
  const spendRows = x.rows.filter((r) => r.kind === 'spend' || r.kind === 'mandate_used');
  let biggest = null;
  for (const r of spendRows) if (!biggest || Number(r.usd_value) > Number(biggest.usd_value)) biggest = r;
  const busiest = [...t.by_day].sort((a, b) => b.usd - a.usd || a.key.localeCompare(b.key))[0] ?? null;
  const a = analyze({ days: 7, now: wk.to - 1, snapshot });
  const inWeek = (e) => { const at = Date.parse(e.at); return at >= wk.from && at < wk.to; };
  const week = snapshot.entries.filter(inWeek);
  // refusals by category (an entry the per-hour cap folded stands for itself plus the ones it dropped)
  const cats = new Map();
  let refused = 0;
  for (const e of week) {
    if (e.kind !== 'policy_denied') continue;
    const n = eventCount(e);
    if (!n) continue;
    refused += n;
    const c = reasonCategory(Array.isArray(e.reasons) && e.reasons.length ? e.reasons[0] : '');
    cats.set(c, (cats.get(c) ?? 0) + n);
  }
  const stops = week.filter((e) => e.kind === 'spend_stop');
  const byWho = new Map();
  for (const s of stops) { const w = STOP_BY(s.by); byWho.set(w, (byWho.get(w) ?? 0) + 1); }
  const resumes = week.filter((e) => e.kind === 'spend_resume').length;
  let stopInForce = false;
  try { stopInForce = Boolean(stopNow === undefined ? spendStop(now) : stopNow); } catch { stopInForce = false; }
  // anything unusual: the radar's rules over the week (first-ever counterparties, price changes, spikes, bursts ...)
  const bySeq = new Map(snapshot.entries.map((e) => [e.seq, e]));
  let alerts = [];
  try { alerts = detect({ now: wk.to - 1, hours: 7 * 24, cfg: radarCfg, snapshot, limits }); } catch { alerts = []; }
  const fresh = alerts.filter((al) => al.rule === 'first_counterparty');
  const isMerchant = (al) => { const e = bySeq.get(al.seqs?.[0]); return ['x402', 'mpp', 'paid_mcp', 'mcp_upstream'].includes(String(e?.tool ?? '')) || /^x402\b/.test(String(e?.memo ?? '')); };
  const others = new Map();
  for (const al of alerts) if (!RADAR_LEFT_OUT.has(al.rule)) others.set(al.rule, (others.get(al.rule) ?? 0) + 1);
  // the week before, when no message for it is recorded as sent (skipped: see previousWeekGap) and the ledger has entries in it
  let skippedWeek = null;
  if (skipped && skipped.key === dayOf(wk.from)) {
    const n = snapshot.entries.filter((en) => { const at = Date.parse(en.at); return at >= wk.from - WEEK && at < wk.from; }).length;
    if (n) skippedWeek = { key: skipped.key, label: rangeLabel(dayOf(wk.from - WEEK), dayOf(wk.from - DAY)), entries: n };
  }
  const ownerT = owner === undefined ? (() => { try { return ownerTrustNow(); } catch { return null; } })() : owner;
  return {
    ...base,
    ok: true,
    ledger: { ok: true, entries: snapshot.count, head: String(snapshot.head ?? '').slice(0, 12), rewound: Boolean(snapshot.rewind?.rewound) },
    limits: { dailyUsd: Number(limits?.dailyLimitUsd) || 0 },
    spent: { spends: t.spends, usd: t.usd, usdExact: t.usd_exact, busiestDay: busiest && busiest.usd > 0 ? { day: busiest.key, usd: busiest.usd } : null },
    top: t.by_counterparty.filter((g) => g.usd > 0 || g.spends > 0).slice(0, 3).map((g) => ({ counterparty: shortParty(g.key), usd: g.usd, spends: g.spends })),
    biggest: biggest ? { usd: Number(Number(biggest.usd_value).toFixed(2)), counterparty: shortParty(biggest.counterparty), day: String(biggest.time_utc).slice(0, 10), seq: biggest.seq } : null,
    held: { requested: a.approvals.requested, approved: a.approvals.approved, denied: a.approvals.denied, expiredUnused: a.approvals.expiredUnused, pending: a.approvals.pending },
    refused: { count: refused, reasons: [...cats].sort((p, q) => q[1] - p[1] || p[0].localeCompare(q[0])).map(([label, n]) => ({ label, n })) },
    guard: { refused: a.guard.refused },
    sessions: { started: a.sessions.started, used: a.sessions.used.length, usd: Math.round(a.sessions.used.reduce((s, g) => s + g.spentUsd, 0) * 100) / 100 },
    grants: { created: a.grants.created, used: a.grants.used.length },
    stops: { count: stops.length, by: [...byWho].map(([who, n]) => ({ who, n })), resumed: resumes, inForce: stopInForce },
    unusual: {
      newMerchants: fresh.filter(isMerchant).length,
      newCounterparties: fresh.filter((al) => !isMerchant(al)).length,
      priceChanges: alerts.filter((al) => al.rule === 'x402_price_change').length,
      other: [...others].map(([rule, n]) => ({ rule, label: RADAR_WORDS[rule] ?? rule.replace(/_/g, ' '), n })),
    },
    owner: ownerT && ownerT.label && !['confirmed', 'none'].includes(ownerT.label) ? { label: ownerT.label, probation: Boolean(ownerT.probation) } : null,
    skippedWeek,
  };
}

/* ---------------- rendering ---------------- */

const e = (s) => escapeTelegramText(String(s));
const code = (s) => `<code>${e(s)}</code>`;
/** The "Open in app" button for `app` (parseAppUrl), or null: a web_app button only where Telegram allows it. */
export function appButton(app, { privateChat = telegramChatIsPrivate() } = {}) {
  if (!app) return null;
  if (app.kind === 'link') return { text: '📊 Open in app', url: `${app.base}?startapp=insights` };
  if (app.kind === 'web_app' && privateChat) return { text: '📊 Open in app', web_app: { url: `${app.base}#/insights` } };
  return null;
}

/**
 * The Telegram message for a digest (composeDigest): {html, keyboard}. HTML parse mode; every value escaped; the
 * counterparties in <code> so Telegram does not turn a host into a link.
 */
export function renderDigest(d, { app = digestConfig.app, privateChat } = {}) {
  const title = `<b>📬 ${DIGEST_TITLE}</b> · ${e(d.period.label)}`;
  const btn = appButton(app, privateChat === undefined ? {} : { privateChat });
  const keyboard = btn ? [[btn]] : [];
  if (!d.ok) {
    const html = [title, `<blockquote>⚠️ <b>Ledger fails verification</b>${d.ledger.firstBadSeq != null ? ` at entry ${e(d.ledger.firstBadSeq)}` : ''}: nothing is computed from it.\nRestore it from a backup and run <code>leeway-mcp ledger verify</code>.</blockquote>`, `<i>Leeway refuses every spend until the ledger verifies.</i>`].join('\n');
    return { html, keyboard };
  }
  const L = [];
  const daily = d.limits.dailyUsd;
  if (d.spent.spends) {
    L.push(`💸 <b>${e(money(d.spent.usd))}</b> spent in ${e(plural(d.spent.spends, 'payment'))}${daily > 0 ? ` · daily limit ${e(money(daily))}` : ''}`);
    if (d.spent.busiestDay) L.push(`📈 Busiest day: ${e(dayLabel(d.spent.busiestDay.day))}, ${e(money(d.spent.busiestDay.usd))}${daily > 0 ? ` (${e(Math.round((d.spent.busiestDay.usd / daily) * 100))}% of the limit)` : ''}`);
    if (d.top.length) L.push(`🏪 Top: ${d.top.map((g) => `${code(g.counterparty)} ${e(money(g.usd))}`).join(' · ')}`);
    if (d.biggest) L.push(`🔝 Biggest payment: ${e(money(d.biggest.usd))} to ${code(d.biggest.counterparty)} (${e(dayLabel(d.biggest.day))})`);
  } else L.push(`💸 No payments this week${daily > 0 ? ` · daily limit ${e(money(daily))}` : ''}`);
  const h = d.held;
  if (h.requested || h.approved || h.denied) L.push(`✋ Held for you: ${e(count(h.requested))}${h.requested || h.approved ? ` · ${e(count(h.approved))} approved` : ''}${h.denied ? ` · ${e(count(h.denied))} denied` : ''}${h.expiredUnused ? ` · ${e(count(h.expiredUnused))} expired unused` : ''}${h.pending ? ` · ${e(count(h.pending))} still waiting` : ''}`);
  if (d.refused.count) {
    const top = d.refused.reasons.slice(0, 3).map((r) => `${e(r.label)} ×${e(count(r.n))}`);
    const more = d.refused.reasons.slice(3).reduce((s, r) => s + r.n, 0);
    L.push(`🛡 Refused by policy: ${e(count(d.refused.count))} · ${top.join(', ')}${more ? `, other ×${e(count(more))}` : ''}`);
  }
  if (d.guard.refused) L.push(`🧱 Merchant targets refused by the request guard: ${e(count(d.guard.refused))}`);
  if (d.sessions.started || d.sessions.used) L.push(`⏱ Sessions: ${e(count(d.sessions.started))} started${d.sessions.used ? ` · ${e(money(d.sessions.usd))} paid through ${e(plural(d.sessions.used, 'session'))}` : ''}`);
  if (d.stops.count || d.stops.inForce) L.push(`⛔ STOP: ${d.stops.count ? `${e(count(d.stops.count))} (${d.stops.by.map((b) => `${e(b.who)}${b.n > 1 ? ` ×${e(b.n)}` : ''}`).join(', ')})${d.stops.resumed ? ` · ${e(count(d.stops.resumed))} lifted` : ''}` : 'none this week'}${d.stops.inForce ? ' · <b>in force now</b>' : ''}`);
  const u = d.unusual, news = [];
  if (u.newMerchants) news.push(plural(u.newMerchants, 'new merchant'));
  if (u.newCounterparties) news.push(plural(u.newCounterparties, 'new counterparty', 'new counterparties'));
  if (u.priceChanges) news.push(`${plural(u.priceChanges, 'cost-per-call change')} on a paid URL`);
  for (const o of u.other) news.push(`${o.label}${o.n > 1 ? ` ×${o.n}` : ''}`);
  L.push(news.length ? `🆕 Radar: ${e(news.join(' · '))}` : '🆕 Radar: nothing unusual');
  L.push(`🔐 Ledger: verified · ${e(plural(d.ledger.entries, 'entry', 'entries'))} · head ${code(`${d.ledger.head}…`)}${d.ledger.rewound ? ' · <b>went backwards</b> (run <code>leeway-mcp doctor</code>)' : ''}`);
  if (d.owner) L.push(`🔑 Owner: ${d.owner.label === 'self-declared' ? 'self-declared (LEEWAY_OWNER=self)' : `owner key unconfirmed${d.owner.probation ? ' (probation)' : ''}: confirm it in this chat`}`);
  const quiet = !d.spent.spends && !h.requested && !d.refused.count && !d.stops.count;
  const html = [
    title,
    d.skippedWeek ? `⚠️ No weekly message is recorded as sent for ${e(d.skippedWeek.label)}, and the ledger has ${e(plural(d.skippedWeek.entries, 'entry', 'entries'))} in that week: <code>leeway-mcp radar --days 14</code>` : null,
    quiet ? 'A quiet week: no payments, nothing held, nothing refused.' : null,
    `<blockquote>${L.join('\n')}</blockquote>`,
    `<i>leeway-mcp ${e(d.version || '?')} · to update, restart your MCP client on <code>npx -y leeway-mcp@latest</code></i>`,
    btn ? '<i>Open the app for the whole week 👇</i>' : '<i>The whole week: <code>leeway-mcp radar --days 7</code> 👈</i>',
  ].filter(Boolean).join('\n');
  return { html, keyboard };
}
/** Plain text of a rendered digest (the CLI preview). */
export const plainDigest = (html) => html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/* ---------------- once per week: the state file ---------------- */

const defaultStateFile = () => path.join(path.dirname(stateFiles.ledgerLog), 'digest.json');
const KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const STATUSES = new Set(['sending', 'sent', 'failed']);
/** digest.json: {v: 1, weeks: {<key>: {status, at, attempts, by, messageId?}}}. Anything unreadable is dropped. */
export function readDigestState(file = defaultStateFile(), now = Date.now()) {
  const out = { v: 1, weeks: {} };
  let d;
  try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return out; }
  if (!d || typeof d.weeks !== 'object' || Array.isArray(d.weeks)) return out;
  for (const [k, w] of Object.entries(d.weeks)) {
    if (!KEY_RE.test(k) || !w || !STATUSES.has(w.status)) continue;
    const at = Date.parse(w.at);
    // a time later than now plus 10 minutes (a clock change, a planted file) is not trusted: the week stays open
    if (!Number.isFinite(at) || at > now + 10 * MIN) continue;
    out.weeks[k] = { status: w.status, at: new Date(at).toISOString(), attempts: Math.min(99, Math.max(0, Number.parseInt(w.attempts, 10) || 0)), by: w.by === 'send-now' ? 'send-now' : 'schedule', ...(Number.isSafeInteger(w.messageId) && { messageId: w.messageId }) };
  }
  return out;
}
function writeDigestState(file, s) {
  const keep = Object.keys(s.weeks).sort().slice(-DIGEST_LIMITS.keepWeeks);
  const weeks = Object.fromEntries(keep.map((k) => [k, s.weeks[k]]));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ v: 1, weeks }));
  fs.renameSync(tmp, file);
}
/**
 * The week before `wk` when digest.json has no "sent" record for it although earlier weeks were sent (the process was
 * down past the catch-up window, every attempt failed, or the record was removed): {key}, or null. composeDigest adds a
 * note only when the ledger has entries in that week. A first digest ever gets no note. A planted "sent" record is not
 * caught here (THREAT_MODEL S75): doctor shows the last week sent.
 */
export function previousWeekGap(state, wk) {
  const prev = dayOf(wk.from);
  const keys = Object.keys(state?.weeks ?? {});
  if (state.weeks[prev]?.status === 'sent') return null;
  return keys.some((k) => k < prev && state.weeks[k].status === 'sent') ? { key: prev } : null;
}
/** Whether week `key` may be (re)sent now: never sent, or failed with attempts left and the retry pause over. */
function claimable(w, now, force) {
  if (!w || force) return true;
  if (w.status === 'sent') return false;
  if (w.status === 'sending') return false; // in flight here or elsewhere, or lost with its process: never twice
  return w.attempts < DIGEST_LIMITS.maxAttempts && now - Date.parse(w.at) >= DIGEST_LIMITS.retryMs;
}

/**
 * Sends the digest of week `key` once: claimed under the lock, sent outside it, the outcome written under it again.
 * `send(html, keyboard)` -> message id (number), or null when not sent.
 * @returns {Promise<{status: 'sent'|'failed'|'skipped', key, reason?, messageId?, digest?}>}
 */
export async function deliverWeek({ end, now = Date.now(), by = 'schedule', force = false, file = defaultStateFile(), send = sendOwnerCard, compose = composeDigest, render = renderDigest } = {}) {
  const wk = weekEndingAt(end);
  const lock = `${file}.lock`;
  const claim = withFileLock(() => {
    const s = readDigestState(file, now);
    const w = s.weeks[wk.key];
    if (!claimable(w, now, force)) return { ok: false, w };
    const gap = previousWeekGap(s, wk);
    s.weeks[wk.key] = { status: 'sending', at: new Date(now).toISOString(), attempts: (w?.status === 'failed' && !force ? w.attempts : 0) + 1, by };
    writeDigestState(file, s);
    return { ok: true, attempts: s.weeks[wk.key].attempts, gap };
  }, lock, { waitMs: 5000 });
  if (!claim.ok) return { status: 'skipped', key: wk.key, reason: claim.w?.status === 'sent' ? `already sent ${claim.w.at.slice(0, 16).replace('T', ' ')} UTC` : claim.w?.status === 'sending' ? 'being sent by another process (or lost with it)' : `failed ${claim.w?.attempts} time(s); next try after ${DIGEST_LIMITS.retryMs / MIN} min` };
  let digest = null, out = null, messageId = null;
  try {
    digest = compose({ end: wk.to, now, skipped: claim.gap });
    out = render(digest);
    messageId = await send(out.html, out.keyboard);
  } catch { messageId = null; }
  const sent = Number.isSafeInteger(messageId) || messageId === true;
  withFileLock(() => {
    const s = readDigestState(file, Math.max(now, Date.now()));
    s.weeks[wk.key] = { status: sent ? 'sent' : 'failed', at: new Date(now).toISOString(), attempts: claim.attempts, by, ...(Number.isSafeInteger(messageId) && { messageId }) };
    writeDigestState(file, s);
  }, lock, { waitMs: 5000 });
  return { status: sent ? 'sent' : 'failed', key: wk.key, ...(Number.isSafeInteger(messageId) && { messageId }), digest, html: out?.html ?? null, keyboard: out?.keyboard ?? [] };
}

/**
 * One scheduler pass: sends this week's digest when it is due (mode weekly, Telegram configured, the send time passed
 * less than 48 hours ago, the week not sent yet). Never throws.
 */
export async function digestTick({ now = Date.now(), cfg = digestConfig, enabled = telegramEnabled, ...rest } = {}) {
  if (cfg.mode !== 'weekly' || !enabled) return { status: 'off' };
  const t = new Date(now).getTime();
  const slot = slotAt(t, cfg);
  if (t - slot >= DIGEST_LIMITS.catchUpMs) return { status: 'not-due', next: new Date(slot + WEEK).toISOString() };
  try { return await deliverWeek({ end: slot, now: t, by: 'schedule', ...rest }); } catch (err) { return { status: 'error', error: String(err?.message ?? err).slice(0, 200) }; }
}

let started = false;
/** Starts the weekly check in a server process (a minute after start, then every 10 minutes). */
export function startDigest({ cfg = digestConfig } = {}) {
  if (started || cfg.mode !== 'weekly' || !telegramEnabled) return false;
  started = true;
  const tick = () => { digestTick({ cfg }).catch(() => {}); };
  setTimeout(tick, DIGEST_LIMITS.firstCheckMs).unref?.();
  setInterval(tick, DIGEST_LIMITS.checkEveryMs).unref?.();
  return true;
}

const weekOfKey = (k) => { const t = Date.parse(`${k}T00:00:00Z`); return rangeLabel(dayOf(t - WEEK), dayOf(t - DAY)); };
/** The doctor row: [state ('ok'|'warn'|'off'), text, fix?]. */
export function digestDoctor({ cfg = digestConfig, enabled = telegramEnabled, privateChat = telegramChatIsPrivate(), file = defaultStateFile(), now = Date.now() } = {}) {
  const when = `${cfg.dayName} ${String(cfg.hour).padStart(2, '0')}:00 UTC`;
  if (cfg.mode !== 'weekly') return ['off', 'off (LEEWAY_TELEGRAM_DIGEST=weekly sends a weekly summary of the verified ledger to the Telegram owner chat)'];
  if (!enabled) return ['warn', `LEEWAY_TELEGRAM_DIGEST=weekly, but no Telegram owner chat: nothing is sent (${when})`, 'set LEEWAY_TELEGRAM_BOT_TOKEN and LEEWAY_TELEGRAM_CHAT_ID, or run `leeway-mcp digest preview`'];
  const s = readDigestState(file, now);
  const keys = Object.keys(s.weeks).sort();
  const last = keys.length ? s.weeks[keys.at(-1)] : null;
  const btn = !cfg.app ? 'no app button (LEEWAY_MINIAPP_URL unset)' : cfg.app.kind === 'link' ? 'app button: Mini App link' : privateChat ? 'app button: web_app' : 'no app button: a web_app button needs a private chat (use a https://t.me/<bot>/<app> link)';
  const lastSent = keys.filter((k) => s.weeks[k].status === 'sent').at(-1);
  const lastText = `${lastSent ? `last sent: ${weekOfKey(lastSent)}` : 'none sent yet'}${last && keys.at(-1) !== lastSent ? ` · ${weekOfKey(keys.at(-1))} ${last.status}${last.status === 'failed' ? ` (${last.attempts} attempt(s))` : ''}` : ''}`;
  const next = new Date(nextSlotAfter(now, cfg)).toISOString().slice(0, 16).replace('T', ' ');
  if (last?.status === 'failed') return ['warn', `weekly, ${when} · ${lastText} · ${btn}`, 'check that Telegram is reachable; `leeway-mcp digest send-now` tries at once'];
  return ['ok', `weekly, ${when} · next ${next} UTC · ${lastText} · ${btn}`];
}
