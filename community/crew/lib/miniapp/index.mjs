// Leeway Mini App API (/app-api/*), served by the crew service (server.mjs mounts it with one line). Same origin as
// the Mini App (leeway.icu/app/), so: no CORS headers, a request with a foreign Origin is refused, and the session
// travels in "Authorization: Bearer" (never a cookie: nothing for a cross-site request to ride on).
//
//   POST /app-api/auth          { initData }  -> { token, expiresAt, user: { firstName, username } }   (lib/miniapp/auth.mjs)
//   GET  /app-api/session       -> { ok, expiresAt }   (is my token still good?)
//   *    /app-api/<module>/...  every other route needs the session (auth.requireSession). Modules register below:
//          crew  lib/miniapp/crew.mjs
//          home  lib/miniapp/home.mjs (the home feed; passed in o.modules, reads crew and daily through attach)
//          radar lib/miniapp/radar.mjs (x402 Radar; passed in o.modules by server.mjs)
//        another screen's backend passes its module in o.modules (one line in server.mjs)
// Errors: { error: <machine code>, message: <for people> }; 429 adds Retry-After.
// Off (503 auth_off) until both CREW_BOT_TOKEN and CREW_MINIAPP_SESSION_SECRET are set.
import { rateKey } from '../../../ops/lib/ip.mjs';
import { limiter, makeClientIp } from '../../../ops/lib/net.mjs';
import { AuthError, createMiniAppAuth } from './auth.mjs';
import { createCrewRoutes } from './crew.mjs';

export const APP_API_PREFIX = '/app-api/';
// The global per-minute caps are a backstop for the whole service, sized from the load test (D:/leeway-review/
// crew-scale/REPORT.md): a Mini App open is an auth and about six calls, so 1,000 people opening a shared link at once
// are ~1,000 auths and ~6,000 calls inside a few seconds. Below the old caps (1,200 / 6,000 a minute) such a burst
// used the whole minute up and everyone after it got 429 until the window slid. CPU is guarded by the in-flight cap
// of lib/obs/ops.mjs, which answers 429 + Retry-After at once instead. CREW_APP_* in server.mjs override these.
export const APP_API_LIMITS = Object.freeze({
  authPerNetworkMinute: 30, authGlobalMinute: 6000,
  callsPerAccountMinute: 120, callsGlobalMinute: 60_000,
  maxBody: 8 * 1024,
});
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'x-robots-tag': 'noindex' };
const MODULE_RE = /^[a-z][a-z0-9-]{0,23}$/;

/** True for a request path the Mini App API serves (server.mjs routes these here, everything else to /api/crew). */
export const isMiniAppPath = (url) => typeof url === 'string' && (url === '/app-api' || url.startsWith(APP_API_PREFIX) || url.startsWith('/app-api?'));

