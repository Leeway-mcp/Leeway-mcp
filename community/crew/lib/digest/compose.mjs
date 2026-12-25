// Your Crew week, the weekly summary for Crew members: the weekly digest the crew bot sends to members who turned it on (lib/digest).
// Pure: composeCrewDigest() turns what the service already holds about ONE member into a model of plain-text lines,
// renderCrewDigest() turns the model into Telegram HTML (escaped) and the "Open in app" buttons. The Mini App's preview
// (/app-api/digest/preview) shows the same lines through textContent.
//
// What it can say, and from where (all of it is data this service legitimately has; nothing about an owner's
// leeway-mcp ledger, which never reaches this service):
//   - Wallet Watch alerts of the week on the member's own watches (alerts table, kept 7 days: store.mjs RETENTION)
//   - Allowance Guard: the approval alerts among them (Wallet Watch kind "approval": token, NFT and Permit2 approvals)
//   - Crew Pass state and the days left (grace period, or an owner grant's end)
//   - Daily Break: days played, best rank, streak (lib/miniapp/daily.mjs statsFor)
//   - burns of the week and the running total (site/token/burns.json): counts and tokens only, never a value
//   - Radar price changes of x402 merchants the member watches, when a radar module is wired (optional; no line without it)
// Copy rules: English, no "partner", no price or yield talk about the token, never "saved". Addresses only masked.
import { escapeHtml as esc, maskAddr, isAddr } from '../config.mjs';

export const DIGEST_MAX_CHARS = 4096; // Telegram's message limit
const DAY = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const KIND_LABEL = {
  large_outflow: 'large outflow', native_outflow: 'large outflow', blocklist: 'blocklisted counterparty',
  poisoning: 'look-alike transfer', flagged_counterparty: 'flagged counterparty', approval: 'approval',
};
const GUARD_KINDS = new Set(['approval']);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const kindLabel = (k) => KIND_LABEL[k] || String(k || 'alert').replace(/[^a-z0-9]+/gi, ' ').trim().slice(0, 30) || 'alert';
const group = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const dayLabel = (t) => { const d = new Date(t); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };

