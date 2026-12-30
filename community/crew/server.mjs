#!/usr/bin/env node
// Leeway Crew Pass service: the HTTP API on 127.0.0.1 behind the edge Caddy at leeway.icu/api/crew, plus (when
// CREW_BOT_TOKEN is set) the Telegram bot @LeewayProBot, Wallet Watch (alerts through the same bot) and the hourly
// re-check, in one process with one SQLite file and one store object.
// Node built-ins plus viem (node:sqlite needs Node >= 22.13). Design: docs/design/crew-pass.md. Runbook: README.md.
//
// API (contract shared with site/crew/join.js):
//   POST /api/crew/nonce   {code, address?}                       -> SIWE parameters (+ message when address given)
//   POST /api/crew/link    {code, address, message, signature}    -> {ok, wallet, kind, pass}
//   GET  /api/crew/status?code=                                   -> {linked, wallets (masked), pass, account, code}
//        (no balances: whoever holds a forwarded link sees no amounts)
//   GET  /api/crew/health                                         -> {ok, version, open, alerts}
//   POST /api/crew/hook/<feed id>  signed body from a member's leeway-mcp server (agent alerts, M4, lib/alerts.mjs):
//        X-Leeway-Signature: sha256=<hex HMAC>; no Origin needed (server to server), no CORS headers
//   Errors: {error: <machine code>, message: <for people>}; 429 adds {scope: "network"|"global"} and Retry-After.
// CORS: only https://leeway.icu (plus http://localhost / 127.0.0.1 with CREW_ALLOW_LOCALHOST=1, tests only). POSTs
// must carry an allowed Origin.
//
// Env: CREW_BOT_TOKEN (optional here, never logged), CREW_BOT_USERNAME (LeewayProBot), CREW_PORT (8791),
// CREW_HOST (127.0.0.1), CREW_DATA_DIR (community/crew/data), CREW_CONFIG (community/crew/config.json), CREW_RPC_URL,
// CREW_TRUST_PROXY=1 + CREW_PROXY_SECRET (header X-Leeway-Proxy) + CREW_TRUSTED_PROXIES, CREW_ALLOWED_ORIGINS
// (default https://leeway.icu), CREW_ALLOW_LOCALHOST=1, CREW_OWNER_ID (Telegram id allowed to /crewstats).
// Wallet Watch (lib/watch, WATCH.md): CREW_WATCH_RPC_BASE (optional paid RPC for full coverage on Base),
// CREW_WATCH_RPC_ROBINHOOD, CREW_WATCH_CHAINS (default: config launchChains), CREW_OPS_CHAT_ID (owner chat for chain
// failure notices; default CREW_OWNER_ID), CREW_WATCH_BLOCKLIST. CREW_MEM_ALARM_MB (owner alarm above this resident
// memory, default 400 with the compose limit of 512 MB).
// Agent alerts (M4): CREW_ALERTS_FEED_KEY (64+ hex, required to switch them on; never logged), CREW_LEDGER_KEY (64+
// hex: keys the burn payment ledger chain; unset = plain hashes, with a warning), CREW_PUBLIC_URL
// (https://leeway.icu: the webhook URL shown to members). Agent profiles (M5): CREW_PROFILES_DIR (the directory served
// as leeway.icu/agent/ for <slug>.json and badge/<slug>.svg; default <CREW_DATA_DIR>/public/agent), CREW_OWNER_ID
// (moderation: /queue /approve /reject /takedown).
// The Mini App menu button and /start button (lib/miniapp/menu.mjs): CREW_MINIAPP_MENU=1 (default off), on CREW_MINIAPP_URL.
// x402 Radar (lib/miniapp/radar.mjs, /app-api/radar/*): CREW_X402_RADAR=1 (default off), CREW_X402_RADAR_ALERTS=1,
// CREW_X402_RADAR_EVERY_MIN (30), CREW_X402_RADAR_MAX (200), CREW_X402_RADAR_PER_HOST (5), CREW_X402_RADAR_INDEX; the
// file <CREW_DATA_DIR>/x402-radar.pause stops probing without a restart.
// The $LEEWAY buy feed of the bot-only service (createCrewBuyFeed, probot/buys.mjs): PROBOT_BUY_CHATS (off when empty),
// PROBOT_BUY_MIN_ETH, PROBOT_BUY_SELLS, PROBOT_BUY_TEAM, PROBOT_BUY_GIF, PROBOT_BUY_BACKFILL_MINUTES and the other
// PROBOT_BUY_* lines, read under the same names as leeway-probot; its state in CREW_DATA_DIR/buys.json and buys-media.json.
// The chat guard of the bot-only service (probot/chatguard.mjs): PROBOT_GUARD_CHATS (off when empty), PROBOT_GUARD_STAFF,
// PROBOT_GUARD_RESTRICT, PROBOT_GUARD_LINKS and the other PROBOT_GUARD_* lines, read under the same names; state in
// CREW_DATA_DIR/chatguard.json.
// Scale and operations (lib/obs/ops.mjs, D:/leeway-review/crew-scale/RUNBOOK.md): GET /healthz (no auth) and GET /metrics
// (Prometheus text, Bearer CREW_METRICS_TOKEN of 32+ characters; unset = 404). CREW_MAX_CONNECTIONS (sockets, default
// 4096: keep LimitNOFILE above it), CREW_MAX_INFLIGHT (requests handled at once, long-polls aside; default 512, then
// 429 + Retry-After), CREW_CONSOLE_POLLS (relay long-polls waiting at once, default 2048), CREW_CONSOLE_QUEUE_MB (64)
// and CREW_CONSOLE_STATE_MB (128) (relay memory budgets), CREW_APP_AUTH_GLOBAL_MINUTE / CREW_APP_CALLS_GLOBAL_MINUTE
// (Mini App backstop caps), CREW_SHUTDOWN_MS (drain time on SIGTERM, default 8000), CREW_LOG_FORMAT=json (JSON lines;
// every line is scrubbed of tokens, sessions, initData and full addresses either way).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTelegram } from '../contest/lib.mjs';
import { ALERT_LIMITS, HOOK_PATH, createAlerts } from './lib/alerts.mjs';
import { createAlertsBilling } from './lib/alerts-billing.mjs';
import { createProfiles } from './lib/profiles.mjs';
import { DEFAULT_CONFIG, DEFAULT_DATA_DIR, isOpen, lc, loadCrewConfig, makeExclusions, maskAddr } from './lib/config.mjs';
import { createHolding, httpRpc } from './lib/holding.mjs';
import { LinkError, createLinker, isUsernameLabel, makeSignatureVerifier } from './lib/link.mjs';
import { rateKey } from '../ops/lib/ip.mjs';
import { limiter, makeClientIp } from '../ops/lib/net.mjs';
import { DUE_SWEEP_MS, RECHECK_EVERY_MS, RECHECK_RETRY_MS, createRecheckMonitor, createRecheckWatchdog, evaluateMember, fmtDuration, moveMessage, passView, runDue, runRecheck } from './lib/recheck.mjs';
import { RETENTION_EVERY_MS, openStore } from './lib/store.mjs';
import { createWatchEngine } from './lib/watch/engine.mjs';
import { createMiniAppApi, isMiniAppPath } from './lib/miniapp/index.mjs';
import { createCheckModule } from './lib/miniapp/check.mjs';
import { createDailyRoutes } from './lib/miniapp/daily.mjs';
import { createHomeModule } from './lib/miniapp/home.mjs';
import { PARAMS as APP, appLinksFromEnv } from './lib/miniapp/links.mjs';
import { miniAppMenuFromEnv } from './lib/miniapp/menu.mjs';
import { createAllowancesModule } from './lib/miniapp/allowances.mjs';
import { createDemoRoutes } from './lib/miniapp/demo.mjs';
import { makeNotifier } from './lib/watch/notifier.mjs';
import { createCrewDigest } from './lib/digest/index.mjs';
import { tr } from '../probot/i18n.mjs';
import { RELAY_PREFIX as CONSOLE_PREFIX, createConsoleRelay } from './lib/miniapp/console-relay.mjs';
import { createRadarFromEnv } from './lib/miniapp/radar.mjs';
import { createOps } from './lib/obs/ops.mjs';
import { installLogHygiene } from './lib/obs/log.mjs';

