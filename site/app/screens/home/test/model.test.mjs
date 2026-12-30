// Home feed: node tests of feed.js (loadHome: every section, signed in and out, failures) and model.js (the cards),
// plus the screen meta against the shell's registry rules. No network, no DOM.
// Run: node site/app/screens/home/test/model.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CONSOLE_SUMMARY_MS, attentionOf, checkRef, dailyNumber, loadHome, readCheckHistory, readConsoleSummary, readDailyRecord, streakNow } from '../feed.js';
import { ago, attentionLine, cardsOf, focusOf, homeCards, isTokenUser, kindLabel, leadCard, left, passDeadline, passWord } from '../model.js';
import { meta } from '../index.js';
import { meets, NEEDS_CONSOLE, CONSOLE_SINCE, DIGEST_SINCE, PASSPORT_SINCE, TEMPLATES_SINCE, SINCE_ON_NPM, NEEDS_DIGEST, NEEDS_PASSPORT, CONSOLE_PAIR_NOTE } from '../../../core/versions.js';
import { releaseCard } from '../model.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../../..');
let failed = 0; let passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const NOW = Date.parse('2027-01-10T12:00:00Z');
const H = 3600_000;
const mem = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), get length() { return m.size; }, key: (i) => [...m.keys()][i] ?? null }; };
const BURNS = { source: 'live', count: 3, totalTokensText: '1,200,000', pctText: '0.12%', last: { n: 3, amount: 500000, at: '2027-01-09T10:00:00Z', url: 'u3' }, list: [{ n: 3, amount: 500000, at: '2027-01-09T10:00:00Z', url: 'u3' }, { n: 2, amount: 400000, at: '2027-01-05T10:00:00Z', url: 'u2' }, { n: 1, amount: 300000, at: '2027-01-01T10:00:00Z', url: 'u1' }] };
const data = (b = BURNS, r = { source: 'live', version: '1.9.0', url: 'npm/v/1.9.0' }) => ({ getBurns: async () => b, getRelease: async () => r });
const API = {
  ok: true, v: 1, now: NOW,
  crew: { state: 'ok', pass: 'pending', preview: false, open: true, launched: true, granted: false, countdownMs: 5 * H, activeAt: null, graceEnds: null, backAt: null, progress: { current: 120, windowMin: 100 }, wallets: 1, watches: 2, watchesActive: 2, agentAlerts: { on: true, connected: false } },
  alerts: { state: 'ok', keepDays: 7, count: 2, latest: [{ ref: '0123456789abcdef', kind: 'approval', chainName: 'Base', wallet: '0x12Ab…cDeF', summary: 's', created: NOW - 2 * H, tx: null }, { ref: 'fedcba9876543210', kind: 'large_outflow', chainName: 'Base', wallet: '0x12Ab…cDeF', summary: 's2', created: NOW - 50 * H, tx: null }] },
  console: { state: 'ok', paired: 1, online: true, lastStateAt: NOW - 60_000, stopQueued: false },
  daily: { state: 'ok', day: '2027-01-10', number: 18, scenario: { id: 'x', title: 'The $25 day' }, endsAt: Date.parse('2027-01-11T00:00:00Z'), you: null },
};
const ctxOf = ({ api = API, inTelegram = true, throwCode = null } = {}) => ({ tg: { inTelegram }, api: async (p) => { if (throwCode) throw Object.assign(new Error(throwCode), { code: throwCode }); if (p !== 'home') throw new Error(p); return structuredClone(api); } });

