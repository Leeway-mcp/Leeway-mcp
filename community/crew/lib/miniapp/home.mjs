// Mini App: the home feed (/app-api/home), agent miniapp-home. One call feeds the home screen and the island hero:
// Crew Pass, Wallet Watch alerts (7 days), the Owner Console's metadata and today's Daily Break. Every value is the
// answer of an existing module, read through its own route (crew: lib/miniapp/crew.mjs me + alerts; daily:
// lib/miniapp/daily.mjs today + board; console: the relay's summaryFor): nothing here decides a pass state, counts
// a limit or scores a run. Schema: D:/leeway-review/miniapp-home/SCHEMA.md (layer 1).
//
//   GET /app-api/home               { ok, v, now, crew, alerts, console, daily }   each section { state, ... }
//   GET /app-api/home/alert/<ref>   { ok, alert }  one Wallet Watch alert of the signed-in member, by its opaque ref
//                                   (lib/miniapp/links.mjs alertRef); 404 not_found for unknown, foreign or expired
//
// A section whose source is switched off answers { state: 'off' }; one that fails answers { state: 'error' } and is
// logged without its data; the call itself still answers 200, so one broken source never blanks the whole feed.
// Mount (server.mjs, one line): createMiniAppApi({ ..., modules: { home: createHomeModule({ store, sessionSecret, console }) } })
// index.mjs hands every module the other modules (attach), so crew and daily are the very instances it serves.
import { REF_RE, alertRef, linkKeyOf } from './links.mjs';

export const HOME_LIMITS = Object.freeze({ latestAlerts: 3 });
const err = (status, error, message) => ({ status, body: { error, message } });
const noRate = () => null;

/**
 * @param {object} o
 * @param {object} o.store                 the crew store (only to read the tx hash and log index behind each alert ref)
 * @param {string} [o.sessionSecret]       CREW_MINIAPP_SESSION_SECRET: the link key for alert refs (links.mjs)
 * @param {object|Function} [o.console]    the Owner Console relay, if on: { summaryFor(telegramId) }, or () => relay | null
 *                                         (server.mjs makes the relay after the API, so it passes a getter)
 * @param {Function} [o.now], [o.log]
 */
