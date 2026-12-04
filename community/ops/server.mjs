#!/usr/bin/env node
// Leeway Ops: a small self-hosted backend for leeway.icu (consented pageview analytics, tickets) plus the owner's
// dashboard at /ops/ (traffic, ticket inbox, users leaderboard, offline IP checker). Node built-ins only (node:sqlite
// needs Node >= 22.13). Runs on 127.0.0.1 behind the edge Caddy. Full design, privacy and runbook: docs/OPS.md.
//
// Public API (contract shared with the site; do not change without updating the site):
//   POST /api/t/event   {type:"pageview", path, ref, utm_source?, utm_medium?, utm_campaign?, lang?, screen?} -> 204
//   POST /api/tickets   {kind, message, page?, rating?, contact?, website, ts} -> {id} (+ notice for kind "security")
//   GET  /api/health    -> {ok:true}
// CORS: only https://leeway.icu (plus http://localhost / 127.0.0.1 with OPS_ALLOW_LOCALHOST=1).
//
// Env: OPS_ADMIN_HASH (scripts/hash-password.mjs), OPS_TOTP_SECRET (scripts/setup-totp.mjs), OPS_PORT (8790),
// OPS_HOST (127.0.0.1), OPS_DATA_DIR (community/ops/data), OPS_GEO_DB (<data>/geo.db), OPS_TRUST_PROXY=1 (behind
// Caddy: client IP = last X-Forwarded-For entry), OPS_ALLOWED_ORIGINS (comma list, default https://leeway.icu),
// OPS_ALLOW_LOCALHOST=1, OPS_PUBLIC_URL (dashboard origin, e.g. https://ops.leeway.icu), OPS_SITE_DIR (repo site/),
// OPS_COMMUNITY_DEMO=1, OPS_TELEGRAM_BOT_TOKEN + OPS_TELEGRAM_CHAT_ID (optional), OPS_TELEGRAM_INCLUDE_TEXT=1,
// OPS_TELEGRAM_INCLUDE_CONTACT=1. Secrets come from the environment only and are never logged.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_EVENT_BYTES, classifyBot, parseEvent } from './lib/analytics.mjs';
import { LOGIN_CSRF_COOKIE, SESSION, createAuth, loginCsrfCookie, newToken, parseCookies, safeEqual, sessionCookie } from './lib/auth.mjs';
import { DAY, STATUSES, openDb } from './lib/db.mjs';
import { openGeo } from './lib/geo.mjs';
import { dailySalt, normalizeIp, truncateIp, visitorId } from './lib/ip.mjs';
import { loadLeaderboard } from './lib/leaderboard.mjs';
import { ID_RE, MAX_TICKET_BYTES, SECURITY_NOTICE, githubIssueMarkdown, makeNotifier, newTicketId, parseTicket } from './lib/tickets.mjs';
import * as R from './dashboard/render.mjs';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const VERSION = '1.0.0';
export const LIMITS = Object.freeze({
  eventPerPrefixMinute: 120, eventGlobalMinute: 6000,
  ticketPerPrefixHour: 5, ticketGlobalHour: 60, // accepted tickets, counted in the database (survives restarts)
  ticketAttemptsPerPrefixHour: 30, ticketAttemptsGlobalHour: 600, // any POST, in memory (garbage, honeypot hits)
  formBytes: 16 * 1024,
});