/* loadHome: signed in */
{
  const local = mem({ 'leeway.daily.v1': JSON.stringify({ v: 1, last: '2027-01-09', streak: 4, longest: 4, best: { '2027-01-09': { points: 30, outUsd: 25 } }, played: 4 }) });
  const session = mem({ 'lw:check:history': JSON.stringify(JSON.stringify([{ input: '0xabc', verdict: 'stop', title: '0xabc…', at: NOW - H }, { input: 'https://x', verdict: 'ok', title: 'x', at: NOW - 2 * H }])) });
  const f = await loadHome(ctxOf(), { data: data(), storage: { local, session }, now: () => NOW });
  check('signed in: v 1, signedIn, at = the server clock', f.v === 1 && f.signedIn === true && f.at === NOW);
  check('every section of SCHEMA.md is there with a state and a link', ['console', 'alerts', 'crew', 'check', 'daily', 'burns', 'release'].every((k) => typeof f[k].state === 'string' && typeof f[k].link.route === 'string' && typeof f[k].link.startapp === 'string'));
  check('crew: the API values, untouched', f.crew.pass === 'pending' && f.crew.countdownMs === 5 * H && f.crew.progress.windowMin === 100 && f.crew.wallets === 1);
  check('alerts: count, at most 3 latest, each linking to #/home/a/<ref>; watches from the crew section', f.alerts.count === 2 && f.alerts.latest[0].link.route === '#/home/a/0123456789abcdef' && f.alerts.latest[0].link.startapp === 'home__a__0123456789abcdef' && f.alerts.watchesActive === 2);
  check('console: metadata; pending null until the console screen publishes a summary', f.console.paired === 1 && f.console.online === true && f.console.pending === null);
  check('daily: number and scenario from the server, streak and best from this device (yesterday counts)', f.daily.number === 18 && f.daily.scenario.title === 'The $25 day' && f.daily.streak === 4 && f.daily.playedToday === false && f.daily.best === null);
  check('check: the last check from the check screen\'s store (double-encoded JSON read too), ref = FNV of the input', f.check.state === 'ok' && f.check.last.verdict === 'stop' && f.check.count === 2 && f.check.last.ref === checkRef('0xabc') && f.check.link.route === `#/home/c/${checkRef('0xabc')}`);
  check('check: the input itself is not in the feed', !JSON.stringify(f.check).includes('0xabc"') && !('input' in f.check.last));
  check('burns: total, pct, latest 3, live', f.burns.state === 'ok' && f.burns.totalTokensText === '1,200,000' && f.burns.latest.length === 3 && f.burns.latest[0].n === 3);
  check('release: the homepage badge version', f.release.state === 'ok' && f.release.version === '1.9.0');
  check('attention: an alert under 24 h old -> alerts', f.attention === 'alerts');
}
/* signed out, failures, off */
{
  const f = await loadHome(ctxOf({ inTelegram: false }), { data: data(), storage: { local: mem(), session: mem() }, now: () => NOW });
  check('outside Telegram: no API call; private sections signed-out; public ones have data', !f.signedIn && f.console.state === 'signed-out' && f.alerts.state === 'signed-out' && f.crew.state === 'signed-out' && f.burns.state === 'ok' && f.release.state === 'ok');
  check('outside Telegram: Daily Break number from the date (#18 on 2027-01-10), no scenario title', f.daily.number === 18 && f.daily.scenario === null && f.daily.number === dailyNumber('2027-01-10'));
  check('outside Telegram, nothing played: attention -> daily', f.attention === 'daily');
  const e = await loadHome(ctxOf({ throwCode: 'network' }), { data: data(), storage: { local: mem(), session: mem() }, now: () => NOW });
  check('signed in but the API failed: private sections error (retry), not signed-out; no old numbers', e.console.state === 'error' && e.alerts.state === 'error' && e.crew.state === 'error' && e.alerts.count === undefined);
  const nt = await loadHome(ctxOf({ throwCode: 'no_telegram' }), { data: data(), storage: { local: mem(), session: mem() }, now: () => NOW });
  check('the shell says no_telegram: signed-out', nt.console.state === 'signed-out');
  const offApi = { ...API, console: { state: 'off' }, daily: { state: 'off' }, alerts: { state: 'empty', keepDays: 7, count: 0, latest: [] } };
  const o = await loadHome(ctxOf({ api: offApi }), { data: data({ source: 'unavailable', count: null }, { source: 'unavailable', version: null, url: 'x' }), storage: { local: mem(), session: mem() }, now: () => NOW });
  check('relay off -> console off; daily off -> daily still shows today from the date', o.console.state === 'off' && o.daily.state === 'ok' && o.daily.number === 18 && o.daily.scenario === null);
  check('empty alerts -> state empty, count 0', o.alerts.state === 'empty' && o.alerts.count === 0 && o.alerts.latest.length === 0);
  check('burn ledger and release badge unavailable -> error, no figures', o.burns.state === 'error' && o.burns.count === undefined && o.release.state === 'error' && o.release.version === null);
  const bad = await loadHome({ tg: { inTelegram: true }, api: async () => ({ ok: true, v: 2 }) }, { data: data(), storage: { local: mem(), session: mem() }, now: () => NOW });
  check('an answer of another schema version is not used', bad.console.state === 'error' && bad.signedIn === false);
  const noData = await loadHome(ctxOf({ inTelegram: false }), { data: { getBurns: async () => { throw new Error('x'); }, getRelease: async () => { throw new Error('y'); } }, storage: { local: mem(), session: mem() }, now: () => NOW });
  check('data getters that throw -> burns/release error, loadHome still resolves', noData.burns.state === 'error' && noData.release.state === 'error');
  const sec = await loadHome(ctxOf({ api: { ...API, alerts: { state: 'ok', keepDays: 7, count: 1, latest: [{ ref: '<img>', kind: 'x', chainName: 'B', wallet: 'w', summary: '<b>', created: NOW, tx: null }] } } }), { data: data(), storage: { local: mem(), session: mem() }, now: () => NOW });
  check('an alert with a malformed ref links to the alerts list, not a made-up route', sec.alerts.latest[0].link.route === '#/crew/alerts');
}
/* the live demo agent: on only when /app-api/demo/health says on:true (screens/console/demo-on.js) */
{
  const { liveDemoOn } = await import('../../console/demo-on.js');
  const asked = [];
  const ctxDemo = (health, { inTelegram = true } = {}) => ({ tg: { inTelegram }, api: async (p, o) => { asked.push(p); if (p === 'home') return structuredClone(API); if (p === 'demo/health') return typeof health === 'function' ? health(o) : health; throw new Error(p); } });
  const opts = () => ({ data: data(), storage: { local: mem(), session: mem() }, now: () => NOW });
  const on = await loadHome(ctxDemo({ ok: true, on: true, off: false, active: 0, max: 4 }), opts());
  check('demo: health on:true -> feed.demo.on (asked through the shell api as demo/health)', on.demo.on === true && asked.includes('demo/health'));
  const off = await loadHome(ctxDemo({ ok: true, on: false }), opts());
  check('demo: health on:false (CREW_DEMO_AGENT_* unset, kill switch, service down) -> off', off.demo.on === false && off.console.state === 'ok');
  const err = await loadHome(ctxDemo(() => { throw Object.assign(new Error('Not found.'), { code: 'not_found', status: 404 }); }), opts());
  check('demo: the health call fails (an older crew service, a 404, the network) -> off, the rest of the feed as before', err.demo.on === false && err.signedIn === true && err.crew.state === 'ok');
  const odd = await loadHome(ctxDemo({ ok: true, on: 'yes' }), opts());
  check('demo: anything but on === true is off', odd.demo.on === false);
  asked.length = 0;
  const out = await loadHome(ctxDemo({ ok: true, on: true }, { inTelegram: false }), opts());
  check('demo: outside Telegram nothing is asked and the demo is off', out.demo.on === false && !asked.includes('demo/health'));
  const t0 = Date.now();
  const slow = await liveDemoOn(async () => new Promise((ok) => setTimeout(() => ok({ on: true }), 500)), { timeoutMs: 40 });
  check('demo-on: no answer in time -> off, without waiting for the call', slow === false && Date.now() - t0 < 400, `${Date.now() - t0} ms`);
  check('demo-on: no api, or an api that throws at once -> off', (await liveDemoOn(null)) === false && (await liveDemoOn(() => { throw new Error('x'); })) === false);
  check('demo-on: on:true in time -> on', (await liveDemoOn(async () => ({ ok: true, on: true }))) === true);
}
/* attention order */
{
  const base = await loadHome(ctxOf(), { data: data(), storage: { local: mem(), session: mem() }, now: () => NOW });
  const f = structuredClone(base);
  f.console.stopQueued = true;
  check('attention: a queued STOP beats an alert', attentionOf(f, NOW) === 'console');
  f.console.stopQueued = false; f.console.pending = 2;
  check('attention: pending approvals (published by the console screen) -> console', attentionOf(f, NOW) === 'console');
  f.console.pending = 0; f.alerts.latest.forEach((a) => { a.created = NOW - 30 * H; });
  f.crew.pass = 'grace';
  check('attention: no fresh alert, pass in grace -> crew', attentionOf(f, NOW) === 'crew');
  f.crew.pass = 'active'; f.daily.playedToday = true;
  check('attention: nothing -> null', attentionOf(f, NOW) === null);
}
/* storage readers */
{
  check('readDailyRecord: broken, foreign or wrong-version values give an empty record', readDailyRecord(mem({ 'leeway.daily.v1': '{x' })).streak === 0 && readDailyRecord(mem({ 'leeway.daily.v1': '{"v":2}' })).last === null && readDailyRecord(null).streak === 0);
  check('streakNow: lapses after a missed day', streakNow({ last: '2027-01-08', streak: 5 }, '2027-01-10') === 0 && streakNow({ last: '2027-01-10', streak: 5 }, '2027-01-10') === 5);
  check('readCheckHistory: drops rows with unknown verdicts or no time', readCheckHistory(mem({ 'lw:check:history': JSON.stringify([{ input: 'a', verdict: 'hack', at: 1 }, { input: 'b', verdict: 'ok' }, { input: 'c', verdict: 'ok', at: 2 }]) })).length === 1);
  check('readConsoleSummary: trusted for 10 minutes, not 11', CONSOLE_SUMMARY_MS === 600_000 && readConsoleSummary(mem({ 'lw:console:summary': JSON.stringify({ pending: 2, at: NOW - 9 * 60_000 }) }), NOW) === 2 && readConsoleSummary(mem({ 'lw:console:summary': JSON.stringify({ pending: 2, at: NOW - 11 * 60_000 }) }), NOW) === null && readConsoleSummary(mem({ 'lw:console:summary': JSON.stringify({ pending: 2, at: NOW + 60_000 }) }), NOW) === null);
  check('readConsoleSummary: a fresh { pending, at } only; old, huge or odd values -> null', readConsoleSummary(mem({ 'lw:console:summary': JSON.stringify({ pending: 3, at: NOW - 1000 }) }), NOW) === 3
    && readConsoleSummary(mem({ 'lw:console:summary': JSON.stringify({ pending: 3, at: NOW - 3600_000 }) }), NOW) === null && readConsoleSummary(mem({ 'lw:console:summary': JSON.stringify({ pending: 1e9, at: NOW }) }), NOW) === null && readConsoleSummary(mem(), NOW) === null);
  const dailyModel = path.join(repo, 'site/app/screens/daily/model.js');
  if (fs.existsSync(dailyModel)) {
    const M = await import(pathToFileURL(dailyModel).href);
    const days = ['2026-12-24', '2026-12-31', '2027-01-10', '2027-03-01'];
    check('dailyNumber agrees with the daily screen\'s model', days.every((d) => dailyNumber(d) === M.dailyNumber(d)));
    const rec = { v: 1, last: '2027-01-09', streak: 3, longest: 3, best: { '2027-01-09': { points: 5, outUsd: 1, moves: 2, perfect: false } }, played: 3 };
    const st = mem({ 'leeway.daily.v1': JSON.stringify(rec) });
    check('readDailyRecord + streakNow agree with the daily screen\'s loadRecord + streakNow', streakNow(readDailyRecord(st), '2027-01-10') === M.streakNow(M.loadRecord(st), '2027-01-10'));
  } else console.log('· daily screen not in this tree: its cross-checks run after the merge');
  const checkModel = path.join(repo, 'site/app/screens/check/model.js');
  if (fs.existsSync(checkModel)) {
    const C = await import(pathToFileURL(checkModel).href);
    const { VERDICT } = await import('../model.js');
    check('verdict words agree with the check screen (OK / Careful / Stop)', ['ok', 'careful', 'stop'].every((v) => C.verdictWords(v).stamp === VERDICT[v].word));
  }
}
/* model: the cards */
{
  const local = mem({ 'leeway.daily.v1': JSON.stringify({ v: 1, last: '2027-01-10', streak: 2, longest: 2, best: { '2027-01-10': { points: 40, outUsd: 12.5 } }, played: 2 }) });
  const f = await loadHome(ctxOf(), { data: data(), storage: { local, session: mem() }, now: () => NOW });
  const cards = cardsOf(f, NOW);
  check('eight cards in order (a paired Leeway, no health facts yet: no setup card): console, alerts, crew, daily, check, allowances, burns, release', cards.map((c) => c.id).join() === 'console,alerts,crew,daily,check,allowances,burns,release', cards.map((c) => c.id).join());
  {
    // Setup and Health (screens/setup, screens/health): the health score once the Owner Console reported; before that,
    // with nothing paired, the way in to the setup wizard
    const con = { kind: 'state', at: NOW - 60_000, seen: NOW, machine: 'laptop', stop: null, ledger: { ok: true, entries: 12 }, trust: { label: 'pinned', probation: false }, today: { daily_limit_usd: 50, per_tx_limit_usd: 25, spent_usd: 3 } };
    const fh = await loadHome(ctxOf(), { data: data(), storage: { local: mem(), session: mem({ 'lw:health:console': JSON.stringify(con) }) }, now: () => NOW });
    const hc = cardsOf(fh, NOW).find((c) => c.id === 'health');
    check('health card: when the Owner Console reported, a score from those facts, into #/health', fh.health.state === 'ok' && hc && hc.cta.route === '#/health' && /laptop/.test(hc.sub) && cardsOf(fh, NOW)[1].id === 'health' && !cardsOf(fh, NOW).some((c) => c.id === 'setup'), JSON.stringify(hc));
    const old = await loadHome(ctxOf(), { data: data(), storage: { local: mem(), session: mem({ 'lw:health:console': JSON.stringify({ ...con, at: NOW - 25 * H }) }) }, now: () => NOW });
    check('health card: facts older than a day are not shown', old.health.state === 'none' && !cardsOf(old, NOW).some((c) => c.id === 'health'));
    const so = await loadHome(ctxOf({ inTelegram: false }), { data: data(), storage: { local: mem(), session: mem() }, now: () => NOW });
    const sc = cardsOf(so, NOW).find((c) => c.id === 'setup');
    check('setup card: nothing paired (here signed out), "Connect your agent" into #/setup, second', sc && sc.title === 'Connect your agent' && sc.cta.route === '#/setup' && cardsOf(so, NOW)[1].id === 'setup');
  }
  check('allowances card: "Allowances" (never "Approvals"), into #/guard, no figure', (() => { const a = cards.find((c) => c.id === 'allowances'); return a.cta.route === '#/guard' && a.value === null && !a.muted && a.kicker === 'Allowances' && !/approval/i.test(JSON.stringify(a)); })());
  {
    // Home's order (polish wave): paired = the Console summary on top, then the rest; Daily once; burns last
    const H2 = homeCards(f, NOW);
    check('home order, paired: the Console summary first (above the island), no product card', !H2.lead && H2.top?.id === 'console' && !H2.cards.some((c) => c.id === 'console'));
    check('home order, paired: Daily Break once, the burns card last', H2.cards.filter((c) => c.id === 'daily').length === 1 && H2.cards[H2.cards.length - 1].id === 'burns', H2.cards.map((c) => c.id).join());
    const so = await loadHome(ctxOf({ inTelegram: false }), { data: data(), storage: { local: mem(), session: mem() }, now: () => NOW });
    const H3 = homeCards(so, NOW);
    check('home order, nothing paired: the product card leads, no Console card, no "Open in Telegram" alerts or pass cards', H3.lead && H3.top === null && !H3.cards.some((c) => ['console', 'alerts', 'crew', 'setup'].includes(c.id)), H3.cards.map((c) => c.id).join());
    check('home order, nothing paired: check first, Daily once near the end, no burns card (a buyer\'s Home is not token-first)', H3.cards[0].id === 'check' && H3.cards.filter((c) => c.id === 'daily').length === 1 && !H3.cards.some((c) => c.id === 'burns'), H3.cards.map((c) => c.id).join());
    {
      // review 18ba F5: in Telegram, no Crew Pass card and no burns card for someone who does not use the token
      const tg = (crew) => homeCards({ ...f, crew: { ...f.crew, ...crew } }, NOW).cards.map((c) => c.id);
      const none = tg({ pass: 'none', wallets: 0, granted: false });
      check('Telegram, no linked wallet and no pass: neither the Crew Pass card nor the burns card', !none.includes('crew') && !none.includes('burns'), none.join());
      const pre = tg({ pass: 'none', wallets: 0, granted: false, preview: true });
      check('Telegram, pass launching soon, nothing linked: no crew or burns card either', !pre.includes('crew') && !pre.includes('burns'), pre.join());
      check('token users keep both: a linked wallet, a pass, a grant', ['crew', 'burns'].every((id) => tg({ pass: 'none', wallets: 1 }).includes(id) && tg({ pass: 'active', wallets: 0 }).includes(id) && tg({ pass: 'none', wallets: 0, granted: true }).includes(id)));
      check('isTokenUser: only an ok crew section with a wallet, pass or grant', !isTokenUser(null) && !isTokenUser({ state: 'signed-out' }) && !isTokenUser({ state: 'ok', pass: 'none', wallets: 0 }) && isTokenUser({ state: 'ok', pass: 'grace' }));
    }
    check('attention line: never Daily Break (it is its card), only alerts or the pass', attentionLine({ ...so, attention: 'daily' }, NOW) === null && attentionLine(f, NOW)?.cta.route === '#/home/a/0123456789abcdef');
    const S = await import('../../console/sample.js');
    const Lt = leadCard(S.HELD_SAMPLE, S.heldReason(), { inTelegram: true, liveDemo: true }), Lo = leadCard(S.HELD_SAMPLE, S.heldReason(), { inTelegram: false });
    const Loff = leadCard(S.HELD_SAMPLE, S.heldReason(), { inTelegram: true, liveDemo: false }), Ldef = leadCard(S.HELD_SAMPLE, S.heldReason(), { inTelegram: true });
    const Lout = leadCard(S.HELD_SAMPLE, S.heldReason(), { inTelegram: false, liveDemo: true });
    check('product card: "An agent asked to pay $12. Leeway held it." with the preview\'s own reason', Lt.title === 'An agent asked to pay $12. Leeway held it.' && Lt.reason === 'Held: $12.00 is above the per-payment limit of $10.00.', `${Lt.title} / ${Lt.reason}`);
    check('product card: "Try it now" / "No install" (the Console\'s name for it too) is the live demo in Telegram while it is on, the offline preview outside; "Install in 2 min" is Setup', Lt.primary.text === 'Try it now' && Lt.primary.sub === 'No install' && Lo.primary.text === 'Try it now' && Lt.primary.route === '#/console/live-demo' && Lo.primary.route === '#/console/demo' && Lt.secondary.text === 'Install in 2 min' && Lt.secondary.route === '#/setup');
    check('product card: in Telegram with the live demo off (or not known) "Try it now" opens the offline preview; outside Telegram it does even when the demo is on', Loff.primary.route === '#/console/demo' && Ldef.primary.route === '#/console/demo' && Lout.primary.route === '#/console/demo' && Loff.primary.text === 'Try it now' && Loff.primary.sub === 'No install');
    // the figures are what leeway-mcp's own engine does: a $12 x402 payment under a $10 per-payment limit is held
    const W = await import('../../../engine/world.js');
    const w = W.createWorld({ env: { LEEWAY_PER_TX_LIMIT_USD: String(S.HELD_SAMPLE.per_payment_limit_usd), LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_REQUIRE_APPROVAL: 'false' }, now: Date.UTC(2026, 11, 25, 9), seed: 'home-lead', setup: {} });
    const r = w.pay({ kind: 'x402', to: S.HELD_SAMPLE.counterparty, usd: S.HELD_SAMPLE.value_usd });
    check('product card: the engine holds that payment for the owner, for the per-payment limit', r.status === 'pending_approval' && r.reasons.some((x) => x === `above per-transaction limit of $${S.HELD_SAMPLE.per_payment_limit_usd}`), JSON.stringify(r).slice(0, 300));
  }
  const by = Object.fromEntries(cards.map((c) => [c.id, c]));
  check('alerts card: the count and one row per latest alert, each to its alert page', by.alerts.value === '2' && by.alerts.rows.length === 2 && by.alerts.rows[0].route === '#/home/a/0123456789abcdef' && by.alerts.rows[0].title === 'New approval');
  check('crew card: "Counting down" and a countdown to active from the server clock', by.crew.badge.text === 'Counting down' && by.crew.countdown.until === NOW + 5 * H && by.crew.meter.pct === 100);
  check('daily card: streak and today\'s best from this device', by.daily.value === '2' && /\$12\.50 out, 40 points/.test(by.daily.sub));
  check('burns card: the ledger total, three rows with explorer links', by.burns.value === '1,200,000' && by.burns.rows.length === 3 && by.burns.rows[0].href === 'u3');
  check('release card: v1.9.0 with the npm link', by.release.value === 'v1.9.0' && by.release.cta.href === 'npm/v/1.9.0');
  check('console card online, no pending count invented', by.console.badge.text === 'Online' && by.console.value === null);
  const out = await loadHome(ctxOf({ inTelegram: false }), { data: data(), storage: { local: mem(), session: mem() }, now: () => NOW });
  const oc = cardsOf(out, NOW);
  check('signed out: console, alerts and crew cards say how to see them (Open in Telegram), no figures', oc.filter((c) => ['console', 'alerts', 'crew'].includes(c.id)).every((c) => c.muted && c.value === null && c.cta.text === 'Open in Telegram'));
  const copy = JSON.stringify([cards, oc, focusOf(f, NOW), focusOf(out, NOW)]);
  check('copy rules: no "partner", price, yield, earn or hold-to-earn wording', !/partner|price|yield|\bearn|hold.to.earn|apy|profit/i.test(copy), copy.match(/partner|price|yield|earn|apy|profit/i)?.[0]);
  check('focus: the fresh alert, with its route', focusOf(f, NOW).cta.route === '#/home/a/0123456789abcdef');
  check('passWord / passDeadline: grace and paused have their deadlines', passWord({ pass: 'grace' }).word === 'Grace' && passDeadline({ pass: 'grace', graceEnds: 9 }, 0).until === 9 && passDeadline({ pass: 'active' }, 0) === null && passWord({ pass: 'x', preview: true }).word === 'Coming soon');
  check('ago / left / kindLabel', ago(NOW - 90_000, NOW) === '1 min ago' && ago(NOW - 30 * H, NOW) === 'yesterday' && left(3_723_000) === '1:02:03' && left(-1) === '0:00:00' && kindLabel('blocklist') === 'Flagged spender' && kindLabel('constructor') === 'Constructor');
}
/* model: the Agent Passport card (only when one is kept on this device) */
{
  const FP = 'AB'.repeat(32);
  const kept = (over = {}) => mem({ 'leeway.passport.v1': JSON.stringify({ v: 1, mine: { token: 'lp1_x', id: 'lp_0123456789abcdef', label: 'Research \u202ebot', agent: 'default', expires_at: new Date(NOW + 3 * 86_400_000).toISOString().replace('.000Z', 'Z'), fingerprint: FP, saved_at: NOW, ...over }, pins: [] }) });
  const f = await loadHome(ctxOf(), { data: data(), storage: { local: kept(), session: mem() }, now: () => NOW });
  const cards = cardsOf(f, NOW);
  const pc = cards.find((c) => c.id === 'passport');
  check('passport: a kept passport adds its card after the console card, to #/passport', cards.map((c) => c.id).slice(0, 2).join() === 'console,passport' && pc.cta.route === '#/passport');
  check('passport card: the label (bidi stripped), the short owner key, a countdown to the expiry, "Kept here"', pc.title === 'Research bot' && /Owner key AB:AB:AB:AB\u2026AB:AB/.test(pc.sub) && pc.countdown.until === f.passport.expiresAt && pc.badge.text === 'Kept here');
  const old = cardsOf(await loadHome(ctxOf(), { data: data(), storage: { local: kept({ expires_at: new Date(NOW - 1000).toISOString().replace(/\.\d{3}Z$/, 'Z') }), session: mem() }, now: () => NOW }), NOW).find((c) => c.id === 'passport');
  check('passport card: expired says so, no countdown', old.badge.text === 'Expired' && old.countdown === null && old.tone === 'hold');
  const bad = await loadHome(ctxOf(), { data: data(), storage: { local: kept({ fingerprint: 'nope' }), session: mem() }, now: () => NOW });
  check('passport: a malformed record shows no card', !cardsOf(bad, NOW).some((c) => c.id === 'passport') && bad.passport.state === 'empty');
}
/* meta against the shell's registry rules (shell/registry.js, shell/icons.js) */
{
  check('meta: id home, order 0, a tab, no needs (works logged out)', meta.id === 'home' && meta.order === 0 && meta.tab === true && Array.isArray(meta.needs) && meta.needs.length === 0);
  check('meta.iconPaths: at most 8 paths of path data, 600 characters each (PATH_D)', Array.isArray(meta.iconPaths) && meta.iconPaths.length <= 8 && meta.iconPaths.every((d) => /^[MmLlHhVvCcSsQqTtAaZz0-9 ,.+-]{1,600}$/.test(d)));
  const reg = path.join(repo, 'site/app/shell/registry.js');
  if (fs.existsSync(reg)) {
    const R = await import(pathToFileURL(reg).href);
    check('the shell registry accepts the screen', R.invalidScreen({ meta, mount: () => {} }) === '');
  }
}
/* css is scoped */
{
  const css = fs.readFileSync(path.join(here, '../home.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const sels = [...css.replace(/@keyframes[^{]+\{(?:[^{}]*\{[^}]*\})*[^}]*\}/g, '').matchAll(/([^{}@]+)\{/g)].map((m) => m[1].trim()).filter((s) => s && !/^(from|to|\d+%)$/.test(s));
  const bad = sels.flatMap((s) => s.split(',').map((x) => x.trim())).filter((x) => x && !/^(\.in-telegram )?\.scr-home\b/.test(x) && !/^media /.test(x));
  check('home.css: every rule is scoped under .scr-home', bad.length === 0, bad.slice(0, 3).join(' | '));
  const js = ['index.js', 'dom.js', 'model.js', 'feed.js', 'deeplink.js'].map((f) => fs.readFileSync(path.join(here, '..', f), 'utf8')).join('\n');
  check('no innerHTML, no inline style attributes, no eval in the screen\'s files', !/innerHTML|outerHTML|insertAdjacentHTML|\beval\(|new Function|setAttribute\(['"]style/.test(js));
}

// review 18ba F1: the Console, the digest and the passport ship with leeway-mcp 1.14 (built as 1.10); a release before it is never presented as enough for pairing
{
  check('versions: 1.14 is what the Console, the digest, the passport and the agent templates need', CONSOLE_SINCE === '1.14' && DIGEST_SINCE === '1.14' && PASSPORT_SINCE === '1.14' && TEMPLATES_SINCE === '1.14');
  // the app goes live on 1.9.1: until app/release.json (the homepage's latest release) meets 1.14, every line says the
  // feature "arrives with" 1.14; once it does, SINCE_ON_NPM must be turned on with it, and the lines say "needs ... or later"
  const released = JSON.parse(fs.readFileSync(new URL('../../../release.json', import.meta.url), 'utf8')).version;
  check(`versions: SINCE_ON_NPM (${SINCE_ON_NPM}) agrees with app/release.json ${released}`, SINCE_ON_NPM === meets(released, CONSOLE_SINCE));
  if (SINCE_ON_NPM) check('versions: on npm, the lines say "needs leeway-mcp 1.14 or later"', NEEDS_CONSOLE === 'Needs leeway-mcp 1.14 or later' && /or later/.test(NEEDS_DIGEST) && NEEDS_PASSPORT === '');
  else check('versions: before 1.14 is on npm, pairing, the digest and the passport "arrive with leeway-mcp 1.14", never "or later"', NEEDS_CONSOLE === 'Pairing arrives with leeway-mcp 1.14' && NEEDS_DIGEST === 'Arrives with leeway-mcp 1.14.' && NEEDS_PASSPORT === 'Agent Passport arrives with leeway-mcp 1.14.' && /^Pairing arrives with leeway-mcp 1\.14\. /.test(CONSOLE_PAIR_NOTE) && ![NEEDS_CONSOLE, NEEDS_DIGEST, NEEDS_PASSPORT, CONSOLE_PAIR_NOTE].some((t) => /or later/.test(t)));
  check('versions: meets() compares numerically (1.9.0 and 1.13.9 < 1.14, 1.14.0 and 1.14.2 and 2.0.0 meet it, junk does not)', !meets('1.9.0') && !meets('1.9.12') && !meets('1.13.9') && meets('1.14.0') && meets('1.14.2') && meets('2.0.0') && !meets(null) && !meets('v') && !meets('1'));
  const old = releaseCard({ state: 'ok', version: '1.9.0', url: 'u' }), now = releaseCard({ state: 'ok', version: '1.14.0', url: 'u' });
  check('release card: v1.9.0 says pairing with the phone Console arrives with 1.14', old.value === 'v1.9.0' && /Pairing with the phone Console arrives with leeway-mcp 1\.14\./.test(old.sub), old.sub);
  const live = releaseCard({ state: 'ok', version: '1.9.1', url: 'u' });
  check('release card: v1.9.1 (npm latest at go-live) says the same', live.value === 'v1.9.1' && /arrives with leeway-mcp 1\.14\./.test(live.sub), live.sub);
  check('release card: from v1.14.0 on it says nothing about versions', now.value === 'v1.14.0' && !/1\.14/.test(now.sub), now.sub);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
