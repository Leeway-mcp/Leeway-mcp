// Your Crew week in the crew bot (CREW_DIGEST=1, off by default): the weekly digest for Crew members who turned it on in
// the Mini App. One factory ties the parts together for server.mjs:
//   compose.mjs    the message (pure)           store.mjs      opt-ins in crew.db (erased with the member)
//   scheduler.mjs  weekly, jittered, paced      routes         /app-api/digest/* (settings, preview)
//
//   GET  /app-api/digest/settings   { ok, available, member, on, day, hourUtc, nextAt, lastSentAt }
//   POST /app-api/digest/settings   { on: true|false }  -> the same answer. Needs a member row (someone who has started
//                                    the bot): 409 not_member otherwise. 10 changes a minute per account.
//   GET  /app-api/digest/preview    { ok, label, period, quiet, lines: [{ k, icon, label, text }] } this week so far
// With CREW_DIGEST off every route answers 503 digest_off (GET settings says available: false) and nothing is sent.
// Only node built-ins.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { limiter } from '../../../ops/lib/net.mjs';
import { passView } from '../recheck.mjs';
import { createClaimCodes } from '../miniapp/grant.mjs';
import { PARAMS } from '../miniapp/links.mjs';
import { burnsOfWeek, composeCrewDigest, renderCrewDigest } from './compose.mjs';
import { createDigestStore } from './store.mjs';
import { createDigestScheduler, digestConfigFromEnv, jitterMs, lastSlot, nextSlot, periodOf, weekKey } from './scheduler.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BURNS_FILE = path.resolve(HERE, '../../../../site/token/burns.json');
export const DIGEST_ROUTE_LIMITS = Object.freeze({ changesPerMinute: 10, previewsPerMinute: 20 });
const err = (status, error, message) => ({ status, body: { error, message } });

/** burns.json from disk (the file the site publishes), re-read at most every 10 minutes; null when unreadable. */
export function burnsFileProvider(file = DEFAULT_BURNS_FILE, { now = Date.now } = {}) {
  let memo = { at: -Infinity, doc: null };
  return () => {
    if (now() - memo.at < 600_000) return memo.doc;
    let doc = null;
    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { doc = null; }
    memo = { at: now(), doc };
    return doc;
  };
}

/**
 * @param {object} o
 * @param {object} o.store, o.cfg               the crew store and config
 * @param {object} [o.daily]                     lib/miniapp/daily.mjs instance (statsFor)
 * @param {Function} [o.burns]                   () => burns.json document | null (default: burnsFileProvider())
 * @param {object} [o.radar]                     optional { changesFor({ tgUserId, from, to }) -> [{ host, fromUsd, toUsd }] }
 * @param {object} [o.links]                     lib/miniapp/links.mjs createAppLinks() (CREW_MINIAPP_LINKS)
 * @param {Function} [o.send]                    (chatId, html, buttons) -> Promise<{ ok, blocked? }>
 * @param {object} [o.config]                    digestConfigFromEnv().cfg (default: from o.env / process.env)
 * @param {object} [o.claims]                    lib/miniapp/grant.mjs instance (tests)
 */