/** Sliding-window counter, in memory (a restart resets it): hit(key) -> true when over the limit. */
export function limiter(max, windowMs, now) {
  const m = new Map();
  return {
    hit(key) {
      const t = now(); const xs = (m.get(key) || []).filter((x) => t - x < windowMs); xs.push(t); m.set(key, xs);
      if (m.size > 50_000) for (const [k, v] of m) if (!v.length || t - v[v.length - 1] >= windowMs) m.delete(k);
      return xs.length > max;
    },
    /** ms until hit(key) would pass again (0 if it would pass now): when enough old hits have left the window. */
    retryMs(key) {
      const t = now(); const xs = (m.get(key) || []).filter((x) => t - x < windowMs);
      return xs.length < max ? 0 : xs[xs.length - max] + windowMs - t;
    },
  };
}
/** Retry-After value in whole seconds, at least 1. */
const retrySecs = (ms) => String(Math.max(1, Math.ceil(ms / 1000)));

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length'] || 0);
    if (len > max) { reject(new HttpError(413, 'body too large')); req.resume(); return; }
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > max) { reject(new HttpError(413, 'body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const parseJson = (s) => { try { return JSON.parse(s); } catch { throw new HttpError(400, 'invalid JSON'); } };
const parseForm = (s) => Object.fromEntries(new URLSearchParams(s));

const DASH_HEADERS = {
  'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-frame-options': 'DENY', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', 'cross-origin-opener-policy': 'same-origin',
  // same-origin, not no-referrer: under no-referrer browsers send "Origin: null" on the dashboard's own form posts, and
  // the Origin check below would refuse every mutation. Other sites still get no referrer.
  'referrer-policy': 'same-origin',
};

/**
 * @param {object} o  see the env list above; tests pass everything explicitly
 * @param {Function} [o.now]
 * @param {Function} [o.fetchImpl]   Telegram fetch (tests: fake)
 * @param {Function} [o.saltSource]  () => { day, salt } (tests: fixed)
 */
export function createOps(o = {}) {
  const now = o.now || Date.now;
  const log = o.log || ((m) => console.log(`[ops] ${m}`));
  const dataDir = o.dataDir || path.join(HERE, 'data');
  const store = o.store || openDb(o.dbFile || path.join(dataDir, 'ops.db'));
  const geo = o.geo || openGeo(o.geoFile || path.join(dataDir, 'geo.db'));
  const auth = createAuth({ store, adminHash: o.adminHash, totpSecret: o.totpSecret, now });
  const salt = o.saltSource || dailySalt(now);
  const origins = new Set((o.allowedOrigins || ['https://leeway.icu']).map((x) => x.replace(/\/+$/, '')));
  const localhostOk = !!o.allowLocalhost;
  const publicOrigin = o.publicUrl ? new URL(o.publicUrl).origin : null;
  const siteDir = o.siteDir || path.resolve(HERE, '../../site');
  const notify = o.notifier !== undefined ? o.notifier : makeNotifier({ token: o.telegramToken, chatId: o.telegramChatId, fetchImpl: o.fetchImpl, includeText: !!o.telegramIncludeText, includeContact: !!o.telegramIncludeContact, dashboardUrl: o.publicUrl || '', log });
  const pending = new Set(); // notify promises (tests await them)
  const lim = {
    evPrefix: limiter(LIMITS.eventPerPrefixMinute, 60_000, now), evGlobal: limiter(LIMITS.eventGlobalMinute, 60_000, now),
    tkPrefix: limiter(LIMITS.ticketAttemptsPerPrefixHour, 3600_000, now), tkGlobal: limiter(LIMITS.ticketAttemptsGlobalHour, 3600_000, now),
  };
  const assets = Object.fromEntries(['ops.css', 'ops.js'].map((f) => [f, fs.readFileSync(path.join(HERE, 'dashboard/assets', f))]));

  const allowedOrigin = (origin) => !!origin && (origins.has(origin) || (localhostOk && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/.test(origin)));
  function clientIp(req) {
    if (o.trustProxy) {
      const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
      const last = normalizeIp(xff[xff.length - 1]);
      if (last) return last;
    }
    return normalizeIp(req.socket.remoteAddress) || '0.0.0.0';
  }
  const send = (res, status, body, headers = {}) => {
    const isStr = typeof body === 'string' || Buffer.isBuffer(body);
    res.writeHead(status, { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...(body !== null && !isStr ? { 'content-type': 'application/json; charset=utf-8' } : {}), ...headers });
    res.end(body === null ? undefined : isStr ? body : JSON.stringify(body));
  };
  const html = (res, status, page, headers = {}) => send(res, status, page, { 'content-type': 'text/html; charset=utf-8', ...DASH_HEADERS, ...headers });
  const redirect = (res, to, headers = {}) => send(res, 303, null, { location: to, ...DASH_HEADERS, ...headers });
  const corsHeaders = (origin) => (allowedOrigin(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin' } : { vary: 'Origin' });

  /* ---------- public API ---------- */

  async function apiEvent(req, res, origin) {
    const cors = corsHeaders(origin);
    if (origin && !allowedOrigin(origin)) return send(res, 403, { error: 'origin not allowed' }, cors);
    const ip = clientIp(req); const prefix = truncateIp(ip);
    if (lim.evGlobal.hit('g') || lim.evPrefix.hit(prefix)) return send(res, 429, { error: 'slow down' }, { ...cors, 'retry-after': '60' });
    const ct = String(req.headers['content-type'] || '');
    if (!/^(application\/json|text\/plain)\b/i.test(ct)) return send(res, 415, { error: 'send JSON' }, cors);
    const parsed = parseEvent(parseJson(await readBody(req, MAX_EVENT_BYTES)));
    if (!parsed.ok) return send(res, 400, { error: parsed.error }, cors);
    const ev = parsed.event; const t = now();
    const g = geo.lookup(ip);
    const ua = String(req.headers['user-agent'] || '');
    const bot = classifyBot({ ua, geo: g, origin, screen: ev.screen });
    const { salt: s } = salt();
    // The full IP stops here: only the prefix, country, ASN and class are stored.
    store.addEvent({ ...ev, ts: t, country: g.country, asn: g.asn, asn_class: g.cls, visitor: visitorId(s, prefix, ua), bot: bot.bot, bot_reason: bot.reason, ip_prefix: prefix });
    return send(res, 204, null, cors);
  }

  async function apiTicket(req, res, origin) {
    const cors = corsHeaders(origin);
    if (!allowedOrigin(origin)) return send(res, 403, { error: 'origin not allowed' }, cors);
    const ip = clientIp(req); const prefix = truncateIp(ip); const t = now();
    if (lim.tkGlobal.hit('g') || lim.tkPrefix.hit(prefix)) return send(res, 429, { error: 'Too many requests. Please try again later.' }, { ...cors, 'retry-after': retrySecs(Math.max(lim.tkGlobal.retryMs('g'), lim.tkPrefix.retryMs(prefix))) });
    if (!/^(application\/json|text\/plain)\b/i.test(String(req.headers['content-type'] || ''))) return send(res, 415, { error: 'send JSON' }, cors);
    const p = parseTicket(parseJson(await readBody(req, MAX_TICKET_BYTES)), t);
    if (!p.ok) return send(res, 400, { error: p.error }, cors);
    if (p.honeypot) return send(res, 200, { id: newTicketId() }, cors); // looks accepted; nothing stored, nobody notified
    // Retry-After: when the oldest ticket that keeps the count at the limit leaves the one-hour window.
    const freeAt = (limit, pfx) => { const n = store.countTicketsSince(t - 3600_000, pfx); return n < limit ? 0 : store.nthTicketSince(t - 3600_000, n - limit, pfx) + 3600_000; };
    const prefixFree = freeAt(LIMITS.ticketPerPrefixHour, prefix);
    if (prefixFree) return send(res, 429, { error: 'You have sent several reports in the last hour. Please try again later.' }, { ...cors, 'retry-after': retrySecs(prefixFree - t) });
    const globalFree = freeAt(LIMITS.ticketGlobalHour, null);
    if (globalFree) { log('ticket global limit reached'); return send(res, 429, { error: 'We are receiving too many reports right now. Please try again later.' }, { ...cors, 'retry-after': retrySecs(globalFree - t) }); }
    let id; do id = newTicketId(); while (store.ticketExists(id));
    const ticket = { ...p.ticket, id, created: t, ip_full: ip, ip_prefix: prefix };
    store.addTicket(ticket);
    if (notify) { const pr = Promise.resolve(notify(ticket)).catch(() => {}).finally(() => pending.delete(pr)); pending.add(pr); }
    return send(res, 200, ticket.restricted ? { id, notice: SECURITY_NOTICE } : { id }, cors);
  }

  /* ---------- dashboard ---------- */

  function requireSession(req, res) {
    const s = auth.sessionFrom(req.headers.cookie);
    if (!s) { redirect(res, '/ops/login'); return null; }
    return s;
  }
  /** Mutations: valid session + CSRF token in the form + (when sent) an Origin equal to the dashboard's. */
  async function requireMutation(req, res) {
    const s = auth.sessionFrom(req.headers.cookie);
    if (!s) { redirect(res, '/ops/login'); return null; }
    const origin = req.headers.origin;
    const self = publicOrigin || `${o.trustProxy ? 'https' : 'http'}://${req.headers.host}`;
    if (origin && origin !== self) { store.audit(now(), 'csrf.reject', null, 'origin mismatch', truncateIp(clientIp(req))); send(res, 403, 'Forbidden', DASH_HEADERS); return null; }
    const form = parseForm(await readBody(req, LIMITS.formBytes));
    if (!safeEqual(form.csrf, s.csrf)) { store.audit(now(), 'csrf.reject', null, 'bad token', truncateIp(clientIp(req))); send(res, 403, 'Forbidden', DASH_HEADERS); return null; }
    return { s, form };
  }

  function loginForm(req, res, { error = '', status = 200 } = {}) {
    // Keep a pre-login token the browser already holds: a second GET of this page (another tab, or the browser's
    // /favicon.ico request that the edge redirects to /ops/ and on to here) must not invalidate a form already open.
    const held = parseCookies(req.headers.cookie)[LOGIN_CSRF_COOKIE];
    const c = /^[A-Za-z0-9_-]{43}$/.test(held || '') ? held : newToken();
    return html(res, status, R.loginPage({ csrf: c, error, configured: auth.configured }), { 'set-cookie': loginCsrfCookie(c) });
  }

  async function dashboard(req, res, url) {
    const p = url.pathname; const m = req.method; const ipPrefix = truncateIp(clientIp(req));
    if (p === '/ops') return redirect(res, '/ops/');
    if (m === 'GET' && p.startsWith('/ops/assets/')) {
      const f = p.slice('/ops/assets/'.length);
      if (!assets[f]) return send(res, 404, 'Not found', DASH_HEADERS);
      return send(res, 200, assets[f], { ...DASH_HEADERS, 'content-type': f.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    }
    if (p === '/ops/login') {
      if (m === 'GET') return auth.sessionFrom(req.headers.cookie) ? redirect(res, '/ops/') : loginForm(req, res);
      if (m !== 'POST') return send(res, 405, 'Method not allowed', DASH_HEADERS);
      const form = parseForm(await readBody(req, LIMITS.formBytes));
      const cookie = parseCookies(req.headers.cookie)[LOGIN_CSRF_COOKIE];
      if (!safeEqual(form.csrf, cookie)) { store.audit(now(), 'csrf.reject', null, 'login form', ipPrefix); return loginForm(req, res, { error: 'The form expired. Please try again.', status: 403 }); }
      const r = auth.login({ password: form.password, code: form.code, ipPrefix });
      if (!r.ok) return loginForm(req, res, { status: r.reason === 'throttled' ? 429 : 401, error: r.reason === 'throttled' ? 'Too many failed attempts. Try again in 15 minutes.' : r.reason === 'not-configured' ? 'Sign-in is not configured.' : 'Wrong password or code.' });
      return redirect(res, '/ops/', { 'set-cookie': [sessionCookie(r.session.token, SESSION.absoluteMs / 1000), `${LOGIN_CSRF_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`] });
    }
    if (p === '/ops/logout' && m === 'POST') {
      const r = await requireMutation(req, res); if (!r) return;
      auth.logout(r.s, ipPrefix);
      return redirect(res, '/ops/login', { 'set-cookie': sessionCookie('', 0) });
    }

    if (m === 'GET') {
      const s = requireSession(req, res); if (!s) return;
      const t = now();
      if (p === '/ops/') {
        const days = [7, 30, 90, 365].includes(Number(url.searchParams.get('days'))) ? Number(url.searchParams.get('days')) : 30;
        const from = new Date(t - (days - 1) * DAY).toISOString().slice(0, 10);
        const series = store.series(from, t);
        const totals = series.reduce((a, d) => ({ visitors: a.visitors + d.visitors, pageviews: a.pageviews + d.pageviews, bots: a.bots + d.bots }), { visitors: 0, pageviews: 0, bots: 0 });
        const tops = Object.fromEntries(['path', 'ref', 'campaign', 'country', 'asn_class', 'bot'].map((d) => [d, store.top(d, from, t, 15)]));
        return html(res, 200, R.trafficPage({ csrf: s.csrf, days, series, live: store.live(t), tops, totals, geoAvailable: geo.available }));
      }
      if (p === '/ops/api/live') { const l = store.live(t); return send(res, 200, { visitors: l.visitors, pageviews: l.pageviews, bots: l.bots, perMinute: l.perMinute }, DASH_HEADERS); }
      if (p === '/ops/tickets') {
        const f = { kind: url.searchParams.get('kind') || '', status: url.searchParams.get('status') || '', contact: url.searchParams.get('contact') || '', spam: url.searchParams.get('spam') === '1' };
        return html(res, 200, R.ticketsPage({ csrf: s.csrf, list: store.listTickets(f), filters: f, counts: store.ticketCounts(), flash: url.searchParams.get('done') ? 'Saved.' : '' }));
      }
      const tm = /^\/ops\/tickets\/(T-[A-Z0-9]{6})$/.exec(p);
      if (tm && ID_RE.test(tm[1])) {
        const tk = store.getTicket(tm[1]); if (!tk) return html(res, 404, R.notFoundPage(s.csrf));
        if (tk.restricted) store.audit(t, 'ticket.view_restricted', tk.id, null, ipPrefix);
        return html(res, 200, R.ticketPage({ csrf: s.csrf, t: tk, notes: store.notesFor(tk.id), markdown: tk.restricted ? '' : githubIssueMarkdown(tk), flash: url.searchParams.get('done') ? 'Saved.' : '' }));
      }
      if (p === '/ops/leaderboard') return html(res, 200, R.leaderboardPage({ csrf: s.csrf, lb: loadLeaderboard(siteDir, { demo: !!o.communityDemo }), contributors: store.contributors() }));
      if (p === '/ops/ip') return html(res, 200, R.ipPage({ csrf: s.csrf, geoMeta: geo.meta(), geoAvailable: geo.available }));
      if (p === '/ops/audit') return html(res, 200, R.auditPage({ csrf: s.csrf, list: store.auditList(300) }));
      return html(res, 404, R.notFoundPage(s.csrf));
    }

    if (m === 'POST') {
      const r = await requireMutation(req, res); if (!r) return;
      const { s, form } = r; const t = now();
      if (p === '/ops/ip') {
        // POST, not GET: the address never lands in a URL or an access log. The audit keeps only the prefix.
        const ip = normalizeIp(form.ip);
        if (!ip) return html(res, 400, R.ipPage({ csrf: s.csrf, query: String(form.ip || '').slice(0, 64), error: 'Not an IPv4 or IPv6 address.', geoMeta: geo.meta(), geoAvailable: geo.available }));
        const prefix = truncateIp(ip);
        store.audit(t, 'ip.lookup', prefix, null, ipPrefix);
        const result = { geo: geo.lookup(ip), prefix, tickets: store.ticketsByPrefix(prefix), events: store.eventsByPrefix(prefix), eventCount: store.eventCountByPrefix(prefix) };
        return html(res, 200, R.ipPage({ csrf: s.csrf, query: ip, result, geoMeta: geo.meta(), geoAvailable: geo.available }));
      }
      const tm = /^\/ops\/tickets\/(T-[A-Z0-9]{6})\/(status|note|spam|credit)$/.exec(p);
      if (tm && ID_RE.test(tm[1]) && store.getTicket(tm[1])) {
        const [, id, action] = tm;
        if (action === 'status') { if (!STATUSES.includes(form.status)) return send(res, 400, 'bad status', DASH_HEADERS); store.setStatus(id, form.status, t); store.audit(t, 'ticket.status', id, form.status, ipPrefix); }
        if (action === 'note') { const body = String(form.body || '').trim().slice(0, 4000); if (!body) return send(res, 400, 'empty note', DASH_HEADERS); store.addNote(id, body, t); store.audit(t, 'ticket.note', id, null, ipPrefix); }
        if (action === 'spam') { const spam = form.spam === '1'; store.setSpam(id, spam, t); store.audit(t, spam ? 'ticket.spam' : 'ticket.unspam', id, null, ipPrefix); }
        if (action === 'credit') {
          const optin = form.optin === '1'; const name = String(form.name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);
          if (optin && !name) return send(res, 400, 'a public name is required', DASH_HEADERS);
          if (optin && !store.getTicket(id).contact) return send(res, 400, 'no contact on this ticket', DASH_HEADERS);
          store.setCredit(id, optin, name, t); store.audit(t, optin ? 'ticket.credit_on' : 'ticket.credit_off', id, optin ? name : null, ipPrefix);
        }
        return redirect(res, `/ops/tickets/${id}?done=1`);
      }
      return send(res, 404, 'Not found', DASH_HEADERS);
    }
    return send(res, 405, 'Method not allowed', DASH_HEADERS);
  }

  /* ---------- router ---------- */

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url, 'http://local'); } catch { return send(res, 400, { error: 'bad url' }); }
    const origin = req.headers.origin || '';
    try {
      if (url.pathname.startsWith('/api/')) {
        if (req.method === 'OPTIONS') {
          if (!allowedOrigin(origin)) return send(res, 403, null, { vary: 'Origin' });
          return send(res, 204, null, { ...corsHeaders(origin), 'access-control-allow-methods': 'POST, GET', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' });
        }
        if (url.pathname === '/api/health' && req.method === 'GET') return send(res, 200, { ok: true, version: VERSION }, { ...corsHeaders(origin), 'cache-control': 'no-store' });
        if (url.pathname === '/api/t/event' && req.method === 'POST') return await apiEvent(req, res, origin);
        if (url.pathname === '/api/tickets' && req.method === 'POST') return await apiTicket(req, res, origin);
        return send(res, 404, { error: 'not found' }, corsHeaders(origin));
      }
      if (url.pathname === '/ops' || url.pathname.startsWith('/ops/')) return await dashboard(req, res, url);
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message }, url.pathname.startsWith('/api/') ? corsHeaders(origin) : {});
      log(`error ${req.method} ${url.pathname}: ${e.message}`);
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
    }
  }

  /** Hourly: aggregate finished days, apply retention, pick up a refreshed geo.db. */
  function runJobs() {
    const r = store.runRetention(now());
    geo.reload();
    return r;
  }

  return { handle, store, geo, auth, runJobs, flush: () => Promise.all([...pending]), close: () => { store.close(); geo.close(); } };
}

export function configFromEnv(env = process.env) {
  const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
  const dataDir = env.OPS_DATA_DIR || path.join(HERE, 'data');
  return {
    port: Number(env.OPS_PORT || 8790), host: env.OPS_HOST || '127.0.0.1', dataDir,
    geoFile: env.OPS_GEO_DB || path.join(dataDir, 'geo.db'),
    adminHash: env.OPS_ADMIN_HASH || '', totpSecret: env.OPS_TOTP_SECRET || '',
    trustProxy: env.OPS_TRUST_PROXY === '1', allowLocalhost: env.OPS_ALLOW_LOCALHOST === '1',
    allowedOrigins: list(env.OPS_ALLOWED_ORIGINS).length ? list(env.OPS_ALLOWED_ORIGINS) : ['https://leeway.icu'],
    publicUrl: env.OPS_PUBLIC_URL || '', siteDir: env.OPS_SITE_DIR || undefined, communityDemo: env.OPS_COMMUNITY_DEMO === '1',
    telegramToken: env.OPS_TELEGRAM_BOT_TOKEN || '', telegramChatId: env.OPS_TELEGRAM_CHAT_ID || '',
    telegramIncludeText: env.OPS_TELEGRAM_INCLUDE_TEXT === '1', telegramIncludeContact: env.OPS_TELEGRAM_INCLUDE_CONTACT === '1',
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cfg = configFromEnv();
  const ops = createOps(cfg);
  if (!ops.auth.configured) console.warn('[ops] OPS_ADMIN_HASH / OPS_TOTP_SECRET not set: the dashboard login is disabled (the public API still works)');
  if (!ops.geo.available) console.warn('[ops] no geo.db yet: run node ops/scripts/refresh-geo.mjs (country/ASN/bot flags stay empty until then)');
  const server = http.createServer((req, res) => { ops.handle(req, res); });
  server.headersTimeout = 10_000; server.requestTimeout = 15_000; server.keepAliveTimeout = 5_000;
  server.listen(cfg.port, cfg.host, () => console.log(`[ops] Leeway Ops ${VERSION} on http://${cfg.host}:${cfg.port} (data ${cfg.dataDir})`));
  const job = () => { try { const r = ops.runJobs(); console.log(`[ops] retention ${JSON.stringify(r)}`); } catch (e) { console.error(`[ops] retention failed: ${e.message}`); } };
  job(); setInterval(job, 3600_000).unref();
  process.on('SIGHUP', () => { ops.geo.reload(true); console.log('[ops] geo.db reloaded'); });
  const stop = () => { server.close(() => { ops.close(); process.exit(0); }); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
