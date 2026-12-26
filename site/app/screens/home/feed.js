// The home feed model (agent miniapp-home): one call that gathers everything the home screen and the island hero show.
// Schema: D:/leeway-review/miniapp-home/SCHEMA.md ("layer 2"). It never throws: every section carries its own state.
//
//   loadHome(ctx, opts) -> HomeFeed
//     - GET /app-api/home through ctx.api (only inside Telegram, where the shell can sign in): crew, alerts, console,
//       daily, every value read by the crew service from its own modules
//     - GET /app-api/demo/health through ctx.api (same sign-in): whether the live demo agent is on, which "Try it now"
//       needs (../console/demo-on.js; off, an error or no answer in time is off)
//     - the public site files through core/data.js: the burn ledger (/token/burns.json) and the homepage's "latest
//       release" badge; the same getters the rest of the app uses, same origin only
//     - this device: the Daily Break streak and best (localStorage, written by the daily screen) and the last Check
//       (the check screen's session store), read only
// Nothing here invents a number: a section without data says so (state 'off', 'signed-out', 'error' or 'empty').

import { liveDemoOn } from '../console/demo-on.js';

export const STATES = Object.freeze(['ok', 'empty', 'off', 'signed-out', 'error', 'loading']);
const DAY_MS = 86_400_000;
const FIRST_DAY = '2026-12-24'; // Daily Break #1, as screens/daily/model.js EPOCH_DAY
const VERDICTS = ['ok', 'careful', 'stop'];
const ROUTES = {
  console: ['#/console', 'console'], alerts: ['#/crew/alerts', 'crew__alerts'], crew: ['#/crew/pass', 'crew__pass'],
  check: ['#/check', 'check'], daily: ['#/daily', 'daily'], burns: ['#/burns', 'burns'], release: ['#/about', 'about'],
  health: ['#/health', 'health'], setup: ['#/setup', 'setup'], passport: ['#/passport', 'passport'],
};
const link = (route, startapp) => ({ route, startapp });
const linkOf = (id) => link(...ROUTES[id]);

/** YYYY-MM-DD (UTC) of ms. */
export const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
/** Daily Break number of a day (#1 on 2026-12-24), 0 before it. Same rule as screens/daily/model.js dailyNumber. */
export const dailyNumber = (day) => {
  const t = Date.parse(`${day}T00:00:00Z`), t0 = Date.parse(`${FIRST_DAY}T00:00:00Z`);
  return Number.isFinite(t) && t >= t0 ? Math.round((t - t0) / DAY_MS) + 1 : 0;
};

/** The daily screen's record on this device (localStorage 'leeway.daily.v1'), read with the same checks as its loadRecord. */
export function readDailyRecord(storage) {
  let d = null;
  try { d = JSON.parse(storage?.getItem('leeway.daily.v1') ?? 'null'); } catch { d = null; }
  const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(`${s}T00:00:00Z`)) && dayKey(Date.parse(`${s}T00:00:00Z`)) === s;
  if (!d || d.v !== 1 || typeof d.best !== 'object' || d.best === null) return { last: null, streak: 0, best: {} };
  const best = {};
  for (const [k, b] of Object.entries(d.best)) if (isDay(k) && b && Number.isFinite(b.points) && Number.isFinite(b.outUsd)) best[k] = { points: b.points, outUsd: b.outUsd };
  return { last: isDay(d.last) ? d.last : null, streak: Math.max(0, Number(d.streak) || 0), best };
}
/** The streak as it stands today: it lapses when neither today nor yesterday has a finished run (daily model streakNow). */
export const streakNow = (rec, today) => (!rec.last ? 0 : (rec.last === today || rec.last === dayKey(Date.parse(`${today}T00:00:00Z`) - DAY_MS) ? rec.streak : 0));