class HttpError extends Error { constructor(status, code, msg) { super(msg); this.status = status; this.code = code; } }

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length'] || 0);
    if (len > max) { reject(new HttpError(413, 'too_large', 'Request too large.')); req.resume(); return; }
    const chunks = []; let n = 0; let done = false;
    req.on('data', (c) => { n += c.length; if (n > max) { if (!done) { done = true; reject(new HttpError(413, 'too_large', 'Request too large.')); } req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

/**
 * @param {object} o
 * @param {object} o.store, o.cfg, o.linker          the crew service objects
 * @param {string} o.botToken                         CREW_BOT_TOKEN (initData HMAC); never logged, never sent
 * @param {string} o.sessionSecret                    CREW_MINIAPP_SESSION_SECRET (>= 32 characters)
 * @param {object} [o.modules]                        extra route modules { name: { route, fields } } (other screens)
 * @param {string[]} [o.allowedOrigins]               default https://leeway.icu; o.allowLocalhost for tests
 */
export function createMiniAppApi(o) {
  const now = o.now || Date.now;
  const log = o.log || ((m) => console.log(`[crew] app-api: ${m}`));
  const auth = o.auth || createMiniAppAuth({ botToken: o.botToken, sessionSecret: o.sessionSecret, now, limits: o.authLimits });
  const origins = new Set((o.allowedOrigins || ['https://leeway.icu']).map((x) => x.replace(/\/+$/, '')));
  const localhostOk = !!o.allowLocalhost;
  const originOk = (origin) => !origin || origins.has(origin) || (localhostOk && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/.test(origin));
  const ipOf = makeClientIp({ trustProxy: !!o.trustProxy, proxySecret: o.proxySecret || '', trustedProxies: o.trustedProxies || [] });
  const modules = Object.create(null);
  modules.crew = createCrewRoutes({ store: o.store, cfg: o.cfg, linker: o.linker, launched: o.launched, ownerId: o.ownerId, watch: o.watch, alertsOn: o.alertsOn, publicUrl: o.publicUrl, claims: o.claims, now, log });
  for (const [k, v] of Object.entries(o.modules || {})) if (MODULE_RE.test(k) && v && typeof v.route === 'function') modules[k] = v;
  // a module that reads other modules (home: lib/miniapp/home.mjs) gets them once, after every module is in place
  for (const v of Object.values(modules)) if (typeof v.attach === 'function') v.attach(Object.freeze({ ...modules }));
  const L = { ...APP_API_LIMITS, ...(o.limits || {}) };
  const lim = {
    authNet: limiter(L.authPerNetworkMinute, 60_000, now), authAll: limiter(L.authGlobalMinute, 60_000, now),
    callAcct: limiter(L.callsPerAccountMinute, 60_000, now), callAll: limiter(L.callsGlobalMinute, 60_000, now),
    join: limiter(3, 60_000, now), watch: limiter(20, 60_000, now), claim: limiter(5, 60_000, now),
  };
  const send = (res, status, body, headers = {}) => { res.writeHead(status, { ...JSON_HEADERS, ...headers }); res.end(body === null ? undefined : JSON.stringify(body)); };
  const tooMany = (ms, message) => ({ status: 429, body: { error: 'rate_limited', message }, headers: { 'retry-after': String(Math.max(1, Math.ceil(ms / 1000))) } });
  async function jsonBody(req) {
    const ct = String(req.headers['content-type'] || '');
    if (!/^(application\/json|text\/plain)\b/i.test(ct)) throw new HttpError(415, 'bad_content_type', 'Send JSON.');
    let v;
    try { v = JSON.parse(await readBody(req, L.maxBody)); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, 'bad_json', 'Invalid JSON.'); }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'bad_json', 'Send a JSON object.');
    return v;
  }
  const pick = (b, keys) => { for (const k of Object.keys(b)) if (!keys.includes(k)) throw new HttpError(400, 'bad_field', `Unknown field "${String(k).slice(0, 30)}".`); return b; };

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url, 'http://local'); } catch { return send(res, 400, { error: 'bad_url', message: 'Bad URL.' }); }
    try {
      const p = url.pathname;
      if (!p.startsWith(APP_API_PREFIX)) return send(res, 404, { error: 'not_found', message: 'Not found.' });
      if (!originOk(String(req.headers.origin || ''))) return send(res, 403, { error: 'origin', message: 'Origin not allowed.' });
      if (req.method === 'OPTIONS') return send(res, 403, null); // same origin only: no preflight is ever needed
      if (p === '/app-api/auth') {
        if (req.method !== 'POST') return send(res, 405, { error: 'method', message: 'Method not allowed.' });
        const key = rateKey(ipOf.clientIp(req)) ?? 'unknown';
        if (lim.authNet.hit(key)) { const r = tooMany(lim.authNet.retryMs(key), 'Too many sign-ins from your network. Please wait a minute.'); return send(res, r.status, r.body, r.headers); }
        if (lim.authAll.hit('g')) { const r = tooMany(lim.authAll.retryMs('g'), 'The service is busy. Please try again in a minute.'); return send(res, r.status, r.body, r.headers); }
        const b = pick(await jsonBody(req), ['initData']);
        return send(res, 200, { ok: true, ...auth.exchange(b.initData) });
      }
      // everything below needs a session
      const session = auth.requireSession(req);
      if (lim.callAcct.hit(session.sub)) { const r = tooMany(lim.callAcct.retryMs(session.sub), 'Too many requests. Please wait a minute.'); return send(res, r.status, r.body, r.headers); }
      if (lim.callAll.hit('g')) { const r = tooMany(lim.callAll.retryMs('g'), 'The service is busy. Please try again in a minute.'); return send(res, r.status, r.body, r.headers); }
      if (p === '/app-api/session') return req.method === 'GET' ? send(res, 200, { ok: true, expiresAt: session.exp }) : send(res, 405, { error: 'method', message: 'Method not allowed.' });
      const m = /^\/app-api\/([a-z][a-z0-9-]{0,23})(?:\/(.{1,200}))?$/.exec(p);
      const mod = m && Object.hasOwn(modules, m[1]) ? modules[m[1]] : null;
      if (!mod) return send(res, 404, { error: 'not_found', message: 'Not found.' });
      const sub = m[2] ?? '';
      let body = null;
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
        body = await jsonBody(req);
        const allowed = mod.fields && Object.hasOwn(mod.fields, sub) ? mod.fields[sub] : null;
        if (allowed) pick(body, allowed);
      } else req.resume();
      const rate = (kind) => {
        const l = Object.hasOwn(lim, kind) && ['join', 'watch', 'claim'].includes(kind) ? lim[kind] : null;
        if (!l || !l.hit(session.sub)) return null;
        return tooMany(l.retryMs(session.sub), 'Too many changes. Please wait a minute.');
      };
      const r = await mod.route({ method: req.method, path: sub, session, body, rate, query: url.searchParams });
      return send(res, r.status, r.body, r.headers || {});
    } catch (e) {
      if (e instanceof AuthError || e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message });
      log(`error ${req.method} ${String(url.pathname).slice(0, 60)}: ${String(e.message).slice(0, 200)}`);
      if (!res.headersSent) send(res, 500, { error: 'internal', message: 'Something went wrong. Please try again.' });
    }
  }
  return { handle, auth, requireSession: auth.requireSession, ready: ipOf.ready, close: () => ipOf.close() };
}
