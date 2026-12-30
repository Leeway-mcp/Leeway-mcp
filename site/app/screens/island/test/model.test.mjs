// Island: model and data tests (node, no network, no DOM). Run: node site/app/screens/island/test/model.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LIGHTHOUSES, windowModel, windowModels, pickTier, govern, startLevel, QUALITY, createSim, parseCheckHistory, parseDaily,
  parseConsoleSummary, ACTIONS, BLOCK_REASON, SIM_LABEL, tickerLine, streakNow, dailyNumber, dayKey, ago, left, crewOf, watchOf, CONSOLE_FRESH_MS,
} from '../model.js';
import { createIslandData, consolePairings, fromHomeFeed } from '../data.js';

const here = path.dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const H = 3600_000, D = 24 * H;
const NOW = Date.parse('2026-12-24T15:00:00Z');
const text = (m) => [`${m.title} ${m.accent}`, m.line, m.note || '', ...m.rows.map((r) => `${r.k}: ${r.v}`), m.cta?.text || ''].join(' | ');

/* ---------- the lighthouses ---------- */
check('six lighthouses, unique ids', LIGHTHOUSES.length === 6 && new Set(LIGHTHOUSES.map((l) => l.id)).size === 6);
check('each stands off the island (r 9..10) with a route into its screen', LIGHTHOUSES.every((l) => Math.hypot(l.x, l.z) > 8.9 && Math.hypot(l.x, l.z) < 10 && /^[a-z]+(\/[a-z]+)?$/.test(l.nav)));
const angs = LIGHTHOUSES.map((l) => Math.atan2(l.x, l.z)).sort((a, b) => a - b);
check('spread round the shore (no two closer than 50°)', angs.every((a, i) => i === 0 || a - angs[i - 1] > (50 * Math.PI) / 180) && (angs[0] + 2 * Math.PI - angs[5]) > (50 * Math.PI) / 180);
check('public ones: Check, Daily, Ledger', LIGHTHOUSES.filter((l) => l.public).map((l) => l.id).sort().join() === 'check,daily,ledger');

/* ---------- gates ---------- */
const out = windowModels({ inTelegram: false, now: NOW, burns: null, release: null, busy: new Set(['burns']) });
check('browser: Console, Watch, Crew ask for Telegram', ['console', 'watch', 'crew'].every((id) => out.find((m) => m.id === id).state === 'gate' && out.find((m) => m.id === id).cta.telegram));
check('browser: Check, Daily stay live from this device', out.find((m) => m.id === 'check').state === 'empty' && out.find((m) => m.id === 'daily').state === 'live');
check('ledger: loading while burns are read', out.find((m) => m.id === 'ledger').state === 'loading');
check('a gate shows no figure', ['console', 'watch', 'crew'].every((id) => out.find((m) => m.id === id).rows.length === 0 && out.find((m) => m.id === id).pin === null));

/* ---------- console ---------- */
const con = (c) => windowModel('console', { inTelegram: true, now: NOW, console: c });
check('console: no pairing -> pair your Leeway', con({ pairings: 0, summary: null }).state === 'empty' && /console pair/.test(con({ pairings: 0 }).line));
check('console: paired, no summary -> count only, no invented approvals', (() => { const m = con({ pairings: 2, summary: null }); return m.rows.length === 1 && m.rows[0].v === '2 machines' && m.pin === null && !/approval/.test(m.rows.map((r) => r.k + r.v).join()); })());
const cs = con({ pairings: 1, summary: { at: NOW - 60_000, pending: 3, stopped: false, online: true } });
check('console: summary -> pending, STOP, online, as of', /3 approvals/.test(text(cs)) && /STOP: Off/.test(text(cs)) && /Online/.test(text(cs)) && /1 min ago/.test(text(cs)) && cs.pin === '3');
const stop = con({ pairings: 1, summary: { at: NOW, pending: 0, stopped: true, online: false } });
check('console: STOP engaged shows on the pin and the row', stop.pin === 'Stopped' && stop.rows.some((r) => r.k === 'STOP' && r.v === 'Engaged' && r.tone === 'no'));
check('console summary: stale (> 10 min) is dropped', parseConsoleSummary(JSON.stringify({ at: NOW - CONSOLE_FRESH_MS - 1, pending: 1 }), NOW) === null);
check('console summary: only counts and booleans are read', JSON.stringify(parseConsoleSummary(JSON.stringify({ at: NOW, pending: 1, stopped: true, online: true, key: 'x', address: '0xabc' }), NOW)) === JSON.stringify({ at: NOW, pending: 1, stopped: true, online: true }));
check('console summary: double-encoded (ctx.store of a JSON string) reads too', parseConsoleSummary(JSON.stringify(JSON.stringify({ at: NOW, pending: 2 })), NOW)?.pending === 2);
check('console summary: junk -> null', [null, '', '{', '"x"', '[]', JSON.stringify({ at: 'x' }), JSON.stringify({ at: NOW + 3_600_000 })].every((v) => parseConsoleSummary(v, NOW) === null));