/** A short local ref for one check (FNV-1a of its input): finds it again in this device's history, never leaves it. */
export function checkRef(input) {
  let h = 0x811c9dc5;
  for (const ch of String(input)) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
/** The check screen's history (session store 'lw:check:history': JSON, possibly a JSON string inside JSON). */
export function readCheckHistory(storage) {
  let v = null;
  try { v = JSON.parse(storage?.getItem('lw:check:history') ?? 'null'); if (typeof v === 'string') v = JSON.parse(v); } catch { v = null; }
  if (!Array.isArray(v)) return [];
  return v.filter((x) => x && typeof x.input === 'string' && VERDICTS.includes(x.verdict) && Number.isFinite(x.at)).slice(0, 50)
    .map((x) => ({ verdict: x.verdict, title: String(x.title ?? '').slice(0, 80), at: x.at, ref: checkRef(x.input) }));
}
/**
 * The pending count the console screen publishes ('lw:console:summary' = { pending, at }, sessionStorage, live pairing
 * only); null until it does, or once it is older than CONSOLE_SUMMARY_MS (10 minutes, the same rule as the island).
 */
export const CONSOLE_SUMMARY_MS = 10 * 60_000;
export function readConsoleSummary(storage, now) {
  try {
    let v = JSON.parse(storage?.getItem('lw:console:summary') ?? 'null');
    if (typeof v === 'string') v = JSON.parse(v);
    if (v && Number.isInteger(v.pending) && v.pending >= 0 && v.pending < 1000 && Number.isFinite(v.at) && now - v.at >= 0 && now - v.at < CONSOLE_SUMMARY_MS) return v.pending;
  } catch { /* nothing published */ }
  return null;
}

/**
 * Which machines those requests wait on (the console publishes `machines: [{name, pending}]` with the count since it can
 * be the console of several machines): "2 on Studio laptop · 1 on Office", or null. Names come from the machines' signed
 * states; shown as text only.
 */
export function readConsoleWhere(storage, now) {
  try {
    let v = JSON.parse(storage?.getItem('lw:console:summary') ?? 'null');
    if (typeof v === 'string') v = JSON.parse(v);
    if (readConsoleSummary(storage, now) == null || !Array.isArray(v?.machines)) return null;
    const xs = v.machines.filter((m) => m && typeof m.name === 'string' && m.name.trim() && Number.isInteger(m.pending) && m.pending > 0 && m.pending < 1000);
    if (!xs.length) return null;
    const head = xs.slice(0, 3).map((m) => `${m.pending} on ${m.name.trim().slice(0, 40)}`).join(' \u00b7 ');
    return xs.length > 3 ? `${head} \u00b7 +${xs.length - 3} more` : head;
  } catch { return null; }
}

/**
 * The health facts the Owner Console last handed the Health screen (health/bridge.js: 'lw:health:console', this tab's
 * sessionStorage, at most a day old), scored by health/score.js on its own (no doctor paste): null when there are none.
 */
export const HEALTH_MAX_MS = 24 * 60 * 60_000;
async function healthSection(storage, now) {
  let con = null;
  try { con = JSON.parse(storage?.getItem('lw:health:console') ?? 'null'); } catch { con = null; }
  if (!con || !Number.isFinite(con.at) || now - con.at > HEALTH_MAX_MS || now - con.at < -60_000) return { state: 'none', link: linkOf('health') };
  let sc = null;
  try { const S = await import('../health/score.js'); sc = S.scorecard({ con }); } catch { sc = null; }
  const machine = typeof con.machine === 'string' ? con.machine.slice(0, 60) : null;
  return { state: 'ok', link: linkOf('health'), at: con.at, machine, score: sc?.score ?? null, grade: sc?.grade ?? null, checked: sc?.checked ?? 0, total: sc?.total ?? 0, stopped: Boolean(con.stop?.since), ledgerOk: con.ledger ? con.ledger.ok === true : null };
}

const pick = (o, keys) => Object.fromEntries(keys.filter((k) => Object.prototype.hasOwnProperty.call(o, k)).map((k) => [k, o[k]]));
const okState = (s) => (s && STATES.includes(s.state) ? s.state : 'error');

function consoleSection(api, local, now) {
  const base = { link: linkOf('console') };
  if (!api) return { ...base, state: 'signed-out' };
  const s = api.console;
  const st = okState(s);
  if (st !== 'ok' && st !== 'empty') return { ...base, state: st };
  return { ...base, state: st, paired: Number(s.paired) || 0, online: s.online ?? null, lastStateAt: s.lastStateAt ?? null, stopQueued: s.stopQueued ?? null, pending: st === 'ok' ? readConsoleSummary(local.session, now) : null, pendingWhere: st === 'ok' ? readConsoleWhere(local.session, now) : null };
}
function alertsSection(api) {
  const base = { link: linkOf('alerts') };
  if (!api) return { ...base, state: 'signed-out' };
  const s = api.alerts, st = okState(s);
  if (st !== 'ok' && st !== 'empty') return { ...base, state: st };
  const latest = (Array.isArray(s.latest) ? s.latest : []).slice(0, 3).map((a) => ({
    ...pick(a, ['ref', 'kind', 'chainName', 'wallet', 'summary', 'created', 'tx']),
    link: /^[0-9a-f]{16}$/.test(String(a.ref)) ? link(`#/home/a/${a.ref}`, `home__a__${a.ref}`) : linkOf('alerts'),
  }));
  const crew = api.crew && api.crew.state === 'ok' ? api.crew : null;
  return { ...base, state: st, keepDays: s.keepDays ?? 7, count: Number(s.count) || 0, latest, watches: crew?.watches ?? 0, watchesActive: crew?.watchesActive ?? 0, agentAlerts: crew?.agentAlerts ?? { on: false, connected: false } };
}
function crewSection(api) {
  const base = { link: linkOf('crew') };
  if (!api) return { ...base, state: 'signed-out' };
  const s = api.crew, st = okState(s);
  if (st !== 'ok') return { ...base, state: st };
  return { ...base, state: 'ok', ...pick(s, ['pass', 'preview', 'open', 'launched', 'granted', 'countdownMs', 'activeAt', 'graceEnds', 'backAt', 'progress', 'wallets']) };
}
function checkSection(local) {
  const h = readCheckHistory(local.session);
  if (!h.length) return { state: 'empty', link: linkOf('check'), last: null, count: 0 };
  const last = h[0];
  return { state: 'ok', link: link(`#/home/c/${last.ref}`, `home__c__${last.ref}`), last, count: h.length };
}
function dailySection(api, local, now) {
  const today = dayKey(now);
  const rec = readDailyRecord(local.local);
  const s = api?.daily;
  const server = s && s.state === 'ok' && s.day === today ? s : null;
  const best = rec.best[today] ? { points: rec.best[today].points, outUsd: rec.best[today].outUsd } : null;
  return {
    state: 'ok', link: linkOf('daily'),
    day: today, number: server?.number ?? dailyNumber(today), scenario: server?.scenario ?? null,
    endsAt: Date.parse(`${today}T00:00:00Z`) + DAY_MS,
    streak: streakNow(rec, today), playedToday: rec.last === today, best, you: server?.you ?? null,
  };
}
function burnsSection(b) {
  if (!b) return { state: 'error', link: linkOf('burns'), source: 'unavailable' };
  if (b.source === 'unavailable' || b.count === null || b.count === undefined) return { state: 'error', link: linkOf('burns'), source: 'unavailable' };
  const row = (x) => ({ n: x.n, amount: x.amount, at: x.at, url: x.url });
  return { state: b.count ? 'ok' : 'empty', link: linkOf('burns'), source: b.source, count: b.count, totalTokensText: b.totalTokensText, pctText: b.pctText, last: b.last ? row(b.last) : null, latest: (b.list || []).slice(0, 3).map(row) };
}
/**
 * The Agent Passport kept on this device (localStorage 'leeway.passport.v1', written by screens/passport/model.js):
 * label, agent, expiry and owner fingerprint only. The passport screen verifies the signature again when it opens.
 */
export function readPassport(storage) {
  let d = null;
  try { d = JSON.parse(storage?.getItem('leeway.passport.v1') ?? 'null'); } catch { d = null; }
  const m = d && d.v === 1 ? d.mine : null;
  if (!m || typeof m.token !== 'string' || !m.token.startsWith('lp1_')) return null;
  const exp = typeof m.expires_at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(m.expires_at) ? Date.parse(m.expires_at) : NaN;
  const fp = typeof m.fingerprint === 'string' && /^[0-9A-F]{64}$/.test(m.fingerprint) ? m.fingerprint : null;
  if (!Number.isFinite(exp) || !fp) return null;
  const text = (x, n) => String(x ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  return { label: text(m.label, 40) || null, agent: text(m.agent, 64) || 'default', expiresAt: exp, fingerprint: fp };
}
function passportSection(local) {
  const p = readPassport(local.local);
  return p ? { state: 'ok', link: linkOf('passport'), ...p } : { state: 'empty', link: linkOf('passport') };
}
function releaseSection(r) {
  if (!r || !r.version) return { state: 'error', link: linkOf('release'), source: r?.source ?? 'unavailable', version: null, url: r?.url ?? null };
  return { state: 'ok', link: linkOf('release'), source: r.source, version: r.version, url: r.url };
}

/** The one thing that needs the user now (SCHEMA.md "attention"), or null. */
export function attentionOf(f, now) {
  if (f.console.state === 'ok' && (f.console.stopQueued || f.console.pending > 0)) return 'console';
  if (f.alerts.state === 'ok' && f.alerts.latest.some((a) => now - a.created < DAY_MS)) return 'alerts';
  if (f.crew.state === 'ok' && (f.crew.pass === 'grace' || f.crew.pass === 'paused')) return 'crew';
  if (f.daily.state === 'ok' && !f.daily.playedToday) return 'daily';
  return null;
}

const defaultStorage = (name) => { try { return globalThis[name] ?? null; } catch { return null; } };

/**
 * @param {object} ctx                     the shell ctx (api, tg)
 * @param {object} [o]
 * @param {AbortSignal} [o.signal]
 * @param {object} [o.data]                core/data.js (or a stand-in): { getBurns(), getRelease() }; loaded on demand
 * @param {{local, session}} [o.storage]   default localStorage / sessionStorage
 * @param {() => number} [o.now]
 * @param {boolean} [o.signedIn]           try /app-api/home (default: inside Telegram)
 */
export async function loadHome(ctx, o = {}) {
  const now = (o.now || Date.now)();
  const local = { local: o.storage?.local !== undefined ? o.storage.local : defaultStorage('localStorage'), session: o.storage?.session !== undefined ? o.storage.session : defaultStorage('sessionStorage') };
  // inside Telegram, or the local demo's sample session (ctx.preview, shell/demo.js)
  const signedIn = o.signedIn ?? Boolean(ctx?.tg?.inTelegram || ctx?.preview);
  const dataP = o.data ? Promise.resolve(o.data) : import('../../core/data.js').catch(() => null);
  const apiP = signedIn && typeof ctx?.api === 'function'
    ? ctx.api('home', { signal: o.signal }).then((r) => (r && r.ok && r.v === 1 ? r : Promise.reject(new Error('bad answer'))), (e) => Promise.reject(e))
    : Promise.reject(Object.assign(new Error('signed out'), { code: 'no_telegram' }));
  const demoP = signedIn && typeof ctx?.api === 'function' ? liveDemoOn(ctx.api, { signal: o.signal }) : Promise.resolve(false);
  const [apiR, burnsR, releaseR, healthR, demoR] = await Promise.allSettled([
    apiP,
    dataP.then((d) => (d ? d.getBurns() : null)),
    dataP.then((d) => (d ? d.getRelease() : null)),
    healthSection(local.session, now),
    demoP,
  ]);
  const api = apiR.status === 'fulfilled' ? apiR.value : null;
  const apiErr = apiR.status === 'rejected' ? apiR.reason : null;
  // signed in but the call failed: the private sections say 'error' (retry), not 'signed-out'
  const failed = signedIn && !api && apiErr?.code !== 'no_telegram';
  const failedAs = failed ? { console: { state: 'error' }, alerts: { state: 'error' }, crew: { state: 'error' }, daily: { state: 'error' } } : null;
  const src = api || failedAs;
  const f = {
    v: 1, at: api?.now ?? now, signedIn: Boolean(api),
    console: consoleSection(src, local, now),
    alerts: alertsSection(src),
    crew: crewSection(src),
    check: checkSection(local),
    daily: dailySection(api, local, now),
    burns: burnsSection(burnsR.status === 'fulfilled' ? burnsR.value : null),
    release: releaseSection(releaseR.status === 'fulfilled' ? releaseR.value : null),
    health: healthR.status === 'fulfilled' ? healthR.value : { state: 'none', link: linkOf('health') },
    passport: passportSection(local),
    // the live demo agent: on only when the crew service says so (signed in); "Try it now" opens the sample otherwise
    demo: { on: demoR.status === 'fulfilled' && demoR.value === true },
  };
  f.attention = attentionOf(f, now);
  return f;
}