/**
 * Owner Console relay first (lib/miniapp/console-relay.mjs), then `next`. The relay is not a lib/miniapp module: its
 * machine routes have no Mini App session and a state runs to 256 KiB (modules: session required, 8 KiB bodies); it has
 * its own auth, CORS and limits. relay null = everything goes to `next` (where /app-api/console/* is a 404).
 */
export const withConsoleRelay = (relay, next) => (req, res) => { if (relay && String(req.url).startsWith(CONSOLE_PREFIX)) relay.handle(req, res); else next(req, res); };

export const VERSION = '1.2.0';
// Sockets the process accepts at once (CREW_MAX_CONNECTIONS). Was 256: the Owner Console's long-polls (one socket per
// paired machine and per open phone, 10 to 25 s each) filled it at ~250 paired users and every new connection was
// reset, sign-ins included (load test, crew-scale REPORT.md). Slow clients are still bounded by headersTimeout and
// requestTimeout, and CPU by the in-flight cap (lib/obs/ops.mjs).
export const MAX_CONNECTIONS = 4096;
/** A positive whole number from the environment, or the default. */
export const envInt = (v, d) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : d; };
export const LIMITS = Object.freeze({
  noncePerNetworkMinute: 20, nonceGlobalMinute: 600,
  linkPerNetworkMinute: 10, linkGlobalMinute: 300,
  statusPerNetworkMinute: 30, statusGlobalMinute: 1200,
  maxBody: 16 * 1024,
});
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'x-robots-tag': 'noindex' };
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

