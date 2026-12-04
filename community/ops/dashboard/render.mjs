// Server-rendered dashboard pages. Every value is escaped; forms carry the session CSRF token; no inline script or
// style (CSP: default-src 'none'; style-src 'self'; script-src 'self'). The only script, /ops/assets/ops.js, adds the
// copy button and the live refresh; every page works without it.
import { KINDS, STATUSES } from '../lib/db.mjs';
import { ATTRIBUTION } from '../lib/geo.mjs';
import { barTable, esc, fmt, lineChart, minuteBars } from './svg.mjs';

/** geo.db build counts (stored as JSON text) -> "711,243 country ranges · 489,858 ASN ranges · ..." */
const geoCounts = (raw) => {
  try { const c = JSON.parse(raw); return [['country', 'country ranges'], ['asn', 'ASN ranges'], ['tor', 'Tor exits'], ['dcAsn', 'hosting ASNs']].filter(([k]) => Number.isFinite(c[k])).map(([k, l]) => `${fmt(c[k])} ${l}`).join(' · '); }
  catch { return String(raw || ''); }
};
const iso = (t) => (t ? new Date(Number(t)).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '—');
const NAV = [['traffic', '/ops/', 'Traffic'], ['tickets', '/ops/tickets', 'Tickets'], ['leaderboard', '/ops/leaderboard', 'Leaderboard'], ['ip', '/ops/ip', 'IP checker'], ['audit', '/ops/audit', 'Audit log']];
const csrfField = (csrf) => `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
const geoCredit = `<p class="credit"><a href="${ATTRIBUTION.url}" rel="noopener noreferrer">${ATTRIBUTION.text}</a> (<a href="${ATTRIBUTION.licenseUrl}" rel="noopener noreferrer">${ATTRIBUTION.license}</a>) · Tor exits: Tor Project bulk exit list · hosting ASNs: own list + brianhama/bad-asn-list (MIT)</p>`;

export function layout({ title, active = '', csrf = null, body, flash = '' }) {
  const nav = csrf ? `<nav class="nav">${NAV.map(([id, href, label]) => `<a href="${href}"${id === active ? ' aria-current="page"' : ''}>${label}</a>`).join('')}<form method="post" action="/ops/logout" class="inline">${csrfField(csrf)}<button class="btn ghost" type="submit">Log out</button></form></nav>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><meta name="referrer" content="same-origin"><title>${esc(title)} · Leeway Ops</title><link rel="icon" href="data:,"><link rel="stylesheet" href="/ops/assets/ops.css"><script src="/ops/assets/ops.js" defer></script></head><body><header class="top"><div class="wrap"><a class="brand" href="/ops/">LEEWAY <span>OPS</span></a>${nav}</div></header><main class="wrap">${flash ? `<p class="flash">${esc(flash)}</p>` : ''}${body}</main></body></html>`;
}

export function loginPage({ csrf, error = '', configured = true }) {
  const body = configured
    ? `<section class="card narrow"><h1>Owner sign-in</h1>${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}<form method="post" action="/ops/login" class="stack">${csrfField(csrf)}<label>Password<input type="password" name="password" autocomplete="current-password" required maxlength="1024"></label><label>Authenticator code<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" required maxlength="7"></label><button class="btn gold" type="submit">Sign in</button></form><p class="muted small">Five failed attempts from one network lock that network out for 15 minutes. After many failed attempts from several networks, sign-in is guarded: only a current authenticator code gets the password checked. Every attempt is in the audit log; locked out anyway: docs/OPS-DEPLOY.md, "Locked out".</p></section>`
    : `<section class="card narrow"><h1>Not configured</h1><p>Set OPS_ADMIN_HASH and OPS_TOTP_SECRET (see docs/OPS-DEPLOY.md), then restart the service.</p></section>`;
  return layout({ title: 'Sign in', body });
}

