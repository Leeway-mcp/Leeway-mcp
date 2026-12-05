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
//   GET  /api/crew/health                                         -> {ok, version, open}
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
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, DEFAULT_DATA_DIR, isOpen, lc, loadCrewConfig, makeExclusions, maskAddr } from './lib/config.mjs';
import { createHolding, httpRpc } from './lib/holding.mjs';
import { LinkError, createLinker, makeSignatureVerifier } from './lib/link.mjs';
import { rateKey } from '../ops/lib/ip.mjs';
import { limiter, makeClientIp } from '../ops/lib/net.mjs';
import { DUE_SWEEP_MS, RECHECK_EVERY_MS, RECHECK_RETRY_MS, createRecheckMonitor, evaluateMember, fmtDuration, moveMessage, passView, runDue, runRecheck } from './lib/recheck.mjs';
import { RETENTION_EVERY_MS, openStore } from './lib/store.mjs';
import { createWatchEngine } from './lib/watch/engine.mjs';
import { makeNotifier } from './lib/watch/notifier.mjs';

export const VERSION = '1.1.0';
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
      if (holder) track(o.notify(holder.chatId, moveMessage('notice', { address: r.address, effectiveAt: r.pendingMove.effectiveAt, label: r.label })));
    }
    if (r.keptFrom && o.notify) { const other = store.getMember(r.keptFrom); if (other) track(o.notify(other.chatId, moveMessage('cancelled', { address: r.address }))); }
    const member = store.getMember(r.memberId);
    const view = memberView(store, cfg, member, now());
    const chainUnavailable = ev?.ok === false;
    if (o.notify) {
      const p = view.pass;
      const st = r.pendingMove ? moveMessage('incoming', { address: r.address, effectiveAt: r.pendingMove.effectiveAt })
        : p.state === 'active' ? "<b>You're crew.</b> Crew perks are on: /watch to add wallets."
          : p.state === 'grace' ? 'Your pass is in its grace period: /status for details.'
            : chainUnavailable ? 'Robinhood Chain could not be read just now, so your holding is not checked yet. It is checked again within the hour, and /status shows it.'
              : p.countdownMs !== null ? `Your pass becomes active in about <b>${fmtDuration(p.countdownMs)}</b> if your linked wallets keep holding at least ${p.threshold} $LEEWAY.`
                : `To become crew, your linked wallets need at least ${p.threshold} $LEEWAY together for ${p.windowHours} hours in a row. /status shows where you are.`;
      track(o.notify(member.chatId, `${r.already ? 'Wallet already linked' : 'Wallet linked'}: <code>${maskAddr(r.address)}</code> (${r.kind === 'erc1271' ? 'contract wallet' : 'wallet'}).\n${st}`));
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
      if (p === '/api/crew/health' && req.method === 'GET') return send(res, 200, { ok: true, version: VERSION, open: isOpen(cfg) }, cors);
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
        return send(res, 200, { ok: true, ...memberView(store, cfg, member, now()), account: { label: code.label ?? null }, code: { used: !!code.usedAt, expiresAt: code.expiresAt } }, cors);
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

export function configFromEnv(env = process.env) {
  const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    port: Number(env.CREW_PORT || 8791), host: env.CREW_HOST || '127.0.0.1', dataDir: env.CREW_DATA_DIR || DEFAULT_DATA_DIR,
    configFile: env.CREW_CONFIG || DEFAULT_CONFIG, rpcUrl: env.CREW_RPC_URL || '', botToken: env.CREW_BOT_TOKEN || '', ownerId: env.CREW_OWNER_ID || '',
    trustProxy: env.CREW_TRUST_PROXY === '1', proxySecret: env.CREW_PROXY_SECRET || '', trustedProxies: list(env.CREW_TRUSTED_PROXIES),
    allowedOrigins: list(env.CREW_ALLOWED_ORIGINS).length ? list(env.CREW_ALLOWED_ORIGINS) : ['https://leeway.icu'],
    allowLocalhost: env.CREW_ALLOW_LOCALHOST === '1',
    watchChains: list(env.CREW_WATCH_CHAINS), opsChatId: env.CREW_OPS_CHAT_ID || env.CREW_OWNER_ID || '',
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

/** Bot tokens of the other Leeway bots: the Crew bot must be a different bot (its numeric id is the part before ':'). */
export function reusedBotToken(token, env = process.env) {
  const id = String(token).split(':')[0];
  return ['RADAR_BOT_TOKEN', 'CONTEST_BOT_TOKEN', 'HOLDERS_BOT_TOKEN', 'OPS_TELEGRAM_BOT_TOKEN'].find((k) => env[k] && String(env[k]).split(':')[0] === id) || null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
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
  let ownerAlert = (text) => log(`alarm: ${text}`);
  const alarm = (text) => ownerAlert(text);
  // The holding cache lives in crew.db (per-wallet Transfer logs of linked wallets only), so /delete and VACUUM cover it.
  // The old full-history cache (data/cache/<chain>-<token>/logs.json, before this version) is no longer read.
  const holding = createHolding({ rpc: httpRpc(rpcUrl), cfg, db: store.db, log, alarm });
  const linker = createLinker({ store, cfg, verifier: makeSignatureVerifier({ rpcUrl }), exclusions, log });
  let bot = null; let watch = null;
  if (env.botToken) {
    const { createCrewBot } = await import('./bot.mjs');
    const chains = env.watchChains.length ? env.watchChains : cfg.launchChains;
    try { watch = createCrewWatch({ store, token: env.botToken, chains, opsChatId: env.opsChatId || null, log }); } catch (e) { console.error(`[crew] Wallet Watch: ${e.message}`); process.exit(1); }
    bot = createCrewBot({ token: env.botToken, store, cfg, linker, holding, exclusions, ownerId: env.ownerId, alertChatId: env.opsChatId || env.ownerId, log, watch });
    if (env.ownerId || env.opsChatId) ownerAlert = (text) => { log(`alarm: ${text}`); bot.notifyOwner(text); };
  } else log('CREW_BOT_TOKEN not set: API only (no bot, no Telegram notices, no Wallet Watch)');
  const notify = bot ? bot.notify : null;
  const evaluate = (memberId, reason) => evaluateMember({ store, holding, cfg, exclusions, memberId, reason, notify: reason === 'link' ? null : notify, log });
  const { allowedOrigins, allowLocalhost, trustProxy, proxySecret, trustedProxies } = env;
  const api = createCrewApi({ store, cfg, linker, evaluate, notify, log, allowedOrigins, allowLocalhost, trustProxy, proxySecret, trustedProxies });
  if (env.trustProxy && !env.proxySecret && !env.trustedProxies.length) console.warn('[crew] CREW_TRUST_PROXY=1 without CREW_PROXY_SECRET or CREW_TRUSTED_PROXIES: X-Forwarded-For is believed only from 127.0.0.1 and ::1');
  const server = http.createServer((req, res) => { api.handle(req, res); });
  server.headersTimeout = 10_000; server.requestTimeout = 15_000; server.keepAliveTimeout = 5_000;
  server.listen(env.port, env.host, () => log(`Leeway Crew ${VERSION} on http://${env.host}:${env.port} · ${isOpen(cfg) ? `threshold ${cfg.thresholdTokens} $LEEWAY, window ${cfg.windowHours} h, grace ${cfg.graceHours} h` : 'not open yet (thresholdTokens is null)'}`));
  // hourly re-check; after a failure the next try comes in 10 minutes, and the owner hears about failures over an hour
  const monitor = createRecheckMonitor({ notifyOwner: alarm, log });
  let recheckTimer = null;
  const recheck = async () => {
    clearTimeout(recheckTimer);
    let r = null;
    try { r = await runRecheck({ store, holding, cfg, exclusions, notify, log }); log(`re-check ${JSON.stringify(r)}`); } catch (e) { console.error(`[crew] re-check failed: ${e.message}`); }
    const { failingSince } = monitor.record(r);
    recheckTimer = setTimeout(recheck, failingSince !== null ? RECHECK_RETRY_MS : RECHECK_EVERY_MS);
    recheckTimer.unref();
  };
  // the due sweep: countdowns that ran out, grace that ended and wallet moves whose notice is over, within a minute
  let sweeping = false;
  const sweep = async () => {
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
  setTimeout(recheck, 30_000).unref();
  setInterval(sweep, DUE_SWEEP_MS).unref();
  setInterval(memCheck, 5 * 60_000).unref();
  retention(); setInterval(retention, RETENTION_EVERY_MS).unref();
  const ac = new AbortController();
  if (bot) bot.run({ signal: ac.signal }).catch((e) => console.error(`[crew] bot stopped: ${e.message}`));
  if (watch) {
    watch.start();
    log(`Wallet Watch started: ${Object.values(watch.chains).map((c) => { const v = watch.coverage(c.key); return `${c.key} (${v.scope} scope${v.customRpc ? ', custom RPC' : ''})`; }).join(', ')}`);
  }
  const stop = () => { ac.abort(); watch?.stop(); clearTimeout(recheckTimer); server.close(() => { api.close(); store.close(); process.exit(0); }); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