/** The raw body (bytes: the webhook signature covers them exactly), at most max bytes. */
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length'] || 0);
    if (len > max) { reject(new HttpError(413, 'too_large', 'body too large')); req.resume(); return; }
    const chunks = []; let n = 0; let done = false;
    req.on('data', (c) => { n += c.length; if (n > max) { if (!done) { done = true; reject(new HttpError(413, 'too_large', 'body too large')); } req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

/**
 * API answer for a member: masked wallets and the pass view without balances (the bot's /status has those). Never the
 * Telegram id, never full addresses, never an amount: a join link can be forwarded.
 */
export function memberView(store, cfg, member, now) {
  const wallets = member ? store.walletsOf(member.id).map((w) => ({ wallet: maskAddr(w.address), kind: w.kind })) : [];
  const pass = { ...passView(member, cfg, now), current: null, windowMin: null };
  return { linked: wallets.length > 0, wallets, pass };
}

/**
 * @param {object} o
 * @param {object} o.store, o.cfg, o.linker
 * @param {Function} o.evaluate     (memberId, reason) -> evaluateMember result (link: immediate pass check)
 * @param {Function} [o.notify]     (chatId, html) -> Promise: Telegram notices (the bot); optional
 * @param {object} [o.alerts]       agent alerts (lib/alerts.mjs): POST /api/crew/hook/<feed id>; null = 404
 */
export function createCrewApi(o) {
  const { store, cfg, linker } = o;
  const now = o.now || Date.now;
  const log = o.log || ((m) => console.log(`[crew] ${m}`));
  const origins = new Set((o.allowedOrigins || ['https://leeway.icu']).map((x) => x.replace(/\/+$/, '')));
  const localhostOk = !!o.allowLocalhost;
  const allowedOrigin = (origin) => !!origin && (origins.has(origin) || (localhostOk && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/.test(origin)));
  const corsHeaders = (origin) => (allowedOrigin(origin) ? { 'access-control-allow-origin': origin, vary: 'Origin' } : { vary: 'Origin' });
  const ipOf = makeClientIp({ trustProxy: !!o.trustProxy, proxySecret: o.proxySecret || '', trustedProxies: o.trustedProxies || [] });
  const pending = new Set();
  const track = (p) => { const pr = Promise.resolve(p).catch((e) => log(`notice failed: ${String(e.message).slice(0, 120)}`)).finally(() => pending.delete(pr)); pending.add(pr); };
  const lim = {
    nonce: [limiter(LIMITS.noncePerNetworkMinute, 60_000, now), limiter(LIMITS.nonceGlobalMinute, 60_000, now)],
    link: [limiter(LIMITS.linkPerNetworkMinute, 60_000, now), limiter(LIMITS.linkGlobalMinute, 60_000, now)],
    status: [limiter(LIMITS.statusPerNetworkMinute, 60_000, now), limiter(LIMITS.statusGlobalMinute, 60_000, now)],
  };
  const send = (res, status, body, headers = {}) => { res.writeHead(status, { ...JSON_HEADERS, ...headers }); res.end(body === null ? undefined : JSON.stringify(body)); };
  /** Per network first (IPv4 /24, IPv6 /40), then global. -> null or a 429 sender */
  function limited(kind, req) {
    const key = rateKey(ipOf.clientIp(req)) ?? 'unknown'; const [net, all] = lim[kind];
    if (net.hit(key)) return { scope: 'network', retry: net.retryMs(key), message: 'Too many attempts from your network. Please wait a minute.' };
    if (all.hit('g')) return { scope: 'global', retry: all.retryMs('g'), message: 'The service is busy. Please try again in a minute.' };
    return null;
  }
  async function jsonBody(req) {
    const ct = String(req.headers['content-type'] || '');
    if (!/^(application\/json|text\/plain)\b/i.test(ct)) throw new HttpError(415, 'bad_content_type', 'Send JSON.');
    let v;
    try { v = JSON.parse(await readBody(req, LIMITS.maxBody)); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, 'bad_json', 'Invalid JSON.'); }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'bad_json', 'Send a JSON object.');
    return v;
  }
  const pick = (b, keys) => { for (const k of Object.keys(b)) if (!keys.includes(k)) throw new HttpError(400, 'bad_field', `Unknown field "${String(k).slice(0, 30)}".`); return b; };

  async function onLinked(r) {
    const ev = await Promise.race([o.evaluate(r.memberId, 'link'), new Promise((ok) => setTimeout(() => ok({ ok: false, error: 'timeout' }), 8000).unref?.())]);
    if (r.pendingMove && !r.already && o.notify) {
      // the member who holds the wallet is told at once and can keep it during the notice period (/keep)
      const holder = store.getMember(r.pendingMove.from);
      if (holder) track(o.notify(holder.chatId, moveMessage('notice', { address: r.address, effectiveAt: r.pendingMove.effectiveAt, label: r.label, signToKeep: !!r.pendingMove.signToKeep, lang: holder.lang })));
    }
    if (r.keptFrom && o.notify) { const other = store.getMember(r.keptFrom); if (other) track(o.notify(other.chatId, moveMessage('cancelled', { address: r.address, lang: other.lang }))); }
    const member = store.getMember(r.memberId);
    const view = memberView(store, cfg, member, now());
    const chainUnavailable = ev?.ok === false;
    if (o.notify) {
      // in the member's language (kept on the record; a new member gets the language of the join link's account)
      const t = tr(member.lang);
      const p = view.pass;
      const st = r.pendingMove ? moveMessage('incoming', { address: r.address, effectiveAt: r.pendingMove.effectiveAt, lang: t.lang })
        : p.state === 'active' ? t('cw.linked.active')
          : p.state === 'grace' ? t('cw.linked.grace')
            : chainUnavailable ? t('cw.linked.chainDown')
              : p.countdownMs !== null ? t('cw.linked.countdown', { left: fmtDuration(p.countdownMs, t.lang), threshold: p.threshold })
                : t('cw.linked.needs', { threshold: p.threshold, hours: p.windowHours });
      track(o.notify(member.chatId, t('cw.linked', { what: t(r.already ? 'cw.linked.already' : 'cw.linked.new'), wallet: maskAddr(r.address), kind: t(r.kind === 'erc1271' ? 'cw.linked.contract' : 'cw.linked.wallet'), status: st })));
    }
    return {
      ok: true, wallet: maskAddr(r.address), kind: r.kind, already: r.already, pass: view.pass, wallets: view.wallets,
      chain: chainUnavailable ? 'unavailable' : 'ok', ...(r.pendingMove && { pendingMove: { effectiveAt: r.pendingMove.effectiveAt } }),
    };
  }

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url, 'http://local'); } catch { return send(res, 400, { error: 'bad_url', message: 'Bad URL.' }); }
    const origin = req.headers.origin || '';
    const cors = corsHeaders(origin);
    try {
      if (!url.pathname.startsWith('/api/crew/')) return send(res, 404, { error: 'not_found', message: 'Not found.' });
      if (req.method === 'OPTIONS') {
        if (!allowedOrigin(origin)) return send(res, 403, null, { vary: 'Origin' });
        return send(res, 204, null, { ...cors, 'access-control-allow-methods': 'POST, GET', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' });
      }
      const p = url.pathname;
      if (p === '/api/crew/health' && req.method === 'GET') return send(res, 200, { ok: true, version: VERSION, open: isOpen(cfg), alerts: !!o.alerts }, cors);
      // Agent alerts: server to server (a member's leeway-mcp), so no Origin and no CORS. The signature is the auth.
      if (p.startsWith(HOOK_PATH)) {
        if (!o.alerts) return send(res, 404, { ok: false, error: 'not found' });
        // headers first: path, method, per-network limits and the feed lookup, before any of the body is read
        const ip = ipOf.clientIp(req);
        const pre = o.alerts.preCheck({ method: req.method, url: p, ip });
        if (!pre.ok) { req.resume(); return send(res, pre.status, pre.body, { connection: 'close' }); }
        let raw;
        try { raw = await readRaw(req, ALERT_LIMITS.maxBody + 1); } catch (e) { if (e instanceof HttpError) return send(res, 413, { ok: false, error: 'body too large' }); throw e; }
        const r = o.alerts.handleWebhook({ method: req.method, url: p, headers: req.headers, body: raw, ip, prechecked: pre });
        if (r.notice) track(r.notice);
        if (r.queued) track(o.alerts.flush());
        return send(res, r.status, r.body);
      }
      if (origin && !allowedOrigin(origin)) return send(res, 403, { error: 'origin', message: 'Origin not allowed.' }, cors);
      const tooMany = (l) => send(res, 429, { error: 'rate_limited', scope: l.scope, message: l.message }, { ...cors, 'retry-after': String(Math.max(1, Math.ceil(l.retry / 1000))) });
      if (p === '/api/crew/nonce' && req.method === 'POST') {
        if (!origin) return send(res, 403, { error: 'origin', message: 'Origin required.' }, cors);
        const l = limited('nonce', req); if (l) return tooMany(l);
        const b = pick(await jsonBody(req), ['code', 'address']);
        return send(res, 200, { ok: true, ...linker.nonce({ code: b.code, address: b.address }) }, cors);
      }
      if (p === '/api/crew/link' && req.method === 'POST') {
        if (!origin) return send(res, 403, { error: 'origin', message: 'Origin required.' }, cors);
        const l = limited('link', req); if (l) return tooMany(l);
        const b = pick(await jsonBody(req), ['code', 'address', 'message', 'signature']);
        const r = await linker.link(b);
        return send(res, 200, await onLinked(r), cors);
      }
      if (p === '/api/crew/status' && req.method === 'GET') {
        const l = limited('status', req); if (l) return tooMany(l);
        const { code, member } = linker.memberForCode(url.searchParams.get('code') || '');
        // the account the wallet would join: its @username, or (no username) its numeric id and first name, never as a
        // @username (red team AO P2-3: the join page then points to /myid)
        const username = isUsernameLabel(code.label);
        return send(res, 200, { ok: true, ...memberView(store, cfg, member, now()), account: { label: code.label ?? null, username, ...(!username && !code.usedAt && { id: String(code.tgUserId) }) }, code: { used: !!code.usedAt, expiresAt: code.expiresAt }, now: now() }, cors);
      }
      if (['/api/crew/nonce', '/api/crew/link', '/api/crew/status', '/api/crew/health'].includes(p)) return send(res, 405, { error: 'method', message: 'Method not allowed.' }, cors);
      return send(res, 404, { error: 'not_found', message: 'Not found.' }, cors);
    } catch (e) {
      if (e instanceof LinkError || e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message }, cors);
      log(`error ${req.method} ${url.pathname}: ${String(e.message).slice(0, 200)}`);
      if (!res.headersSent) send(res, 500, { error: 'internal', message: 'Something went wrong. Please try again.' }, cors);
    }
  }
  return { handle, ready: ipOf.ready, flush: () => Promise.all([...pending]), close: () => ipOf.close() };
}

/** CREW_OWNER_ID: a numeric Telegram user id (trimmed), or '' when unset or not one (the start-up log warns). */
/**
 * The launch switch, read live from config.json "launched" on every call (the last good value while the file does not
 * parse). The API (join codes), the bot's gate and the public front door (/start, /help, the ⛵ button) all use this one
 * reader, so /help and /crew always agree (launch review: two switch readers). Every other config.json value is read at
 * start only. everyMs > 0 caches a value for that long (not used by the service).
 */