const RANGES = [7, 30, 90, 365];
export function trafficPage({ csrf, days, series, live, tops, totals, geoAvailable, prune = null, capMb = 0 }) {
  const pick = `<div class="filters">${RANGES.map((d) => `<a class="chip${d === days ? ' on' : ''}" href="/ops/?days=${d}">${d} days</a>`).join('')}</div>`;
  const pts = (k) => series.map((d) => ({ label: d.day, value: d[k] }));
  const share = totals.pageviews + totals.bots ? Math.round((totals.bots / (totals.pageviews + totals.bots)) * 100) : 0;
  const tiles = `<div class="tiles"><div class="tile"><span>Visitors (daily, summed)</span><b>${fmt(totals.visitors)}</b></div><div class="tile"><span>Pageviews</span><b>${fmt(totals.pageviews)}</b></div><div class="tile"><span>Bot share</span><b>${share}%</b><small>${fmt(totals.bots)} flagged views, excluded</small></div><div class="tile live" id="live" data-live="/ops/api/live"><span>Live · last 30 min</span><b data-k="visitors">${fmt(live.visitors)}</b><small><span data-k="pageviews">${fmt(live.pageviews)}</span> views · <span data-k="bots">${fmt(live.bots)}</span> bot</small></div></div>`;
  const pruned = prune ? `<p class="error" role="status">On ${iso(prune.at)} the database reached its size cap (${fmt(capMb)} MB, OPS_MAX_DB_MB): ${fmt(prune.pruned)} raw events were deleted, ${fmt(prune.prunedToday)} of them from that day, so its totals are incomplete. Finished days before it keep their totals.</p>` : '';
  const body = `<div class="head"><h1>Traffic</h1>${pick}</div>${pruned}${tiles}
    <div class="grid2"><section class="card">${lineChart(pts('visitors'), { title: 'Visitors per day', unit: 'visitors' })}</section><section class="card">${lineChart(pts('pageviews'), { title: 'Pageviews per day', unit: 'views' })}</section></div>
    <section class="card">${minuteBars(live.perMinute, { title: 'Pageviews per minute, last 30 minutes' })}<table class="bars compact"><tbody>${live.pages.map((p) => `<tr><td class="key">${esc(p.key)}</td><td class="num">${fmt(p.pageviews)}</td></tr>`).join('') || '<tr><td class="muted">Nobody right now.</td></tr>'}</tbody></table></section>
    <div class="grid2">${barTable(tops.path, { title: 'Top pages', keyLabel: 'Path' })}${barTable(tops.ref, { title: 'Referrers', keyLabel: 'Host', empty: 'No external referrers yet.' })}</div>
    <div class="grid2">${barTable(tops.campaign, { title: 'UTM campaigns', keyLabel: 'source / medium / campaign', empty: 'No tagged visits yet.' })}${barTable(tops.country, { title: 'Countries', keyLabel: 'Country', empty: geoAvailable ? 'No data yet.' : 'Geo database not installed (scripts/refresh-geo.mjs).' })}</div>
    <div class="grid2">${barTable(tops.asn_class, { title: 'Network type (humans)', keyLabel: 'Class' })}${barTable(tops.bot, { title: 'Bots by reason (excluded above)', keyLabel: 'Reason', empty: 'No bots flagged.' })}</div>
    <p class="muted small">* Visitors are counted per UTC day with a salted hash that changes daily, so a range shows the sum of daily visitors, not unique people. Only visits after analytics consent reach this service. Raw events are kept 90 days, then only daily totals.</p>${geoAvailable ? geoCredit : ''}`;
  return layout({ title: 'Traffic', active: 'traffic', csrf, body });
}