/** "14–20 Dec 2026", "28 Dec 2026 – 3 Jan 2027", "29 Dec – 4 Jan 2026"-style label of [from, to) in UTC days. */
export function periodLabel(from, to) {
  const a = new Date(from), b = new Date(to - 1);
  const ya = a.getUTCFullYear(), yb = b.getUTCFullYear();
  if (ya !== yb) return `${dayLabel(a)} ${ya} – ${dayLabel(b)} ${yb}`;
  if (a.getUTCMonth() !== b.getUTCMonth()) return `${dayLabel(a)} – ${dayLabel(b)} ${yb}`;
  if (a.getUTCDate() === b.getUTCDate()) return `${dayLabel(a)} ${yb}`;
  return `${a.getUTCDate()}–${b.getUTCDate()} ${MONTHS[b.getUTCMonth()]} ${yb}`;
}
const shownWallet = (w) => { const s = String(w ?? ''); return isAddr(s) ? maskAddr(s) : (/^0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}$/.test(s) ? s : 'a wallet'); };
const daysLeft = (until, now) => Math.max(1, Math.ceil((Number(until) - now) / DAY));
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const usdPer = (v) => { const n = Number(v); if (!Number.isFinite(n) || n < 0) return null; return n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(n >= 0.01 ? 3 : 4)}`; };

/** Burns of [from, to) and the total, from a burns.json document. null when the document is not usable. */
export function burnsOfWeek(doc, { from, to }) {
  const ok = (v) => typeof v === 'string' && /^\d{1,78}$/.test(v);
  if (!doc || !ok(doc.burned) || !ok(doc.totalSupply) || BigInt(doc.totalSupply) === 0n) return null;
  const list = Array.isArray(doc.burns) ? doc.burns : [];
  const week = list.filter((b) => { const t = Date.parse(b?.time); return Number.isFinite(t) && t >= from && t < to && ok(b?.amount); });
  const wei = week.reduce((a, b) => a + BigInt(b.amount), 0n);
  const supply = BigInt(doc.totalSupply), burned = BigInt(doc.burned);
  const bps = (burned * 20000n + supply) / (2n * supply); // basis points, half-up (community/burns burnSummary rule)
  return {
    week: { count: week.length, tokens: group((wei / 10n ** 18n).toString()) },
    total: { count: Number.isInteger(doc.count) ? doc.count : list.length, tokens: group((burned / 10n ** 18n).toString()), pct: `${bps / 100n}.${String(bps % 100n).padStart(2, '0')}%` },
  };
}

/**
 * @param {object} o
 * @param {{from:number,to:number}} o.period   UTC ms, [from, to)
 * @param {Array<{kind:string, chain?:string, wallet?:string, created:number}>} [o.alerts]  the member's Wallet Watch alerts
 * @param {number} [o.watches]                  how many watches the member has
 * @param {object} [o.pass]                     { open, state, crew, graceEnds, countdownMs, grantedUntil }
 * @param {object} [o.daily]                    daily.statsFor(...) for the period, or null
 * @param {object} [o.burns]                    burnsOfWeek(...) or null
 * @param {Array<{host:string, fromUsd:number, toUsd:number}>|null} [o.radar]  null/undefined: no radar module
 * @returns {{ period, label, lines: Array<{k, icon, label, text}>, quiet: boolean, alerts: number }}
 */
export function composeCrewDigest({ period, alerts = [], watches = 0, pass = null, daily = null, burns = null, radar = null, now = Date.now() } = {}) {
  const { from, to } = period;
  const inWeek = (Array.isArray(alerts) ? alerts : []).filter((a) => Number(a?.created) >= from && Number(a?.created) < to);
  const watchA = inWeek.filter((a) => !GUARD_KINDS.has(a.kind));
  const guardA = inWeek.filter((a) => GUARD_KINDS.has(a.kind));
  const lines = [];
  const wallets = (xs) => new Set(xs.map((a) => shownWallet(a.wallet))).size;

  // Wallet Watch
  if (watchA.length) {
    const by = new Map();
    for (const a of watchA) { const l = kindLabel(a.kind); by.set(l, (by.get(l) ?? 0) + 1); }
    const kinds = [...by].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).slice(0, 4).map(([l, n]) => `${l} ×${n}`).join(', ');
    lines.push({ k: 'watch', icon: '🛡', label: 'Wallet Watch', text: `${plural(watchA.length, 'alert')} on ${plural(wallets(watchA), 'wallet')} · ${kinds}` });
  } else if (watches > 0) {
    lines.push({ k: 'watch', icon: '🛡', label: 'Wallet Watch', text: `nothing unusual on ${plural(watches, 'watched wallet')}` });
  } else {
    lines.push({ k: 'watch', icon: '🛡', label: 'Wallet Watch', text: 'no wallet watched yet: /watch 0x… in the bot' });
  }

  // Allowance Guard: approvals Wallet Watch saw (token, NFT, Permit2)
  if (guardA.length) {
    const ws = [...new Set(guardA.map((a) => shownWallet(a.wallet)))];
    lines.push({ k: 'guard', icon: '🔏', label: 'Allowance Guard', text: `${plural(guardA.length, 'new approval')} on ${ws.length === 1 ? ws[0] : plural(ws.length, 'wallet')} · check each one in the app` });
  } else if (watches > 0) {
    lines.push({ k: 'guard', icon: '🔏', label: 'Allowance Guard', text: 'no new approvals on your watched wallets' });
  }

  // Radar (optional module): cost-per-call changes of merchants the member watches
  if (Array.isArray(radar) && radar.length) {
    const xs = radar.filter((r) => HOST_RE.test(String(r?.host ?? '').toLowerCase()) && usdPer(r.fromUsd) && usdPer(r.toUsd)).slice(0, 3);
    if (xs.length) lines.push({ k: 'radar', icon: '📡', label: 'Radar', text: `${xs.map((r) => `${String(r.host).toLowerCase().slice(0, 48)}: cost per call ${usdPer(r.fromUsd)} → ${usdPer(r.toUsd)}`).join(' · ')}${radar.length > xs.length ? ` · +${radar.length - xs.length} more` : ''}` });
  }

  // Crew Pass
  if (pass?.open) {
    let text = null;
    if (pass.grantedUntil && Number(pass.grantedUntil) > now) text = `granted, ${plural(daysLeft(pass.grantedUntil, now), 'day')} left (until ${dayLabel(pass.grantedUntil)})`;
    else if (pass.state === 'active') text = 'active';
    else if (pass.state === 'grace' && Number(pass.graceEnds) > now) text = `grace period, ${plural(daysLeft(pass.graceEnds, now), 'day')} left (ends ${dayLabel(pass.graceEnds)})`;
    else if ((pass.state === 'pending' || pass.state === 'paused') && Number.isFinite(pass.countdownMs) && pass.countdownMs !== null) text = `active in about ${Math.max(1, Math.ceil(pass.countdownMs / 3_600_000))} h if your wallets keep holding`;
    else if (pass.state === 'paused') text = 'paused';
    else if (pass.state === 'pending') text = 'pending';
    if (text) lines.push({ k: 'pass', icon: '🎫', label: 'Crew Pass', text });
  }

  // Daily Break
  if (daily && daily.played > 0) {
    const bits = [`played ${daily.played} of 7 days`];
    if (Number.isInteger(daily.bestRank)) bits.push(`best rank #${daily.bestRank}`);
    if (daily.streak > 0) bits.push(`streak ${daily.streakCapped ? `${daily.streak}+` : daily.streak} ${daily.streak === 1 ? 'day' : 'days'}`);
    lines.push({ k: 'daily', icon: '🎯', label: 'Daily Break', text: bits.join(' · ') });
  } else if (daily) {
    lines.push({ k: 'daily', icon: '🎯', label: 'Daily Break', text: 'not played this week' });
  }

  // Burns (public chain data): counts and tokens only
  if (burns) {
    const w = burns.week.count ? `${plural(burns.week.count, 'burn')} this week (${burns.week.tokens} $LEEWAY)` : 'no burn this week';
    lines.push({ k: 'burns', icon: '🔥', label: 'Burns', text: `${w} · ${burns.total.tokens} burned in total` }); // no share of supply in this copy (not approved)
  }

  const quiet = !watchA.length && !guardA.length && !(daily && daily.played > 0) && !lines.some((l) => l.k === 'radar');
  return { period: { from, to }, label: periodLabel(from, to), lines, quiet, alerts: inWeek.length };
}