export function makeLaunchSwitch(file, fallback = false, { now = Date.now, everyMs = 0 } = {}) {
  let memo = { at: -Infinity, v: fallback === true };
  return () => {
    if (everyMs > 0 && now() - memo.at < everyMs) return memo.v;
    let v = memo.v;
    try { v = JSON.parse(fs.readFileSync(file, 'utf8')).launched === true; } catch { /* keep the last value */ }
    memo = { at: now(), v };
    return v;
  };
}
/** The bot-only service's polling offset (its state.json, copied into the data dir at the hand-over), or null. */
export function handoverOffset(file) {
  try { const n = Number(JSON.parse(fs.readFileSync(file, 'utf8')).offset); return Number.isSafeInteger(n) && n > 0 ? n : null; } catch { return null; }
}
export const ownerIdOf = (v) => { const s = String(v ?? '').trim(); return /^\d{1,15}$/.test(s) ? s : ''; };

export function configFromEnv(env = process.env) {
  const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    port: Number(env.CREW_PORT || 8791), host: env.CREW_HOST || '127.0.0.1', dataDir: env.CREW_DATA_DIR || DEFAULT_DATA_DIR,
    configFile: env.CREW_CONFIG || DEFAULT_CONFIG, rpcUrl: env.CREW_RPC_URL || '', botToken: env.CREW_BOT_TOKEN || '', ownerId: ownerIdOf(env.CREW_OWNER_ID), ownerIdRaw: String(env.CREW_OWNER_ID ?? '').trim(),
    trustProxy: env.CREW_TRUST_PROXY === '1', proxySecret: env.CREW_PROXY_SECRET || '', trustedProxies: list(env.CREW_TRUSTED_PROXIES),
    allowedOrigins: list(env.CREW_ALLOWED_ORIGINS).length ? list(env.CREW_ALLOWED_ORIGINS) : ['https://leeway.icu'],
    allowLocalhost: env.CREW_ALLOW_LOCALHOST === '1',
    watchChains: list(env.CREW_WATCH_CHAINS), opsChatId: String(env.CREW_OPS_CHAT_ID || '').trim() || ownerIdOf(env.CREW_OWNER_ID),
    alertsFeedKey: env.CREW_ALERTS_FEED_KEY || '', publicUrl: env.CREW_PUBLIC_URL || 'https://leeway.icu',
    profilesDir: env.CREW_PROFILES_DIR || path.join(env.CREW_DATA_DIR || DEFAULT_DATA_DIR, 'public', 'agent'),
  };
}

/**
 * Mini App "Open in app" buttons (lib/miniapp/links.mjs, CREW_MINIAPP_LINKS=1) on the service's own notices. The
 * text of every message stays as it is; only one button row is added. Links off: the senders are returned as given.
 *   passNotify    pass changes, grace warnings, wallet moves and link notices  -> Crew Pass
 *   profileNotify profile notices                                              -> Crew Pass, profiles
 *   agentSend     agent alerts from the member's own leeway-mcp (approval requests, Spend radar, digest)
 *                 -> the Owner Console when its relay is on (CREW_CONSOLE_RELAY=1), else home
 * (Wallet Watch alerts get theirs in the engine: createCrewWatch({ appLinks }), one alert's own page.)
 */
export function wireAppLinks({ links, store, notify = null, agentSend = null, relayOn = false }) {
  const byChat = store?.db ? store.db.prepare('SELECT lang FROM members WHERE chat_id = ?') : null;
  const langOfChat = (chatId) => byChat?.get(String(chatId))?.lang || 'en';
  if (!links?.enabled) return { passNotify: notify, profileNotify: notify, agentSend, langOfChat };
  return {
    passNotify: links.wrapSend(notify, APP.crewPass, { langOfChat }),
    profileNotify: links.wrapSend(notify, APP.crewProfiles, { langOfChat }),
    agentSend: links.wrapSend(agentSend, relayOn ? APP.console : APP.home, { langOfChat }),
    langOfChat,
  };
}

/**
 * Wallet Watch inside the Crew process, on the same store object: it polls store.listActiveWatches() (the allowance
 * and paused members are the store's call), records every alert through store.recordAlert() (dedup, 7-day text),
 * keeps its poller state in crew.db (store.watchState, so /delete's VACUUM covers it) and sends alerts through
 * @LeewayProBot. A member whose chat answers 403 gets their watches paused (store.setBotBlocked). Not started here:
 * call .start(). o.notifier / o.fetchImpl / anything else is passed to createWatchEngine (tests).
 */
export function createCrewWatch({ store, token, log = (m) => console.log(`[crew] ${m}`), notifier, telegramFetch, ...rest }) {
  const onBlocked = (memberIds) => {
    let n = 0;
    for (const id of memberIds) if (store.setBotBlocked(id, true)) n++;
    if (n) log(`Wallet Watch: ${n} member(s) blocked the bot; their watches are paused until they message it again`);
  };
  // a watch with far too many events (an exchange or router address): paused in crew.db, the member is told by the engine
  const onBusy = (watchId) => store.pauseBusyWatch(watchId);
  return createWatchEngine({
    store, stateStore: store.watchState, onBlocked, onBusy, log,
    notifier: notifier || makeNotifier({ token, ...(telegramFetch ? { fetchImpl: telegramFetch } : {}), log: (m) => log(`[watch] ${m}`) }),
    ...rest,
  });
}

/**
 * The live $LEEWAY buy feed of the bot-only service (probot/buys.mjs + probot/animations.mjs), wired exactly as
 * probot/bot.mjs wires it, so the group keeps its feed when this service takes the token over:
 * - the same env, read under the same names (PROBOT_BUY_CHATS, PROBOT_BUY_MIN_ETH, PROBOT_BUY_SELLS, PROBOT_BUY_TEAM,
 *   PROBOT_BUY_GIF, PROBOT_BUY_BACKFILL_MINUTES and the other PROBOT_BUY_* lines; parseBuyConfig is shared). Mapped to
 *   Crew names, because this service already has them: the data dir (PROBOT_DATA_DIR -> CREW_DATA_DIR), the chain RPC
 *   (PROBOT_RPC_URL -> CREW_RPC_URL, default config.json rpc) and the token (PROBOT_TOKEN -> CREW_BOT_TOKEN);
 * - the same state files under the same names in the data dir: buys.json (block cursor, queue, posted keys, the
 *   backfill record) and buys-media.json (the cached animation file_ids). Copied from /var/lib/leeway-probot at the
 *   hand-over, they carry on where the bot-only service stopped: nothing posted twice, no animation uploaded twice;
 * - the same way out (probot/bot.mjs post()): only a group chat listed in PROBOT_BUY_CHATS (checked again here, never a
 *   user), the animation with the text as its caption, the plain text message when that is not possible;
 * - canPost: no post while this process does not hold the token (its polling failed with 409 or has not worked yet).
 * -> { buys, post, animations } or null when PROBOT_BUY_CHATS is empty (the feed is off). Token-free logs.
 */