const kindBadge = (k, restricted) => `<span class="badge k-${esc(k)}">${esc(k)}</span>${restricted ? ' <span class="badge restricted">restricted</span>' : ''}`;
export function ticketsPage({ csrf, list, total = list.length, filters, counts, flash }) {
  const sel = (name, opts, cur) => `<select name="${name}"><option value="">any ${name}</option>${opts.map((o) => `<option value="${esc(o)}"${o === cur ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  const form = `<form method="get" action="/ops/tickets" class="filters"><input type="search" name="q" value="${esc(filters.q || '')}" maxlength="100" placeholder="Search id, text or contact" aria-label="Search tickets by id, text or contact">${sel('kind', KINDS, filters.kind)}${sel('status', STATUSES, filters.status)}<select name="contact"><option value="">contact: any</option><option value="yes"${filters.contact === 'yes' ? ' selected' : ''}>has contact</option><option value="no"${filters.contact === 'no' ? ' selected' : ''}>no contact</option></select><label class="check"><input type="checkbox" name="spam" value="1"${filters.spam ? ' checked' : ''}> spam</label><button class="btn" type="submit">Filter</button></form>`;
  const sum = `<div class="filters">${STATUSES.map((s) => `<a class="chip" href="/ops/tickets?status=${s}">${s} <b>${fmt(counts[s] || 0)}</b></a>`).join('')}</div>`;
  const rows = list.map((t) => `<tr><td><a href="/ops/tickets/${esc(t.id)}">${esc(t.id)}</a></td><td>${kindBadge(t.kind, t.restricted)}</td><td><span class="badge s-${esc(t.status)}">${esc(t.status)}</span></td><td class="excerpt">${t.restricted ? '<span class="muted">(restricted: open to read)</span>' : esc(t.excerpt)}${t.suspect ? ' <span class="badge warn">suspect</span>' : ''}</td><td>${t.rating ? '★'.repeat(t.rating) : ''}</td><td>${t.has_contact ? 'yes' : ''}</td><td class="muted nowrap">${iso(t.created)}</td></tr>`).join('');
  const more = total > list.length ? `<p class="muted small">Showing the newest ${fmt(list.length)} of ${fmt(total)} matching tickets. Older ones are not listed: narrow the filters or search by id, text or contact to reach them.</p>` : `<p class="muted small">${fmt(total)} matching ticket${total === 1 ? '' : 's'}.</p>`;
  const body = `<div class="head"><h1>Tickets</h1>${sum}</div>${form}<section class="card"><table class="list"><thead><tr><th>ID</th><th>Kind</th><th>Status</th><th>Message</th><th>Rating</th><th>Contact</th><th>Received</th></tr></thead><tbody>${rows || '<tr><td colspan="7" class="muted">No tickets match.</td></tr>'}</tbody></table>${more}</section>`;
  return layout({ title: 'Tickets', active: 'tickets', csrf, body, flash });
}

/** Reply link for a contact: mailto: for an email (subject names the ticket), t.me for a Telegram handle. */
export function replyLink(contact, id) {
  const c = String(contact || '');
  if (/^@[A-Za-z][A-Za-z0-9_]{4,31}$/.test(c)) return `<a class="btn" href="https://t.me/${esc(c.slice(1))}" rel="noopener noreferrer" target="_blank">Reply on Telegram</a>`;
  if (/^[^\s@<>()",;:]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/.test(c)) return `<a class="btn" href="mailto:${esc(encodeURIComponent(c).replace(/%40/g, '@'))}?subject=${esc(encodeURIComponent(`Re: your report to Leeway (${id})`))}">Reply by email</a>`;
  return '';
}

export function ticketPage({ csrf, t, notes, issue = null, flash = '', error = '' }) {
  const statusForm = `<form method="post" action="/ops/tickets/${esc(t.id)}/status" class="inline">${csrfField(csrf)}<select name="status">${STATUSES.map((s) => `<option${s === t.status ? ' selected' : ''}>${s}</option>`).join('')}</select><button class="btn" type="submit">Set status</button></form>`;
  const spamForm = `<form method="post" action="/ops/tickets/${esc(t.id)}/spam" class="inline">${csrfField(csrf)}<input type="hidden" name="spam" value="${t.spam ? '0' : '1'}"><button class="btn ${t.spam ? '' : 'danger'}" type="submit">${t.spam ? 'Not spam' : 'Mark as spam'}</button></form>`;
  const creditForm = t.contact
    ? `<form method="post" action="/ops/tickets/${esc(t.id)}/credit" class="inline">${csrfField(csrf)}<label class="check"><input type="checkbox" name="optin" value="1"${t.credit_optin ? ' checked' : ''}> reporter agreed to be credited as</label><input name="name" maxlength="40" value="${esc(t.credit_name || '')}" placeholder="public name"><button class="btn" type="submit">Save credit</button></form><p class="muted small">Only tick this after the reporter said yes (for example in a reply). Without it the ticket never appears on the contributors board, and the contact is erased 180 days after the ticket is closed.</p>`
    : '<p class="muted small">No contact left, so the reporter cannot be credited.</p>';
  const md = t.restricted || !issue
    ? '<p class="muted">Restricted (security) tickets are never exported to a public issue. Handle them through a private advisory.</p>'
    : `<label class="stack">Title<input id="ghtitle" readonly value="${esc(issue.title)}"></label><button class="btn" type="button" data-copy="ghtitle" data-label="Copy title">Copy title</button>
      <label class="stack">Body<textarea id="ghmd" readonly rows="12">${esc(issue.body)}</textarea></label><button class="btn gold" type="button" data-copy="ghmd" data-label="Copy body">Copy body</button> <span class="muted small">Paste the title into GitHub's title field and the body below it. No contact data, IP or notes; emails, Telegram links, @mentions and phone numbers in the text are removed.</span>`;
  const reply = replyLink(t.contact, t.id);
  const del = `<form method="post" action="/ops/tickets/${esc(t.id)}/delete" class="stack">${csrfField(csrf)}<label class="check"><input type="checkbox" name="confirm" value="1" required> Delete this ticket and its notes permanently</label>${t.restricted ? `<label>Restricted ticket: type its id to confirm<input name="confirm_id" required pattern="${esc(t.id)}" autocomplete="off" placeholder="${esc(t.id)}"></label>` : ''}<button class="btn danger" type="submit">Delete ticket</button><p class="muted small">For a deletion request or a ticket sent by mistake. The audit log keeps that it was deleted (id, kind, status), not its content.</p></form>`;
  const body = `<p><a href="/ops/tickets">← Tickets</a></p><div class="head"><h1>${esc(t.id)}</h1><div>${kindBadge(t.kind, t.restricted)} <span class="badge s-${esc(t.status)}">${esc(t.status)}</span>${t.spam ? ' <span class="badge danger">spam</span>' : ''}${t.suspect ? ` <span class="badge warn">suspect: ${esc(t.suspect)}</span>` : ''}</div></div>${error ? `<p class="error" role="alert">${esc(error)}</p>` : ''}
  <div class="grid2"><section class="card"><h3>Message</h3><pre class="msg">${esc(t.message)}</pre><dl class="meta"><dt>Page</dt><dd>${esc(t.page || '—')}</dd><dt>Rating</dt><dd>${t.rating ? `${t.rating}/5` : '—'}</dd><dt>Contact</dt><dd>${esc(t.contact || '—')}${reply ? ` ${reply}` : ''}</dd><dt>Received</dt><dd>${iso(t.created)} (client clock ${iso(t.client_ts)})</dd><dt>Network</dt><dd>${esc(t.ip_prefix || '—')}${t.ip_full ? ` · full IP kept until ${iso(t.ip_full_expires)} for abuse handling: <code>${esc(t.ip_full)}</code>` : ' · full IP already erased'}</dd></dl></section>
  <section class="card"><h3>Triage</h3><div class="stack">${statusForm}${spamForm}${creditForm}</div><h3>Internal notes</h3><ul class="notes">${notes.map((n) => `<li><span class="muted small">${iso(n.at)}</span><pre>${esc(n.body)}</pre></li>`).join('') || '<li class="muted">No notes.</li>'}</ul><form method="post" action="/ops/tickets/${esc(t.id)}/note" class="stack">${csrfField(csrf)}<textarea name="body" rows="3" maxlength="4000" required placeholder="Internal note (never shown to the reporter)"></textarea><button class="btn" type="submit">Add note</button></form></section></div>
  <section class="card"><h3>GitHub issue</h3>${md}</section>
  <section class="card"><h3>Delete</h3>${del}</section>`;
  return layout({ title: t.id, active: 'tickets', csrf, body, flash });
}

export function leaderboardPage({ csrf, lb, contributors }) {
  const src = lb.sources.map((s) => `<li><b>${esc(s.id)}</b> <span class="badge ${s.status === 'ok' ? 's-resolved' : 'warn'}">${esc(s.status)}</span> <span class="muted small">${esc(s.note || '')}</span></li>`).join('');
  const tokens = (v) => (v && v !== '0' ? fmt(v) : '');
  const rows = lb.rows.map((r) => `<tr><td class="num">${r.rank}</td><td><code title="${esc(r.wallet || r.label)}">${esc(r.wallet ? `${r.wallet.slice(0, 6)}…${r.wallet.slice(-4)}` : r.label)}</code>${r.github ? ` <span class="muted">@${esc(r.github)}</span>` : ''}</td><td class="num">${fmt(r.points)}</td><td class="small muted">${r.breakdown ? esc(Object.entries(r.breakdown).map(([k, v]) => `${k} ${v}`).join(' · ')) : ''}</td><td>${r.sources.map((s) => `<span class="badge">${esc(s)}</span>`).join(' ')}</td><td class="num">${tokens(r.bountyTokens)}</td><td class="num">${tokens(r.rewardTokens)}</td><td class="num">${r.contestWins || ''}</td></tr>`).join('');
  const crows = contributors.map((c, i) => `<tr><td class="num">${i + 1}</td><td>${esc(c.name)}</td><td class="num">${fmt(c.resolved)}</td><td>${esc(c.kinds || '')}</td><td class="muted nowrap">${iso(c.last)}</td></tr>`).join('');
  const body = `<div class="head"><h1>Leaderboard${lb.demo ? ' <span class="badge warn">DEMO DATA</span>' : ''}</h1></div>
  <section class="card"><h3>Sources</h3><ul class="sources">${src}</ul><p class="muted small">Read from the public files the community tools publish to the site (the same data as leeway.icu/leaderboard.html, bounties.html and rewards.html). Nothing here is scored by hand.</p></section>
  <section class="card"><h3>Users</h3><table class="list"><thead><tr><th class="num">#</th><th>Wallet</th><th class="num">Season points</th><th>Breakdown</th><th>Sources</th><th class="num">Bounties $LEEWAY</th><th class="num">Holder rewards $LEEWAY</th><th class="num">Contest wins</th></tr></thead><tbody>${rows || '<tr><td colspan="8" class="muted">Nobody to rank yet. This list is built only from the public files the community tools publish under site/: leaderboard/latest.json (a quests season), bounties/latest.json (a bounty paid or in review), rewards/latest.json (a holder-rewards epoch) and contest/winners.json (a giveaway draw). None of them has been published yet (see Sources above); the list fills in after the first of these. OPS_COMMUNITY_DEMO=1 shows the site\'s demo data instead.</td></tr>'}</tbody></table></section>
  <section class="card"><h3>Ticket contributors</h3><table class="list"><thead><tr><th class="num">#</th><th>Name</th><th class="num">Resolved reports</th><th>Kinds</th><th>Last resolved</th></tr></thead><tbody>${crows || '<tr><td colspan="5" class="muted">Nobody yet. A reporter appears here only with a contact, a ticket resolved as valid, and their consent recorded on the ticket.</td></tr>'}</tbody></table></section>`;
  return layout({ title: 'Leaderboard', active: 'leaderboard', csrf, body });
}

export function ipPage({ csrf, query = '', result = null, error = '', geoMeta = {}, geoAvailable }) {
  const form = `<form method="post" action="/ops/ip" class="filters">${csrfField(csrf)}<input name="ip" value="${esc(query)}" placeholder="IPv4 or IPv6 address" maxlength="64" required autocomplete="off"><button class="btn gold" type="submit">Check</button></form>`;
  let out = error ? `<p class="error">${esc(error)}</p>` : '';
  if (result) {
    const g = result.geo;
    const flags = [g.tor && '<span class="badge danger">Tor exit</span>', g.datacenter && `<span class="badge warn">hosting / datacenter${g.datacenterSource ? ` (${esc(g.datacenterSource)})` : ''}: VPN or proxy likely</span>`, g.private && '<span class="badge">private / reserved</span>', !g.tor && !g.datacenter && !g.private && g.asn && '<span class="badge s-resolved">ISP / residential or mobile</span>'].filter(Boolean).join(' ') || '<span class="muted">no flag</span>';
    out += `<div class="grid2"><section class="card"><h3>${esc(g.ip)}</h3><dl class="meta"><dt>Range</dt><dd><code>${esc(result.prefix)}</code></dd><dt>Country</dt><dd>${esc(g.country || '—')}</dd><dt>ASN</dt><dd>${g.asn ? `AS${g.asn}` : '—'}</dd><dt>Organisation</dt><dd>${esc(g.org || '—')}</dd><dt>Flags</dt><dd>${flags}</dd></dl><p class="muted small">Offline data only: nothing was sent to any third party. VPN detection is a hint (hosting networks), not proof.</p></section>
    <section class="card"><h3>Tickets from ${esc(result.prefix)}</h3><table class="list"><tbody>${result.tickets.map((t) => `<tr><td><a href="/ops/tickets/${esc(t.id)}">${esc(t.id)}</a></td><td>${kindBadge(t.kind, t.restricted)}</td><td>${esc(t.status)}${t.spam ? ' · spam' : ''}</td><td class="muted nowrap">${iso(t.created)}</td></tr>`).join('') || '<tr><td class="muted">None.</td></tr>'}</tbody></table>
    <p class="muted small">Only tickets are listed. Pageview analytics are never shown here: visitors consented to being counted, not to abuse lookups.</p></section></div>`;
  }
  const status = geoAvailable ? `<p class="muted small">Database built ${esc(geoMeta.builtAt || '?')} from DB-IP ${esc(geoMeta.month || '?')} · ${esc(geoCounts(geoMeta.counts))}</p>` : '<p class="error">The offline IP database is not installed yet: run <code>node ops/scripts/refresh-geo.mjs</code> (docs/OPS.md). Until then only private ranges and prefixes are shown.</p>';
  const body = `<div class="head"><h1>IP checker</h1></div>${form}${status}${out}${geoCredit}`;
  return layout({ title: 'IP checker', active: 'ip', csrf, body });
}

export function auditPage({ csrf, list }) {
  const times = (a) => (Number(a.count) > 1 ? ` <span class="badge warn" title="repeated within the minute, last at ${esc(iso(a.last_at))}">×${fmt(a.count)}</span>` : '');
  const rows = list.map((a) => `<tr><td class="muted nowrap">${iso(a.at)}</td><td>${esc(a.action)}${times(a)}</td><td>${esc(a.target || '')}</td><td>${esc(a.detail || '')}</td><td class="muted">${esc(a.ip_prefix === '*' ? 'many networks' : a.ip_prefix || '')}</td></tr>`).join('');
  const everywhere = `<form method="post" action="/ops/logout-all" class="inline">${csrfField(csrf)}<button class="btn danger" type="submit">Sign out everywhere</button></form> <span class="muted small">Ends every dashboard session, in every browser, this one included.</span>`;
  return layout({ title: 'Audit log', active: 'audit', csrf, body: `<div class="head"><h1>Audit log</h1><div>${everywhere}</div></div><section class="card"><table class="list"><thead><tr><th>When</th><th>Action</th><th>Target</th><th>Detail</th><th>Network</th></tr></thead><tbody>${rows || '<tr><td colspan="5" class="muted">Empty.</td></tr>'}</tbody></table><p class="muted small">Failed and refused sign-ins are collapsed to one row per minute per network (×N), and into one "many networks" row once 30 such rows exist in the same minute.</p></section>` });
}

export const notFoundPage = (csrf) => layout({ title: 'Not found', csrf, body: '<section class="card narrow"><h1>Not found</h1><p><a href="/ops/">Back to the dashboard</a></p></section>' });