/**
 * Telegram HTML (parse_mode HTML) and inline buttons for a model. `links`: lib/miniapp/links.mjs createAppLinks()
 * (CREW_MINIAPP_LINKS); off or missing = no buttons.
 * @returns {{ html: string, buttons: Array<Array<object>> | null }}
 */
export function renderCrewDigest(model, { links = null, lang = 'en', params = { home: 'home', alerts: 'crew__alerts' } } = {}) {
  const head = `<b>⚓ Your Crew week</b> · ${esc(model.label)}`;
  const intro = model.quiet ? 'A quiet week on your side of the harbour.' : 'Your week with Leeway, in one message.';
  const body = model.lines.map((l) => `${l.icon} <b>${esc(l.label)}</b>: ${esc(l.text)}`).join('\n');
  const rows = [];
  const home = links?.enabled && typeof links.button === 'function' ? links.button(params.home, lang) : null;
  if (home) rows.push([home]);
  if (home && model.alerts > 0) {
    const a = links.button(params.alerts, lang);
    if (a) rows.push([{ ...a, text: '🔔 This week’s alerts' }]);
  }
  const cta = rows.length ? '<i>Everything in one place: open the app 👇</i>' : '<i>Details: /alerts and /status in this chat.</i>';
  const foot = 'You get this because you turned on the weekly summary in the app (More › Settings). Turn it off there any time.';
  let html = `${head}\n${esc(intro)}\n<blockquote>${body}</blockquote>\n${cta}\n${esc(foot)}`;
  if (html.length > DIGEST_MAX_CHARS) html = `${head}\n<blockquote>${model.lines.slice(0, 3).map((l) => `${l.icon} <b>${esc(l.label)}</b>: ${esc(l.text.slice(0, 200))}`).join('\n')}</blockquote>\n${cta}`;
  return { html, buttons: rows.length ? rows : null };
}