export async function createCrewBuyFeed({ env = process.env, token, dataDir = null, rpcUrl, canPost, telegramFetch, rpcFetch, fetchImpl, now, log = (m) => console.log(`[crew] buys: ${m}`) }) {
  const [{ createBuyFeedFromEnv }, { createAnimationSender, makeTelegramUpload }, { redact }] = await Promise.all([import('../probot/buys.mjs'), import('../probot/animations.mjs'), import('../probot/lib.mjs')]);
  const say = (m) => log(redact(String(m), String(token || '')));
  const api = makeTelegram(token, telegramFetch || globalThis.fetch);
  let buys = null; let animations = null;
  async function post(chatId, html, opts = {}) {
    if (!buys || !buys.isBuyChat(chatId) || !/^-\d+$/.test(String(chatId))) throw new Error('refused: not a configured buy chat');
    if (opts?.animation && animations && (await animations.send(String(chatId), html, opts.animation))) return;
    await api('sendMessage', { chat_id: String(chatId), text: html, parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
  }
  buys = createBuyFeedFromEnv({ env, dataDir, rpcUrl, rpcFetch, fetchImpl, canPost, now, log: say, send: post });
  if (!buys) return null;
  animations = createAnimationSender({ api, upload: makeTelegramUpload(token, telegramFetch || globalThis.fetch), cacheFile: dataDir ? path.join(dataDir, 'buys-media.json') : null, log: say });
  return { buys, post, animations };
}

/** Bot tokens of the other Leeway bots: the Crew bot must be a different bot (its numeric id is the part before ':'). */
export function reusedBotToken(token, env = process.env) {
  const id = String(token).split(':')[0];
  return ['RADAR_BOT_TOKEN', 'CONTEST_BOT_TOKEN', 'HOLDERS_BOT_TOKEN', 'OPS_TELEGRAM_BOT_TOKEN'].find((k) => env[k] && String(env[k]).split(':')[0] === id) || null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // every line this process prints is scrubbed (tokens, sessions, initData, full addresses); JSON lines on request
  installLogHygiene({ json: process.env.CREW_LOG_FORMAT === 'json' });
  const env = configFromEnv();
  const log = (m) => console.log(`[crew] ${m}`);
  let cfg;
  try { cfg = loadCrewConfig(env.configFile, process.env); } catch (e) { console.error(`[crew] ${e.message}`); process.exit(1); }
  if (env.proxySecret && env.proxySecret.length < 24) { console.error('[crew] CREW_PROXY_SECRET is too short: use at least 24 random characters (openssl rand -hex 24)'); process.exit(1); }
  if (env.botToken && reusedBotToken(env.botToken)) { console.error(`[crew] CREW_BOT_TOKEN is the same bot as ${reusedBotToken(env.botToken)}: the Crew Pass runs on its own bot (@LeewayProBot)`); process.exit(1); }
  const fileCfg = loadCrewConfig(env.configFile, {});
  if (process.env.CREW_BOT_USERNAME && fileCfg.botUsername && lc(fileCfg.botUsername) !== lc(cfg.botUsername)) console.warn(`[crew] CREW_BOT_USERNAME (@${cfg.botUsername}) differs from config.json (@${fileCfg.botUsername}), which the site shows`);
  const store = openStore(path.join(env.dataDir, 'crew.db'), { cfg });
  const exclusions = makeExclusions(cfg);
  try { exclusions(); } catch (e) { console.warn(`[crew] ${e.message}`); }
  const rpcUrl = env.rpcUrl || cfg.rpc;
  // owner alarms (holding cache, memory, re-checks, VACUUM): the owner's Telegram chat once the bot runs, the log always
  // alarms raised before the bot runs (a broken plans.json, used-tx records without a MAC) are sent once it does
  const earlyAlarms = [];
  let ownerAlert = (text) => { log(`alarm: ${text}`); if (earlyAlarms.length < 20) earlyAlarms.push(text); };
  const alarm = (text) => ownerAlert(text);
  // The holding cache lives in crew.db (per-wallet Transfer logs of linked wallets only), so /delete and VACUUM cover it.
  // The old full-history cache (data/cache/<chain>-<token>/logs.json, before this version) is no longer read.
  const holding = createHolding({ rpc: httpRpc(rpcUrl), cfg, db: store.db, log, alarm });
  const launched = makeLaunchSwitch(env.configFile, cfg.launched);
  const linker = createLinker({ store, cfg, verifier: makeSignatureVerifier({ rpcUrl }), exclusions, log, launched, ownerId: env.ownerId });
  let bot = null; let watch = null; let alerts = null; let profiles = null; let buys = null;
  // Mini App buttons under alerts and notices: CREW_MINIAPP_LINKS=1 (off by default; message texts never change)
  const { links: appLinks, warning: linksWarning } = appLinksFromEnv(process.env, { botUsername: cfg.botUsername, sessionSecret: process.env.CREW_MINIAPP_SESSION_SECRET || '' });
  if (linksWarning) console.warn(`[crew] ${linksWarning}`);
  else if (appLinks.enabled) log(`Mini App links on (${appLinks.mode}): "Open in app" under alerts and notices`);
  // the way into the Mini App: the chat menu button and a /start button, CREW_MINIAPP_MENU=1 (off by default)
  const { menu: miniAppMenu, warning: menuWarning } = miniAppMenuFromEnv(process.env);
  if (menuWarning) console.warn(`[crew] ${menuWarning}`);
  const relayOn = process.env.CREW_CONSOLE_RELAY === '1';
  // x402 Radar (lib/miniapp/radar.mjs): off unless CREW_X402_RADAR=1; unpaid probes of the x402 index endpoints every
  // 30 minutes; Telegram alerts on terms changes with CREW_X402_RADAR_ALERTS=1 (its own notifier on this bot's token)
  let radarNotifier = null;
  try { radarNotifier = env.botToken ? makeNotifier({ token: env.botToken, log: (m) => log(`x402 radar: ${m}`) }) : null; } catch { radarNotifier = null; }
  const radar = createRadarFromEnv({ dataDir: env.dataDir, notifier: radarNotifier, botUsername: cfg.botUsername, log: (m) => log(`x402 radar: ${m}`) });
  if (env.botToken) {
    const { createCrewBot } = await import('./bot.mjs');
    const chains = env.watchChains.length ? env.watchChains : cfg.launchChains;
    try { watch = createCrewWatch({ store, token: env.botToken, chains, opsChatId: env.opsChatId || null, log, appLinks }); } catch (e) { console.error(`[crew] Wallet Watch: ${e.message}`); process.exit(1); }
    const tg = makeTelegram(env.botToken);
    const send = (chatId, html) => tg('sendMessage', { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true });
    let billing = null;
    // paid agent alerts: a broken plans.json closes sales (never stops the service, red team AP-7); a payment ledger
    // that fails verification turns the paid relay off (alarm) while Crew Pass, Wallet Watch and the front door run on
    try { billing = createAlertsBilling({ store, dataDir: env.dataDir, rpcUrl, log, ledgerKey: process.env.CREW_LEDGER_KEY || null, send, alarm }); } catch (e) {
      billing = null;
      console.error(`[crew] agent alerts billing: ${e.message}`);
      alarm(`Leeway Crew: paid agent alerts are off: ${String(e.message).slice(0, 200)}. Crew Pass and the rest run on (docs/OPS-DEPLOY.md, "Crew alarms").`);
    }
    if (env.alertsFeedKey) {
      const agentSend = wireAppLinks({ links: appLinks, store, relayOn, agentSend: (chatId, html, buttons = null) => tg('sendMessage', { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true, ...(buttons?.length && { reply_markup: { inline_keyboard: buttons } }) }) }).agentSend;
      try { alerts = createAlerts({ store, feedKey: env.alertsFeedKey, billing, send: agentSend, publicUrl: env.publicUrl, log }); } catch (e) { console.error(`[crew] agent alerts: ${e.message}`); process.exit(1); }
    } else log('CREW_ALERTS_FEED_KEY not set: agent alerts are off (/alerts says so)');
    profiles = createProfiles({ store, dir: env.profilesDir, publicUrl: env.publicUrl, log });
    if (env.ownerIdRaw && !env.ownerId) console.warn('[crew] CREW_OWNER_ID is not a numeric Telegram user id (1 to 15 digits): ignored, so owner commands and profile moderation are off');
    if (!env.ownerId) log('CREW_OWNER_ID not set: agent profiles can be submitted but nobody can approve them');
    // The public front door of @LeewayProBot (community/probot): the same /start, /burns, /bounty, /release, /guard and /faq
    // as the bot-only service (docs/OPS-DEPLOY.md 2a), so nothing changes for users when this service takes the token over.
    // The live $LEEWAY buy feed of the bot-only service comes along (createCrewBuyFeed above): off unless PROBOT_BUY_CHATS
    // is set, posts only to those group chats while this process holds the token, state in CREW_DATA_DIR/buys.json and
    // buys-media.json; /buys, /chatid and the bare "ca" ride on the front door (groups go through its handler).
    try {
      const feed = await createCrewBuyFeed({ env: process.env, token: env.botToken, dataDir: env.dataDir, rpcUrl, canPost: () => !!bot && bot.pollHealthy(), log: (m) => log(`buys: ${m}`) });
      buys = feed ? feed.buys : null;
    } catch (e) { log(`buys: buy feed not loaded (${String(e.message).slice(0, 120)})`); }
    // The chat guard of the bot-only service (probot/chatguard.mjs) comes along the same way: off unless PROBOT_GUARD_CHATS
    // is set, read under the same PROBOT_GUARD_* names, impersonation notices to CREW_OWNER_ID; it rides on the front door
    // (front.chatGuard), so the community group sees no change when this service takes the token over. Its state file
    // (join times, mutes, pending warnings: keyed hashes only) is CREW_DATA_DIR/chatguard.json.
    let guard = null;
    try {
      const { createChatGuardFromEnv } = await import('../probot/chatguard.mjs');
      guard = createChatGuardFromEnv({ env: process.env, dataDir: env.dataDir, log: (m) => log(m) });
    } catch (e) { log(`chat guard not loaded (${String(e.message).slice(0, 120)})`); }
    let front = null;
    try {
      const [{ createPublicCommands }, { createSources }] = await Promise.all([import('../probot/commands.mjs'), import('../probot/sources.mjs')]);
      front = createPublicCommands({ sources: createSources({ log: (m) => log(`front: ${m}`), rpcUrl, crewLaunched: launched }), buys, chatGuard: guard });
    } catch (e) { log(`public commands not loaded (${String(e.message).slice(0, 120)}): /start shows /help`); }
    // the hand-over from leeway-probot: its state.json copied to <CREW_DATA_DIR>/probot-state.json (OPS-DEPLOY 2a.7)
    const initialOffset = handoverOffset(path.join(env.dataDir, 'probot-state.json'));
    bot = createCrewBot({ token: env.botToken, store, cfg, linker, holding, exclusions, ownerId: env.ownerId, alertChatId: env.opsChatId || env.ownerId, log, watch, alerts, billing: alerts ? billing : null, profiles, front, launched, initialOffset, miniAppMenu, forgetElsewhere: (id) => radar.forgetUser(id) });
    if (env.ownerId || env.opsChatId) { ownerAlert = (text) => { log(`alarm: ${text}`); bot.notifyOwner(text); }; for (const t of earlyAlarms.splice(0)) bot.notifyOwner(t); }
  } else log('CREW_BOT_TOKEN not set: API only (no bot, no Telegram notices, no Wallet Watch, no agent alerts, no profiles)');
  const { passNotify: notify, profileNotify } = wireAppLinks({ links: appLinks, store, notify: bot ? bot.notify : null });
  const evaluate = (memberId, reason) => evaluateMember({ store, holding, cfg, exclusions, memberId, reason, notify: reason === 'link' ? null : notify, log });
  const { allowedOrigins, allowLocalhost, trustProxy, proxySecret, trustedProxies } = env;
  const api = createCrewApi({ store, cfg, linker, evaluate, notify, log, allowedOrigins, allowLocalhost, trustProxy, proxySecret, trustedProxies, alerts });
  if (env.trustProxy && !env.proxySecret && !env.trustedProxies.length) console.warn('[crew] CREW_TRUST_PROXY=1 without CREW_PROXY_SECRET or CREW_TRUSTED_PROXIES: X-Forwarded-For is believed only from 127.0.0.1 and ::1');
  // Mini App API (/app-api/*, lib/miniapp): off (503) until CREW_BOT_TOKEN and CREW_MINIAPP_SESSION_SECRET are both set
  // Mini App "Check before you pay" (lib/miniapp/check.mjs) is a module behind the same sign-in, origin and body checks;
  // linked Crew Pass wallets are compared for look-alikes only, never returned
  // Daily Break leaderboard: replays each run through site/app/screens/daily/model.js from this checkout (503 daily_off without it)
  // Home feed (lib/miniapp/home.mjs): reads crew, daily and the Owner Console relay's summaryFor (metadata only); the
  // relay is created below, so home gets a getter
  // board writes coalesced over 2 s (a burst of runs is one atomic write, not one per run); flushed on shutdown
  const daily = createDailyRoutes({ file: path.join(env.dataDir, 'daily.json'), secret: process.env.CREW_MINIAPP_SESSION_SECRET || '', saveDelayMs: 2000, warm: true, log: (m) => log(`daily: ${m}`) });
  const walletsFor = (sub) => { const m = store.getMemberByTg(sub); return m ? store.walletsOf(m.id).map((w) => w.address) : []; };
  let consoleRelay = null;
  // Your Crew week, the weekly summary for Crew members (lib/digest): CREW_DIGEST=1, off by default. Its own paced sender (20 messages/s at most)
  const digestOn = process.env.CREW_DIGEST === '1' && !!bot;
  const digest = createCrewDigest({ store, cfg, daily, links: appLinks, log, env: { ...process.env, CREW_DIGEST: digestOn ? '1' : '0' }, send: digestOn ? makeNotifier({ token: env.botToken, globalGapMs: 50, log: (m) => log(`digest: ${m}`) }).send : undefined });
  for (const e of digest.errors) console.warn(`[crew] ${e}`);
  const appLimits = { authGlobalMinute: envInt(process.env.CREW_APP_AUTH_GLOBAL_MINUTE, undefined), callsGlobalMinute: envInt(process.env.CREW_APP_CALLS_GLOBAL_MINUTE, undefined) };
  for (const k of Object.keys(appLimits)) if (appLimits[k] === undefined) delete appLimits[k];
  const miniapp = createMiniAppApi({ store, cfg, linker, botToken: env.botToken, sessionSecret: process.env.CREW_MINIAPP_SESSION_SECRET || '', launched, ownerId: env.ownerId, watch, alertsOn: !!alerts, publicUrl: env.publicUrl, log: (m) => log(`app-api: ${m}`), allowedOrigins, allowLocalhost, trustProxy, proxySecret, trustedProxies, limits: appLimits,
    modules: {
      check: createCheckModule({ walletsFor, log: (m) => log(`check: ${m}`) }),
      daily,
      home: createHomeModule({ store, sessionSecret: process.env.CREW_MINIAPP_SESSION_SECRET || '', console: () => consoleRelay, log: (m) => log(`app-api: ${m}`) }),
      // Allowance Guard (lib/miniapp/allowances.mjs): approvals scan of a pasted or linked wallet, revoke calls built and checked
      allowances: createAllowancesModule({ store, cfg, log: (m) => log(`allowances: ${m}`) }),
      // x402 Market (the UI name; code and env say radar: lib/miniapp/radar.mjs, CREW_X402_RADAR*)
      radar,
      digest: digest.module,
      // live demo agent (community/demo-agent on loopback): off without CREW_DEMO_AGENT_URL and CREW_DEMO_AGENT_KEY
      demo: createDemoRoutes({ url: process.env.CREW_DEMO_AGENT_URL, key: process.env.CREW_DEMO_AGENT_KEY, secret: process.env.CREW_MINIAPP_SESSION_SECRET || '', log: (m) => log(`demo: ${m}`) }),
    } });
  if (!miniapp.auth.enabled) log('Mini App API off: needs CREW_BOT_TOKEN and CREW_MINIAPP_SESSION_SECRET (32+ characters)');
  // Owner Console relay: CREW_CONSOLE_RELAY=1. Devices sign in with the Mini App session (the same auth as /app-api/*:
  // CREW_BOT_TOKEN + CREW_MINIAPP_SESSION_SECRET); without it the relay stays off (fail closed, 404).
  if (process.env.CREW_CONSOLE_RELAY === '1') {
    try {
      if (!miniapp.auth.enabled) throw new Error('Mini App sign-in is off (CREW_BOT_TOKEN and CREW_MINIAPP_SESSION_SECRET are needed)');
      const originOk = (x) => (allowedOrigins || ['https://leeway.icu']).includes(String(x).replace(/\/+$/, '')) || (allowLocalhost && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/.test(x));
      const ip = makeClientIp({ trustProxy, proxySecret, trustedProxies });
      const relayLimits = { saveDelayMs: 1000, pollsGlobal: envInt(process.env.CREW_CONSOLE_POLLS, 2048), queueBytes: envInt(process.env.CREW_CONSOLE_QUEUE_MB, 64) * 1048576, stateBytes: envInt(process.env.CREW_CONSOLE_STATE_MB, 128) * 1048576 };
      consoleRelay = createConsoleRelay({ authUser: (req) => ({ userId: miniapp.requireSession(req).sub }), file: path.join(env.dataDir, 'console-relay.json'), userKey: process.env.CREW_CONSOLE_KEY || null, allowedOrigin: originOk, networkKey: (req) => rateKey(ip.clientIp(req)) ?? 'unknown', log: (m) => log(`console: ${m}`), limits: relayLimits });
      log('Owner Console relay on: /app-api/console/*');
    } catch (e) { console.warn(`[crew] Owner Console relay off: ${String(e.message).slice(0, 160)}`); }
  }
  // /healthz, /metrics, the in-flight cap, draining and per-route metrics around every route (lib/obs/ops.mjs)
  const metricsToken = process.env.CREW_METRICS_TOKEN || '';
  if (metricsToken && metricsToken.length < 32) console.warn('[crew] CREW_METRICS_TOKEN is shorter than 32 characters: /metrics stays off');
  const dbPing = store.db.prepare('SELECT 1 AS ok');
  const ops = createOps({
    version: VERSION, metricsToken, json: process.env.CREW_LOG_FORMAT === 'json', log: (line) => console.log(line),
    limits: { maxInflight: envInt(process.env.CREW_MAX_INFLIGHT, 512), drainMs: envInt(process.env.CREW_SHUTDOWN_MS, 8000) },
    health: () => { let db = false; try { db = dbPing.get()?.ok === 1; } catch { db = false; } return { db, bot: bot ? bot.pollHealthy() : null, relay: consoleRelay ? true : null, miniapp: miniapp.auth.enabled }; },
    relayStats: () => consoleRelay?.stats() ?? null,
    gauges: [['members', 'Crew members in the database (cheap count, refreshed per scrape).', () => { try { return Number(store.db.prepare('SELECT COUNT(*) AS n FROM members').get().n); } catch { return -1; } }],
      ['daily_replay_queued', 'Daily Break replays waiting (cache misses run one at a time).', () => daily.stats().replayQueued],
      ['daily_replay_refused_busy_total', 'Daily Break submits refused with 503 busy (replay queue full).', () => daily.stats().replayRefusedBusy]],
  });
  const server = http.createServer(ops.wrap(withConsoleRelay(consoleRelay, (req, res) => { if (isMiniAppPath(req.url)) miniapp.handle(req, res); else api.handle(req, res); })));
  server.headersTimeout = 10_000; server.requestTimeout = 15_000; server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 64;
  // connections refused at the cap are invisible to the routes: count them (crew_http_connections_dropped_total)
  ops.watchServer(server);
  server.maxConnections = envInt(process.env.CREW_MAX_CONNECTIONS, MAX_CONNECTIONS); // slow or idle clients cannot pile up (the edge Caddy also caps bodies and times)
  // a burst of new connections (a shared link opened by a thousand people) must not overflow the accept queue: the
  // default 511 refused connections in the load test. Linux caps it at net.core.somaxconn (RUNBOOK).
  // a listen error (EADDRINUSE, EACCES) is logged in one line and exits: on Windows pipes a crash trace can be lost
  server.on('error', (e) => { log(`HTTP server error on ${env.host}:${env.port}: ${e?.code || e?.message || e}`); if (!server.listening) process.exit(1); });
  server.listen({ port: env.port, host: env.host, backlog: envInt(process.env.CREW_LISTEN_BACKLOG, 4096) }, () => log(`Leeway Crew ${VERSION} on http://${env.host}:${env.port} · ${isOpen(cfg) ? `threshold ${cfg.thresholdTokens} $LEEWAY, window ${cfg.windowHours} h, grace ${cfg.graceHours} h` : 'not open yet (thresholdTokens is null)'}`));
  // hourly re-check; after a failure the next try comes in 10 minutes, and the owner hears about failures over an hour
  const monitor = createRecheckMonitor({ notifyOwner: alarm, log });
  // a run longer than 20 minutes alarms the owner (red team AO P1-1)
  const watchdog = createRecheckWatchdog({ alarm, log });
  let recheckTimer = null;
  const runRecheckTracked = ops.track('recheck', () => runRecheck({ store, holding, cfg, exclusions, notify, log }));
  const recheck = async () => {
    clearTimeout(recheckTimer);
    let r = null;
    watchdog.start();
    try { r = await runRecheckTracked(); log(`re-check ${JSON.stringify(r)}`); } catch (e) { console.error(`[crew] re-check failed: ${e.message}`); } finally { watchdog.stop(); }
    const { failingSince } = monitor.record(r);
    const next = failingSince !== null ? RECHECK_RETRY_MS : RECHECK_EVERY_MS;
    ops.planned('recheck', Date.now() + next);
    recheckTimer = setTimeout(recheck, next);
    recheckTimer.unref();
  };
  // the due sweep: countdowns that ran out, grace that ended and wallet moves whose notice is over, within a minute
  let sweeping = false;
  const sweep = async () => {
    try { bot?.checkLaunch(); } catch (e) { log(`launch check failed: ${String(e.message).slice(0, 120)}`); }
    if (sweeping || monitor.failing()) return;
    sweeping = true;
    try { const r = await runDue({ store, holding, cfg, exclusions, notify, log }); if (r.moved || r.evaluated) log(`due ${JSON.stringify(r)}`); } catch (e) { console.error(`[crew] due sweep failed: ${e.message}`); } finally { sweeping = false; }
  };
  const retention = () => {
    try {
      const r = store.runRetention();
      log(`retention ${JSON.stringify(r)}`);
      if (typeof r.vacuum === 'string') alarm(`Leeway Crew: the daily VACUUM of crew.db failed (${r.vacuum}). Deleted rows are zeroed (secure_delete), but free pages stay until a VACUUM works: docs/OPS-DEPLOY.md, "Crew alarms".`);
    } catch (e) { console.error(`[crew] retention failed: ${e.message}`); }
  };
  // memory alarm: the compose limit is 512 MB; tell the owner well before the container is killed
  const memLimitMb = Number(process.env.CREW_MEM_ALARM_MB || 400);
  let memAlarmAt = -Infinity;
  const memCheck = () => {
    const rss = Math.round(process.memoryUsage().rss / 1048576);
    if (rss > memLimitMb && Date.now() - memAlarmAt > 6 * 3600_000) { memAlarmAt = Date.now(); const c = holding.cacheStats(); alarm(`Leeway Crew: memory ${rss} MB (alarm above ${memLimitMb} MB, container limit 512 MB). Holding cache: ${c.rows} Transfer logs for ${c.wallets} wallets. docs/OPS-DEPLOY.md, "Crew alarms".`); }
  };
  // the periodic jobs run through ops.every: a run still going when the next is due is skipped (counted in /metrics as
  // skipped_overrun), never stacked, and each run's start lag is measured
  ops.planned('recheck', Date.now() + 30_000);
  setTimeout(recheck, 30_000).unref();
  const jobs = [
    ops.every('due-sweep', DUE_SWEEP_MS, sweep),
    ops.every('memory', 5 * 60_000, memCheck),
    ops.every('retention', RETENTION_EVERY_MS, retention),
  ];
  jobs[2].runNow(); // at start, before the first request, as before (VACUUM blocks the event loop for a moment)
  if (alerts) jobs.push(ops.every('alert-delivery', 30_000, () => alerts.flush().catch((e) => console.error(`[crew] alert delivery: ${e.message}`))));
  const refreshProfiles = async () => {
    if (!profiles) return;
    try {
      const r = await profiles.refresh();
      for (const x of r.expiredPending) { const m = store.getMember(x.memberId); if (m && profileNotify) profileNotify(m.chatId, tr(m.lang)(x.kind === 'new' ? 'cw.profile.expiredNew' : 'cw.profile.expiredUpd', { slug: x.slug })); }
      if (r.rewritten || r.strays || r.expiredPending.length) log(`profiles refresh ${JSON.stringify({ rewritten: r.rewritten, strays: r.strays, expiredInReview: r.expiredPending.length })}`);
    } catch (e) { console.error(`[crew] profiles refresh failed: ${e.message}`); }
  };
  jobs.push(ops.every('profiles-refresh', RETENTION_EVERY_MS, refreshProfiles));
  jobs.at(-1).runNow();
  const ac = new AbortController();
  if (bot) bot.run({ signal: ac.signal }).catch((e) => console.error(`[crew] bot stopped: ${e.message}`));
  if (bot && buys) buys.run({ signal: ac.signal }).catch((e) => console.error(`[crew] buy feed stopped: ${e.message}`));
  if (radar.start()) log(`x402 Radar on: every ${Math.round(radar.cadenceMs / 60_000)} min, ${radar.targets.length} endpoints${radar.alertsOn ? ', Telegram alerts on' : ''}`);
  else log('x402 Radar off (CREW_X402_RADAR=1 turns it on)');
  if (digest.start()) log(`weekly summary on: ${digest.config.day} ${String(digest.config.hour).padStart(2, '0')}:00 UTC + up to ${digest.config.jitterMin} min, ${digest.config.rate}/s`);
  if (watch) {
    watch.start();
    log(`Wallet Watch started: ${Object.values(watch.chains).map((c) => { const v = watch.coverage(c.key); return `${c.key} (${v.scope} scope${v.customRpc ? ', custom RPC' : ''})`; }).join(', ')}`);
  }
  // Graceful stop (SIGTERM from systemd, Ctrl+C): new requests get 503 + Retry-After, the listener closes, the relay
  // answers its waiting long-polls, in-flight requests get CREW_SHUTDOWN_MS, then the state files and the database are
  // written and closed, and only then the process exits. A second signal exits at once.
  let stopping = false;
  const stop = () => {
    if (stopping) process.exit(1);
    stopping = true;
    ac.abort(); watch?.stop(); radar.stop(); digest.stop(); clearTimeout(recheckTimer); for (const j of jobs) j.stop();
    const hard = setTimeout(() => process.exit(1), envInt(process.env.CREW_SHUTDOWN_MS, 8000) + 4000); hard.unref();
    ops.shutdown({
      server, wakePolls: () => consoleRelay?.wakeAll(),
      flush: [() => api.close(), () => miniapp.close(), () => daily.flush(), () => consoleRelay?.close(), () => store.close()],
    }).finally(() => process.exit(0));
  };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