export function createHomeModule(o = {}) {
  const now = o.now || Date.now;
  const log = o.log || (() => {});
  const key = o.linkKey || linkKeyOf(o.sessionSecret);
  let mods = Object.create(null);

  /** The ref of every alert row the crew route returned, from the row's own key fields (one query, the member's rows). */
  function refsFor(sub, ids) {
    if (!key || !ids.length || !o.store?.db) return new Map();
    const m = o.store.getMemberByTg(sub);
    if (!m) return new Map();
    const rows = o.store.db.prepare(`SELECT a.id, a.watch_id, a.chain, a.tx_hash, a.log_index FROM alerts a JOIN watches w ON w.id = a.watch_id
      WHERE w.member_id = ? AND a.id IN (${ids.map(() => '?').join(',')})`).all(m.id, ...ids);
    return new Map(rows.map((r) => [Number(r.id), alertRef(key, { watchId: Number(r.watch_id), chain: r.chain, txHash: r.tx_hash, logIndex: Number(r.log_index) })]));
  }
  const alertView = (a, ref) => ({ ref: ref ?? null, kind: a.kind, chainName: a.chainName, wallet: a.wallet, summary: a.summary, created: a.created, tx: a.tx });

  async function call(mod, path, session, query = null) {
    const r = await mod.route({ method: 'GET', path, session, body: null, rate: noRate, query: query ?? new URLSearchParams() });
    if (!r || r.status !== 200 || !r.body?.ok) { const e = new Error(`${path}: ${r?.status} ${r?.body?.error || ''}`); e.status = r?.status; e.code = r?.body?.error; throw e; }
    return r.body;
  }
  async function safe(name, fn) {
    try { return await fn(); } catch (e) {
      if (e?.code && /_off$/.test(e.code)) return { state: 'off' };
      log(`home: ${name} failed (${String(e?.message).slice(0, 80)})`);
      return { state: 'error' };
    }
  }

  async function crewAndAlerts(session) {
    if (!mods.crew) return [{ state: 'off' }, { state: 'off' }];
    const [me, al] = await Promise.all([
      safe('crew', () => call(mods.crew, 'me', session)),
      safe('alerts', () => call(mods.crew, 'alerts', session)),
    ]);
    const crew = me.state ? me : {
      state: 'ok', pass: me.pass.state, preview: me.preview, open: me.open, launched: me.launched, granted: !!me.pass.granted, grantedUntil: me.pass.granted?.until ?? null,
      countdownMs: me.pass.countdownMs, activeAt: me.pass.activeAt, graceEnds: me.pass.graceEnds, backAt: me.pass.backAt,
      progress: me.pass.progress, wallets: me.wallets.length, watches: me.counts.watches, watchesActive: me.counts.watchesActive,
      agentAlerts: me.agentAlerts,
    };
    let alerts = al;
    if (!al.state) {
      const latest = al.items.slice(0, HOME_LIMITS.latestAlerts);
      const refs = refsFor(session.sub, latest.map((a) => a.id));
      alerts = { state: al.items.length ? 'ok' : 'empty', keepDays: al.keepDays, count: al.items.length, latest: latest.map((a) => alertView(a, refs.get(a.id))) };
    }
    return [crew, alerts];
  }

  async function consoleSection(session) {
    const c = typeof o.console === 'function' ? o.console() : o.console;
    if (!c || typeof c.summaryFor !== 'function') return { state: 'off' };
    return safe('console', async () => {
      const s = await c.summaryFor(session.sub);
      return { state: s.paired ? 'ok' : 'empty', paired: s.paired, online: s.online ?? null, lastStateAt: s.lastStateAt ?? null, stopQueued: s.stopQueued ?? null };
    });
  }

  async function dailySection(session) {
    if (!mods.daily) return { state: 'off' };
    return safe('daily', async () => {
      const t = await call(mods.daily, 'today', session);
      let you = null; let players = null;
      try {
        const b = await call(mods.daily, 'board', session, new URLSearchParams({ day: t.day }));
        if (Number.isFinite(b.players)) players = b.players;
        if (b.you) you = { rank: b.you.rank, players: b.players, points: b.you.points };
      } catch (e) { log(`home: daily board failed (${String(e?.message).slice(0, 80)})`); }
      return { state: 'ok', day: t.day, number: t.number, scenario: t.scenario, endsAt: t.endsAt, players, you };
    });
  }

  async function home(session) {
    const [[crew, alerts], cons, daily] = await Promise.all([crewAndAlerts(session), consoleSection(session), dailySection(session)]);
    return { status: 200, body: { ok: true, v: 1, now: now(), crew, alerts, console: cons, daily } };
  }

  async function oneAlert(session, ref) {
    if (!REF_RE.test(ref) || !key || !mods.crew) return err(404, 'not_found', 'This alert is no longer here (alerts are kept 7 days).');
    const al = await call(mods.crew, 'alerts', session);
    const refs = refsFor(session.sub, al.items.map((a) => a.id));
    const hit = al.items.find((a) => refs.get(a.id) === ref);
    if (!hit) return err(404, 'not_found', 'This alert is no longer here (alerts are kept 7 days).');
    return { status: 200, body: { ok: true, alert: { ...alertView(hit, ref), watchId: hit.watchId } } };
  }

  async function route({ method, path = '', session }) {
    if (!session?.sub) return err(401, 'no_session', 'Please sign in again.');
    const a = /^alert\/([^/]{1,40})$/.exec(path);
    if (path !== '' && !a) return err(404, 'not_found', 'Not found.');
    if (method !== 'GET') return err(405, 'method', 'Method not allowed.');
    return a ? oneAlert(session, a[1]) : home(session);
  }
  return {
    route, fields: {},
    /** index.mjs: the other modules (crew, daily, ...), so home reads the same instances the app talks to. */
    attach(modules) { mods = modules; },
  };
}