/* ---------- watch ---------- */
const alerts = [{ created: NOW - 2 * H }, { created: NOW - 3 * D }, { created: NOW - 8 * D }];
const w = windowModel('watch', { inTelegram: true, now: NOW, me: { counts: { watchesActive: 2 } }, alerts });
check('watch: alerts in the last 7 days only (2 of 3)', /Alerts, last 7 days: 2/.test(text(w)) && w.pin === '2');
check('watch: watched wallets and last alert', /Watched wallets: 2/.test(text(w)) && /Last alert: 2 h ago/.test(text(w)));
check('watch: no watches, no alerts -> first step', windowModel('watch', { inTelegram: true, now: NOW, me: { counts: { watchesActive: 0 } }, alerts: [] }).state === 'empty');
check('watch: quiet week', /All quiet/.test(text(windowModel('watch', { inTelegram: true, now: NOW, me: { counts: { watchesActive: 1 } }, alerts: [] }))));
check('watch: home feed wins over the fallback', watchOf({ now: NOW, home: { watch: { alerts7d: 5, watchesActive: 1, lastAlertAt: null } }, alerts: [] }).alerts7d === 5);
check('watch: error -> no signal + retry', (() => { const m = windowModel('watch', { inTelegram: true, now: NOW, err: { alerts: {} } }); return m.state === 'error' && m.cta.retry; })());
check('watch: loading before an answer', windowModel('watch', { inTelegram: true, now: NOW }).state === 'loading');