export function createCrewDigest(o) {
  const { store, cfg } = o;
  const now = o.now || Date.now;
  const log = o.log || (() => {});
  const fromEnv = o.config ? { cfg: o.config, errors: [] } : digestConfigFromEnv(o.env || process.env);
  const dcfg = fromEnv.cfg;
  const subs = createDigestStore(store, { now });
  const claims = o.claims || createClaimCodes({ store, cfg });
  const burns = o.burns === undefined ? burnsFileProvider() : o.burns;

  function alertsOf(memberId, { from, to }) {
    return store.db.prepare(`SELECT a.kind, a.chain, a.created, w.address FROM alerts a JOIN watches w ON w.id = a.watch_id
      WHERE w.member_id = ? AND a.created >= ? AND a.created < ? ORDER BY a.created`).all(memberId, from, to)
      .map((r) => ({ kind: r.kind, chain: r.chain, created: Number(r.created), wallet: r.address }));
  }
  async function radarFor(member, period) {
    if (!o.radar || typeof o.radar.changesFor !== 'function') return null;
    try { const xs = await o.radar.changesFor({ tgUserId: member.tgUserId, from: period.from, to: period.to }); return Array.isArray(xs) ? xs : null; } catch (e) { log(`digest: radar changes unavailable (${String(e?.message).slice(0, 80)})`); return null; }
  }
  /** The model for one member over a period. `at`: the reference time (pass state, daily streak). */
  async function modelFor(member, period, at = now()) {
    const v = passView(member, cfg, at);
    const g = claims.grantOf(member.id, at);
    const pass = { open: v.open, state: v.state, crew: v.crew, graceEnds: v.graceEnds, countdownMs: v.countdownMs, grantedUntil: g?.until ?? null };
    let daily = null;
    try { daily = o.daily && typeof o.daily.statsFor === 'function' ? o.daily.statsFor(member.tgUserId, { days: 7, at: Math.max(period.from, Math.min(at, period.to - 1)) }) : null; } catch { daily = null; }
    let b = null;
    try { b = typeof burns === 'function' ? burnsOfWeek(burns(), period) : null; } catch { b = null; }
    return composeCrewDigest({ period, alerts: alertsOf(member.id, period), watches: store.listWatches(member.id).length, pass, daily, burns: b, radar: await radarFor(member, period), now: at });
  }
  async function build(member, period, slot) {
    const m = await modelFor(member, period, slot);
    return renderCrewDigest(m, { links: o.links || null, lang: 'en', params: { home: PARAMS.home, alerts: PARAMS.crewAlerts } });
  }
  const scheduler = createDigestScheduler({ subs, store, build, send: o.send || (async () => ({ ok: false, error: 'no sender' })), cfg: dcfg, now, sleep: o.sleep, log });

  /* ---------- Mini App routes ---------- */
  const lim = { change: limiter(DIGEST_ROUTE_LIMITS.changesPerMinute, 60_000, now), preview: limiter(DIGEST_ROUTE_LIMITS.previewsPerMinute, 60_000, now) };
  const tooMany = (l, key) => ({ status: 429, body: { error: 'rate_limited', message: 'Too many changes. Please wait a minute.' }, headers: { 'retry-after': String(Math.max(1, Math.ceil(l.retryMs(key) / 1000))) } });
  function settingsView(member) {
    const t = now();
    const s = member ? subs.get(member.id) : null;
    const next = member ? nextFor(member.id, s, t) : null;
    return { ok: true, available: dcfg.enabled, member: !!member, on: !!s, day: dcfg.day, hourUtc: dcfg.hour, nextAt: s ? next : null, lastSentAt: s?.lastSentAt ?? null };
  }
  function nextFor(memberId, s, t) {
    const j = jitterMs(memberId, dcfg.jitterMin);
    const slot = lastSlot(t, dcfg);
    const done = s && (s.lastWeek === weekKey(slot) || s.sendingWeek === weekKey(slot));
    return !done && t - slot <= 24 * 3600_000 ? Math.max(t, slot + j) : nextSlot(t, dcfg) + j;
  }
  async function route({ method, path: sub = '', session, body }) {
    if (!session?.sub) return err(401, 'no_session', 'Please sign in again.');
    const key = String(session.sub);
    const member = store.getMemberByTg(key);
    if (sub === 'settings') {
      if (method === 'GET') return { status: 200, body: settingsView(member) };
      if (method !== 'POST') return err(405, 'method', 'Method not allowed.');
      if (!dcfg.enabled) return err(503, 'digest_off', 'The weekly summary in the bot is not switched on yet.');
      if (!body || typeof body.on !== 'boolean') return err(400, 'bad_on', 'Send { "on": true } or { "on": false }.');
      if (lim.change.hit(key)) return tooMany(lim.change, key);
      if (!member) return err(409, 'not_member', 'Start @LeewayProBot first (open the bot and send /start), then turn this on here.');
      if (body.on) subs.turnOn(member.id, weekKey(lastSlot(now(), dcfg)));
      else subs.turnOff(member.id);
      return { status: 200, body: settingsView(member) };
    }
    if (sub === 'preview') {
      if (method !== 'GET') return err(405, 'method', 'Method not allowed.');
      if (!dcfg.enabled) return err(503, 'digest_off', 'The weekly summary in the bot is not switched on yet.');
      if (lim.preview.hit(key)) return tooMany(lim.preview, key);
      if (!member) return err(409, 'not_member', 'Start @LeewayProBot first (open the bot and send /start).');
      const t = now();
      const period = { from: t - 7 * 86_400_000, to: t + 1 };
      const m = await modelFor(member, period, t);
      return { status: 200, body: { ok: true, label: m.label, period: m.period, quiet: m.quiet, lines: m.lines } };
    }
    return err(404, 'not_found', 'Not found.');
  }
  const module = { route, fields: { settings: ['on'] } };
  return { config: dcfg, errors: fromEnv.errors, subs, scheduler, module, modelFor, build, periodOf, start: () => scheduler.start(), stop: () => scheduler.stop() };
}