/* ---------- crew ---------- */
const crew = (pass, extra = {}) => windowModel('crew', { inTelegram: true, now: NOW, me: { open: true, preview: false, pass, ...extra } });
check('crew: active', /You're crew/.test(text(crew({ state: 'active', crew: true }))) && crew({ state: 'active' }).pin === 'Active');
check('crew: counting down with time left', /Crew in: 4 h 30 min/.test(text(crew({ state: 'pending', activeAt: NOW + 4.5 * H }))));
check('crew: grace ends in', /Grace ends in: 1 d 2 h/.test(text(crew({ state: 'grace', graceEnds: NOW + 26 * H }))));
check('crew: granted pass ends in', /Ends in: 3 d 0 h/.test(text(crew({ state: 'none', granted: { until: NOW + 3 * D } }))));
check('crew: paused', /paused/.test(text(crew({ state: 'paused' }))));
check('crew: none -> join, no token amount or threshold talk', (() => { const t = text(crew({ state: 'none' })); return /Join the/.test(t) && !/\$LEEWAY|hold|threshold|price|yield|earn/i.test(t); })());
check('crew: not open / preview', /Opening/.test(text(windowModel('crew', { inTelegram: true, now: NOW, me: { open: false } }))) && /Launching/.test(text(crew({}, { preview: true }))));
check('crew: home feed wins', crewOf({ home: { crew: { state: 'active', crew: true } }, me: { pass: { state: 'none' } } }).state === 'active');

/* ---------- check ---------- */
const hist = [{ input: 'a', verdict: 'stop', title: '0xdead…beef', at: NOW - 5 * 60_000 }, { input: 'b', verdict: 'ok', title: 'x', at: NOW - H }];
check('check history: reads the double-encoded ctx.store value', parseCheckHistory(JSON.stringify(JSON.stringify(hist))).length === 2);
check('check history: plain JSON array too; junk is dropped', parseCheckHistory(JSON.stringify([...hist, { verdict: 'weird' }, null, 5])).length === 2 && parseCheckHistory('{').length === 0 && parseCheckHistory(null).length === 0);
const ck = windowModel('check', { inTelegram: false, now: NOW, check: parseCheckHistory(JSON.stringify(hist)) });
check('check: last verdict, subject, when, count', /Last check: Stop/.test(text(ck)) && /0xdead…beef/.test(text(ck)) && /5 min ago/.test(text(ck)) && /2 checks/.test(text(ck)) && ck.pin === 'Last: stop' && ck.pinTone === 'no');
check('check: none yet -> Check an address', windowModel('check', { now: NOW, check: [] }).cta.text === 'Check an address');

/* ---------- daily ---------- */
check('daily number: #1 on 2026-12-24, #8 a week later', dailyNumber('2026-12-24') === 1 && dailyNumber('2026-12-31') === 8);
const rec = (last, streak) => ({ last, streak, longest: streak, played: streak, best: { [last]: { points: 640 } } });
check('streak: kept from yesterday, lapsed from before', streakNow(rec('2026-12-23', 3), '2026-12-24') === 3 && streakNow(rec('2026-12-21', 3), '2026-12-24') === 0 && streakNow(null, '2026-12-24') === 0);
const dy = windowModel('daily', { now: NOW, daily: rec(dayKey(NOW), 5) });
check('daily: played today -> done, streak, best', /Done for/.test(text(dy)) && /Your streak: 5 days/.test(text(dy)) && /640 points/.test(text(dy)) && dy.pin === '5-day streak');
check('daily: not played -> play, streak 0, no pin', (() => { const m = windowModel('daily', { now: NOW, daily: null }); return /Play today/.test(m.cta.text) && /0 days/.test(text(m)) && m.pin === null; })());
check('daily: scenario title only for today\'s day', /The polite drainer/.test(text(windowModel('daily', { now: NOW, home: { daily: { day: dayKey(NOW), title: 'The polite drainer' } } })))
  && !/The polite drainer/.test(text(windowModel('daily', { now: NOW, home: { daily: { day: '2026-12-01', title: 'The polite drainer' } } }))));
check('parseDaily: the daily screen\'s v1 record; others -> null', parseDaily(JSON.stringify({ v: 1, last: '2026-12-24', streak: 2, best: {} }))?.streak === 2 && parseDaily(JSON.stringify({ v: 2 })) === null && parseDaily('x') === null);

/* ---------- ledger ---------- */
const burns = { source: 'live', count: 25, totalTokensText: '123', last: { at: '2026-12-20T10:00:00Z' } };
const lg = windowModel('ledger', { now: NOW, burns, release: { version: '9.9.9', url: 'https://www.npmjs.com/package/leeway-mcp/v/9.9.9' } });
check('ledger: count, total, latest, release from the inputs', /Burns on record: 25/.test(text(lg)) && /123 \$LEEWAY/.test(text(lg)) && /20 Dec 2026/.test(text(lg)) && /v9\.9\.9/.test(text(lg)) && lg.link.href.endsWith('/v/9.9.9'));
check('ledger: unavailable burns are not shown as numbers', !/Burns on record/.test(text(windowModel('ledger', { now: NOW, burns: { source: 'unavailable', count: null }, release: { version: '1.0.0' } }))));
check('ledger: both unavailable -> no signal', windowModel('ledger', { now: NOW, burns: { source: 'unavailable', count: null }, release: { version: null } }).state === 'error');

/* ---------- formatters ---------- */
check('ago / left', ago(NOW - 30_000, NOW) === 'just now' && ago(NOW - 3 * D, NOW) === '3 days ago' && left(0) === 'now' && left(59_000) === 'under a minute' && left(2 * D + 4 * H) === '2 d 4 h');

/* ---------- tiers and the governor ---------- */
check('tier: reduced motion -> still', pickTier({ reduced: true, webgl: true }) === 'still');
check('tier: no WebGL -> 2d', pickTier({ webgl: false }) === '2d');
check('tier: save-data, < 2 GB, 2 cores -> 2d', pickTier({ webgl: true, saveData: true }) === '2d' && pickTier({ webgl: true, memory: 1 }) === '2d' && pickTier({ webgl: true, cores: 2 }) === '2d');
check('tier: a capable phone -> 3d; force wins', pickTier({ webgl: true, memory: 4, cores: 8 }) === '3d' && pickTier({ webgl: false, force: '3d' }) === '3d');
check('start level: phones cap at 1.5, desktops at 2', QUALITY[startLevel(3, { phone: true })] === 1.5 && QUALITY[startLevel(2, { phone: false })] === 2 && QUALITY[startLevel(1)] === 1);
{
  let s = { level: 3 }; let r;
  r = govern(s, 30); check('governor: a slow window steps down', r.action === 'down' && r.state.level === 2); s = r.state;
  r = govern(s, 20); check('governor: a fine window holds', r.action === null && r.state.level === 2); s = r.state;
  r = govern(govern(govern(s, 12).state, 12).state, 12); check('governor: three fast windows step up', r.action === 'up' && r.state.level === 3); s = r.state;
  for (let i = 0; i < 9; i++) s = govern(s, 12).state;
  check('governor: at most two steps up per mount (no see-saw)', s.ups <= 2);
  let z = { level: 0 }; r = govern(z, 40); check('governor: slow at the lowest step waits once', r.action === null); r = govern(r.state, 40);
  check('governor: then falls back to 2D', r.action === 'to2d');
  check('governor: junk sample does nothing', govern({ level: 2 }, NaN).action === null);
}

/* ---------- the simulation ---------- */
{
  const sim = createSim({ n: 10, seed: 42 });
  let evs = [];
  let minR = Infinity;
  for (let i = 0; i < 60 * 120; i++) { evs = evs.concat(sim.step(1 / 60)); for (const s of sim.ships) minR = Math.min(minR, Math.hypot(s.x, s.z)); }
  check(`sim: ships pass lighthouses (${evs.length} checks in 2 simulated minutes)`, evs.length > 20);
  check('sim: some blocked, most allowed', evs.some((e) => !e.ok) && evs.filter((e) => e.ok).length > evs.length * 0.6);
  check('sim: counters count exactly what it showed', sim.stats.checks === evs.length && sim.stats.blocked === evs.filter((e) => !e.ok).length && sim.stats.ships === 10);
  check(`sim: no ship sails onto the island (closest ${minR.toFixed(2)})`, minR >= 10.39);
  check('sim: every event names a lighthouse; blocked ones a reason', evs.every((e) => LIGHTHOUSES[e.lh] && (e.ok || typeof e.reason === 'string')));
  const a = createSim({ seed: 9 }), b = createSim({ seed: 9 });
  for (let i = 0; i < 500; i++) { a.step(0.02); b.step(0.02); }
  check('sim: seeded = repeatable', JSON.stringify(a.ships.map((s) => [s.x.toFixed(5), s.z.toFixed(5)])) === JSON.stringify(b.ships.map((s) => [s.x.toFixed(5), s.z.toFixed(5)])));
  check('sim: a huge dt is clamped', (() => { const c = createSim({ seed: 1 }); const x0 = c.ships[0].x; c.step(1000); return Math.abs(c.ships[0].x - x0) < 1; })());
}

/* ---------- data: fallbacks, 404, gates ---------- */
const memStore = (o = {}) => ({ m: new Map(Object.entries(o)), getItem(k) { return this.m.has(k) ? this.m.get(k) : null; } });
{
  const calls = [];
  const api = async (p) => { calls.push(p); if (p === 'home') throw Object.assign(new Error('nf'), { status: 404, code: 'not_found' }); if (p === 'crew/me') return { now: NOW, open: true, pass: { state: 'active' }, counts: { watchesActive: 1 } }; if (p === 'crew/alerts') return { items: [{ created: NOW - H }] }; throw new Error('?'); };
  const d = createIslandData({ api, inTelegram: true, now: () => NOW, session: memStore({ 'lw:check:history': JSON.stringify(JSON.stringify(hist)) }), local: memStore(), idb: null, getBurns: async () => burns, getRelease: async () => ({ version: '1.2.3' }) });
  await d.refresh();
  check('data: home 404 -> crew/me and crew/alerts', calls.join() === 'home,crew/me,crew/alerts');
  check('data: home 404 is not an error', !('home' in d.state.err));
  check('data: crew, watch, check, ledger filled', d.state.me?.pass?.state === 'active' && d.state.alerts.length === 1 && d.state.check.length === 2 && d.state.burns.count === 25 && d.state.release.version === '1.2.3');
  const ms = windowModels(d.state);
  check('data -> windows: every window has a state', ms.every((m) => m && ['live', 'empty', 'gate', 'loading', 'error'].includes(m.state)));
}
{
  const calls = [];
  const api = async (p) => { calls.push(p); return { now: NOW, crew: { state: 'active' }, watch: { alerts7d: 1, watchesActive: 1 }, console: { mailboxes: 2 } }; };
  const d = createIslandData({ api, inTelegram: true, now: () => NOW, session: memStore(), local: memStore() });
  await d.refresh();
  check('data: home feed with crew and watch -> no fallback calls', calls.join() === 'home');
  check('data: home console.mailboxes used when this device cannot count', d.state.console.pairings === 2);
}
{
  const calls = [];
  const d = createIslandData({ api: async (p) => { calls.push(p); return {}; }, inTelegram: false, now: () => NOW, session: memStore(), local: memStore() });
  await d.refresh();
  check('data: outside Telegram no API call at all', calls.length === 0);
}
{
  const d = createIslandData({ api: async (p) => { if (p === 'home') throw Object.assign(new Error('x'), { status: 500, code: 'http_500' }); throw Object.assign(new Error('x'), { code: 'network' }); }, inTelegram: true, now: () => NOW, session: memStore(), local: memStore() });
  await d.refresh();
  check('data: server errors are recorded per source', 'home' in d.state.err && 'me' in d.state.err && 'alerts' in d.state.err);
  check('data -> windows: crew/watch show no signal', windowModel('crew', d.state).state === 'error' && windowModel('watch', d.state).state === 'error');
}
check('check window: a second way in to Allowance Guard (#/guard)', windowModel('check', { inTelegram: true, now: NOW, check: [] }).alt?.nav === 'guard' && windowModel('check', { inTelegram: true, now: NOW, check: [{ verdict: 'ok', title: 'x', at: NOW }] }).alt?.nav === 'guard');

/* ---------- hero mode: the Home feed (screens/home/feed.js, SCHEMA.md layer 2) ---------- */
{
  const link = { route: '#/x', startapp: 'x' };
  const feed = {
    v: 1, at: NOW, signedIn: true, attention: null,
    console: { state: 'ok', link, paired: 1, online: true, lastStateAt: NOW - 60_000, stopQueued: false, pending: 2 },
    alerts: { state: 'ok', link, keepDays: 7, count: 3, latest: [{ created: NOW - 2 * H }], watches: 2, watchesActive: 2 },
    crew: { state: 'ok', link, pass: 'grace', preview: false, open: true, launched: true, granted: false, countdownMs: null, activeAt: null, graceEnds: NOW + 5 * H },
    check: { state: 'empty', link, last: null, count: 0 },
    daily: { state: 'ok', link, day: '2026-12-24', number: 1, scenario: { id: 's', title: 'The drained vault' }, you: { rank: 2, players: 9, points: 40 } },
    burns: { state: 'ok', link, source: 'live', count: 25, totalTokensText: '1,000', last: { at: '2026-12-20' } },
    release: { state: 'ok', link, version: '1.9.0', url: 'https://www.npmjs.com/package/leeway-mcp' },
  };
  const m = fromHomeFeed(feed);
  check('feed adapter: crew, watch, daily and console in the windows\' shape', m.home.crew.state === 'grace' && m.home.crew.graceEnds === NOW + 5 * H && m.home.watch.alerts7d === 3 && m.home.watch.lastAlertAt === NOW - 2 * H && m.home.daily.title === 'The drained vault' && m.home.daily.players === 9 && m.console.pairings === 1 && m.console.summary.pending === 2);
  const calls = [];
  const d = createIslandData({ api: async (p) => { calls.push(p); return {}; }, inTelegram: false, now: () => NOW, session: memStore({ 'lw:console:summary': JSON.stringify({ at: NOW, pending: 7 }) }), local: memStore(), feed: () => feed, getBurns: async () => { calls.push('burns'); return null; } });
  await d.refresh();
  check('hero: no request of its own when the feed is in (no home, no crew, no burns)', calls.length === 0, calls.join());
  check('hero: signed in from the feed (not the gate)', d.state.inTelegram === true && windowModel('crew', d.state).state === 'live');
  check('hero: the Console lighthouse shows the feed\'s pending count, not the session copy', windowModel('console', d.state).rows.some((r) => r.v === '2 approvals'));
  check('hero: grace countdown, 3 alerts, scenario title, release from the feed', /Grace/.test(text(windowModel('crew', d.state))) && windowModel('watch', d.state).pin === '3' && /drained vault/.test(text(windowModel('daily', d.state))) && windowModel('ledger', d.state).pin === 'v1.9.0');
  const stale = { ...feed, console: { ...feed.console, pending: null } };
  await d.useFeed(stale);
  check('hero: no fresh summary -> pairing count and "Open the Console", no guessed count', (() => { const w = windowModel('console', d.state); return w.rows.length === 1 && /1 machine/.test(w.rows[0].v) && w.cta.text === 'Open the Console'; })());
  const broken = { ...feed, crew: { state: 'error' }, alerts: { state: 'error' } };
  const calls2 = [];
  const d2 = createIslandData({ api: async (p) => { calls2.push(p); if (p === 'crew/me') return { now: NOW, open: true, pass: { state: 'active' } }; return { items: [] }; }, inTelegram: true, now: () => NOW, session: memStore(), local: memStore(), feed: () => broken });
  await d2.refresh();
  check('hero: a section the feed could not read -> the crew routes (fallback), nothing else', calls2.sort().join() === 'crew/alerts,crew/me' && windowModel('crew', d2.state).state === 'live', calls2.join());
  const out2 = createIslandData({ api: async (p) => { calls2.push(p); return {}; }, inTelegram: true, now: () => NOW, session: memStore(), local: memStore(), feed: () => ({ ...feed, signedIn: false, crew: { state: 'signed-out' }, alerts: { state: 'signed-out' }, console: { state: 'signed-out' } }) });
  const n0 = calls2.length; await out2.refresh();
  check('hero: a signed-out feed -> the gates, no API call', calls2.length === n0 && windowModel('console', out2.state).state === 'gate');
}
{
  // a fake IndexedDB: the Console's database is opened only when it exists
  const opened = [];
  const fake = (names, count) => ({
    databases: async () => names.map((name) => ({ name, version: 1 })),
    open(name, v) { opened.push([name, v]); const req = {}; setTimeout(() => { req.result = { objectStoreNames: { contains: () => true }, transaction: () => ({ objectStore: () => ({ count() { const c = {}; setTimeout(() => { c.result = count; c.onsuccess(); }); return c; } }) }), close() {} }; req.onsuccess(); }); return req; },
  });
  check('console pairings: no database -> 0, and it is not created', (await consolePairings(fake([], 0))) === 0 && opened.length === 0);
  check('console pairings: counts records, opens without a version', (await consolePairings(fake(['leeway-console'], 3))) === 3 && opened[0][1] === undefined);
  check('console pairings: no databases() -> unknown (null), never opened', (await consolePairings({ open() { throw new Error('must not open'); } })) === null);
}

/* ---------- the simulated ticker: agent spend, not token trading ---------- */
check('ticker samples are agent spend (API calls, merchants), no token swaps or meme tickers', ACTIONS.length >= 6 && ACTIONS.every((x) => !/swap|PEPE|DOGE|SHIB|→|\bETH\b|bridge/i.test(x.a)) && ACTIONS.filter((x) => /x402|API|merchant/.test(x.a)).length >= 4);
check('block reasons in plain words', BLOCK_REASON.every((r) => !/honeypot|risk score|policy:/i.test(r)));
check('the label says it is simulated', /simulated/i.test(SIM_LABEL));
check('ticker line: allowed / blocked with a reason, no lighthouse jargon', tickerLine({ ship: 'agent#101', act: ACTIONS[0].a, ok: true }) === `agent#101 · ${ACTIONS[0].a} · allowed` && tickerLine({ ship: 'agent#7', act: 'x', ok: false, reason: 'above the daily limit' }).endsWith('blocked: above the daily limit'));

/* ---------- copy rules over the shipped files ---------- */
{
  const files = fs.readdirSync(path.resolve(here, '..')).filter((f) => /\.(js|css)$/.test(f));
  const all = files.map((f) => fs.readFileSync(path.resolve(here, '..', f), 'utf8')).join('\n');
  const strings = (all.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:\\'"`])\/\/[^\n]*/g, '$1').match(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g) || []).join('\n');
  check('copy: no "partner", price, yield or earn talk', !/\bpartner|\bprices?\b|\byield|\bearn(s|ing)?\b|\bROI\b|\bprofit/i.test(strings));
  check('copy: no "safe", "audited", "independent", "anonymous"', !/\b(safe|audited|independent|anonymous|unhackable|rug-proof)\b/i.test(strings));
  check('copy: no hardcoded leeway-mcp version', !/\bv?\d+\.\d+\.\d+\b/.test(strings.split('\n').filter((x) => !/^.M[\d .-]/.test(x)).join('\n')));
  check('copy: no third-party host', [...all.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].every((m) => ['t.me', 'www.w3.org'].includes(m[1])));
  check('no innerHTML anywhere', !/innerHTML|outerHTML|insertAdjacentHTML/.test(all));
  check('CSS: every rule scoped under .scr-island', (() => { const css = fs.readFileSync(path.resolve(here, '../island.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''); const sels = [...css.matchAll(/(^|})\s*([^{}@]+)\{/g)].map((m) => m[2].trim()).filter((s) => s && !/^(from|to|\d+%)/.test(s)); return sels.every((s) => s.split(',').every((x) => x.trim().startsWith('.scr-island'))); })());
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
