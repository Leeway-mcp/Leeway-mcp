// Your Crew week, the weekly summary for Crew members (lib/digest) test, offline. FAKE bot token, fake Telegram sender, a fixed clock, one
// local HTTP listen for the Mini App routes. Covers:
//   1. compose + render: the sections from fixture alerts / pass / Daily Break / burns / radar, the HTML snapshot
//      (test/fixtures/digest-crew.snap.html), the quiet week, escaping, masked addresses only, copy rules, the buttons
//      through the real links object (CREW_MINIAPP_LINKS on and off), Telegram's length limit
//   2. daily.statsFor: days played, best rank, streak (a gap, today not played yet, the 14-day cap)
//   3. scheduler: slot and week boundaries (exactly at the slot, a millisecond before, across the new year, every
//      weekday), jitter (stable, in range, spread), the rate limit (gap between sends), the per-run cap, idempotency
//      across a restart with a file-backed crew.db, a crash in flight (never sent twice), 403 -> bot blocked, failures
//      retried up to 3 times, the 24 h catch-up window, CREW_DIGEST off, config parsing
//   4. /app-api/digest/*: no session 401, unknown field 400, bad "on" 400, not a member 409, on/off, the rate limit,
//      digest_off 503, preview lines (no HTML), no Telegram id in answers
//   5. erasure: /delete (store.deleteMemberByTg) removes the opt-in row
// Run: node crew/test/digest.test.mjs [--update] [--samples <dir>]   (--update rewrites the HTML snapshot; --samples
//   writes the sample messages as JSON { html, buttons })
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { HERE, normalizeCrewConfig } from '../lib/config.mjs';
import { openStore } from '../lib/store.mjs';
import { createMiniAppApi } from '../lib/miniapp/index.mjs';
import { createDailyRoutes } from '../lib/miniapp/daily.mjs';
import { createAppLinks, PARAMS } from '../lib/miniapp/links.mjs';
import { burnsOfWeek, composeCrewDigest, periodLabel, renderCrewDigest, DIGEST_MAX_CHARS } from '../lib/digest/compose.mjs';
import { createDigestStore } from '../lib/digest/store.mjs';
import { CATCHUP_MS, createDigestScheduler, digestConfigFromEnv, jitterMs, lastSlot, nextSlot, periodOf, weekKey } from '../lib/digest/scheduler.mjs';
import { createCrewDigest } from '../lib/digest/index.mjs';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };
const UPDATE = process.argv.includes('--update');
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-crew-digest-'));
const BOT = '123456789:FAKE-crew-digest-token-not-real_0000';
const SECRET = 'test-session-secret-0123456789abcdef-0123456789';
const RAW = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
const exclFile = path.join(tmp, 'excluded.json');
fs.writeFileSync(exclFile, JSON.stringify({ addresses: [] }));
const mkCfg = () => ({ ...normalizeCrewConfig({ ...RAW, deployBlock: 100, confirmations: 5, thresholdTokens: '1000', exclusionsFile: exclFile }, HERE, {}), activationConfirmMs: 0 });
const H = 3600_000, D = 24 * H;
// Sunday 27 Dec 2026, 17:00 UTC: the default slot
const SLOT = Date.UTC(2026, 11, 27, 17);
const A1 = '0x7a3f00000000000000000000000000000000091c', A2 = '0x22bd0000000000000000000000000000000a0a41';
const TX = (n) => `0x${String(n).padStart(64, '0')}`;

/* ---------- 1. compose + render ---------- */
console.log('— compose and render');
const period = periodOf(SLOT);
check('period = the 7 days before the slot (Sun 17:00 to Sun 17:00), label "20–27 Dec 2026"', period.from === SLOT - 7 * D && period.to === SLOT && periodLabel(period.from, period.to) === '20–27 Dec 2026', periodLabel(period.from, period.to));
check('periodLabel across months and years', periodLabel(Date.UTC(2026, 11, 28), Date.UTC(2027, 0, 4)) === '28 Dec 2026 – 3 Jan 2027' && periodLabel(Date.UTC(2027, 0, 28), Date.UTC(2027, 1, 4)) === '28 Jan – 3 Feb 2027' && periodLabel(Date.UTC(2027, 0, 4), Date.UTC(2027, 0, 11)) === '4–10 Jan 2027');
const burnsDoc = JSON.parse(fs.readFileSync(path.resolve(HERE, '../../site/token/burns.json'), 'utf8'));
const fixtureBurns = { ...burnsDoc, burned: String(BigInt(burnsDoc.burned) + 2500000n * 10n ** 18n), count: burnsDoc.count + 1, burns: [...burnsDoc.burns, { n: burnsDoc.count + 1, time: new Date(SLOT - 2 * D).toISOString(), amount: '2500000000000000000000000', tx: TX(9), from: A1 }] };
const bw = burnsOfWeek(fixtureBurns, period);
check('burnsOfWeek: this week\'s burns from their time field, the total and % of supply from the file', bw.week.count === 1 && bw.week.tokens === '2,500,000' && bw.total.tokens === (BigInt(fixtureBurns.burned) / 10n ** 18n).toLocaleString('en-US') && bw.total.pct === `${(Number((BigInt(fixtureBurns.burned) * 20000n + BigInt(fixtureBurns.totalSupply)) / (2n * BigInt(fixtureBurns.totalSupply))) / 100).toFixed(2)}%` && bw.total.count === burnsDoc.count + 1, JSON.stringify(bw));
check('burnsOfWeek: a broken file -> null', burnsOfWeek({ burned: 'x' }, period) === null && burnsOfWeek(null, period) === null);
const fixAlerts = [
  { kind: 'large_outflow', wallet: A1, created: SLOT - 3 * D },
  { kind: 'poisoning', wallet: A1, created: SLOT - 2 * D },
  { kind: 'large_outflow', wallet: A2, created: SLOT - 1 * D },
  { kind: 'approval', wallet: A1, created: SLOT - 5 * H },
  { kind: 'approval', wallet: A1, created: SLOT - 8 * D }, // before the period
];
const fixDaily = { days: [], played: 5, bestRank: 3, streak: 4, streakCapped: false };
const fixPass = { open: true, state: 'grace', crew: true, graceEnds: SLOT + 2 * D + 3 * H, countdownMs: null, grantedUntil: null };
const fixRadar = [{ host: 'api.weather.example', fromUsd: 0.01, toUsd: 0.012 }];
const model = composeCrewDigest({ period, alerts: fixAlerts, watches: 3, pass: fixPass, daily: fixDaily, burns: bw, radar: fixRadar, now: SLOT });
const keys = model.lines.map((l) => l.k).join(',');
check('sections in order: watch, guard, radar, pass, daily, burns', keys === 'watch,guard,radar,pass,daily,burns', keys);
const line = (k) => model.lines.find((l) => l.k === k)?.text ?? '';
check('Wallet Watch: 3 alerts on 2 wallets, by kind (the approval is Allowance Guard; the one before the period is out)', line('watch') === '3 alerts on 2 wallets · large outflow ×2, look-alike transfer ×1', line('watch'));
check('Allowance Guard: 1 new approval on the masked wallet', /^1 new approval on 0x7a3f…091c · check each one in the app$/i.test(line('guard')), line('guard'));
check('Crew Pass in grace: days left and the end day', line('pass') === 'grace period, 3 days left (ends 29 Dec)', line('pass'));
check('Daily Break: played, best rank, streak', line('daily') === 'played 5 of 7 days · best rank #3 · streak 4 days', line('daily'));
check('Radar: the watched merchant\'s cost per call, never "price"', line('radar') === 'api.weather.example: cost per call $0.010 → $0.012', line('radar'));
check('Burns: count and tokens only', /^1 burn this week \(2,500,000 \$LEEWAY\) · [\d,]+ burned in total$/.test(line('burns')), line('burns'));
const links = createAppLinks({ enabled: true, botUsername: 'LeewayProBot', sessionSecret: SECRET });
const msg = renderCrewDigest(model, { links, params: { home: PARAMS.home, alerts: PARAMS.crewAlerts } });
check('copy: titled "Your Crew week", never "price", no share of supply', /^<b>⚓ Your Crew week<\/b> · /.test(msg.html) && !/Leeway Week/.test(msg.html) && !/price/i.test(msg.html) && !/supply/i.test(msg.html), msg.html);
const snapFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'digest-crew.snap.html');
if (UPDATE || !fs.existsSync(snapFile)) { fs.mkdirSync(path.dirname(snapFile), { recursive: true }); fs.writeFileSync(snapFile, msg.html + '\n'); console.log(`  (snapshot written: ${snapFile})`); }
check('HTML matches the snapshot (test/fixtures/digest-crew.snap.html)', fs.readFileSync(snapFile, 'utf8').replace(/\r\n/g, '\n') === msg.html + '\n', msg.html);
check('layout: bold title with an emoji, one blockquote list, an italic CTA', /^<b>⚓ Your Crew week<\/b> · /.test(msg.html) && (msg.html.match(/<blockquote>/g) || []).length === 1 && /<\/blockquote>\n<i>[^<]+<\/i>/.test(msg.html));
check('buttons: "Open in app" -> t.me/LeewayProBot/app?startapp=home, then this week\'s alerts -> crew__alerts', msg.buttons?.length === 2 && msg.buttons[0][0].url === 'https://t.me/LeewayProBot/app?startapp=home' && msg.buttons[0][0].text === 'Open in app' && msg.buttons[1][0].url === 'https://t.me/LeewayProBot/app?startapp=crew__alerts', JSON.stringify(msg.buttons));
const off = renderCrewDigest(model, { links: createAppLinks({ enabled: false, botUsername: 'LeewayProBot' }) });
check('links off (CREW_MINIAPP_LINKS unset): no buttons, the CTA names the bot commands', off.buttons === null && /<i>Details: \/alerts and \/status in this chat\.<\/i>/.test(off.html));
const webApp = renderCrewDigest(model, { links: createAppLinks({ enabled: true, mode: 'web_app', botUsername: 'LeewayProBot' }), params: { home: PARAMS.home, alerts: PARAMS.crewAlerts } });
check('web_app mode: web_app buttons on the app URL', webApp.buttons[0][0].web_app?.url === 'https://leeway.icu/app/#/home' && webApp.buttons[1][0].web_app?.url === 'https://leeway.icu/app/#/crew/alerts', JSON.stringify(webApp.buttons));
check('no full address anywhere, only masked ones', ![A1, A2].some((a) => msg.html.toLowerCase().includes(a.slice(2, 30))));
check('copy rules: no "partner", "saved", yield, profit, price talk about the token', !/partner|saved|yield|profit|\bapy\b|moon|pump|price of \$LEEWAY|\$LEEWAY (price|value)/i.test(msg.html + off.html));
check('under Telegram\'s 4096 characters', msg.html.length < DIGEST_MAX_CHARS && msg.html.length > 200);
const quiet = composeCrewDigest({ period, alerts: [], watches: 2, pass: { open: true, state: 'active', crew: true }, daily: { days: [], played: 0, bestRank: null, streak: 0 }, burns: bw, radar: null, now: SLOT });
const qmsg = renderCrewDigest(quiet, { links: createAppLinks({ enabled: false, botUsername: 'LeewayProBot' }) });
check('quiet week: quiet flag, "nothing unusual", "no new approvals", pass active, daily not played, no radar line', quiet.quiet && /nothing unusual on 2 watched wallets/.test(qmsg.html) && /no new approvals/.test(qmsg.html) && /Crew Pass<\/b>: active/.test(qmsg.html) && /not played this week/.test(qmsg.html) && !/Radar/.test(qmsg.html) && /A quiet week/.test(qmsg.html), qmsg.html);
{
  // --samples <dir>: the rendered sample messages (fixture data), for the review frame
  const i = process.argv.indexOf('--samples');
  if (i > 0) {
    const dir = path.resolve(process.argv[i + 1]);
    fs.mkdirSync(dir, { recursive: true });
    const qLinked = renderCrewDigest(quiet, { links, params: { home: PARAMS.home, alerts: PARAMS.crewAlerts } });
    fs.writeFileSync(path.join(dir, 'crew-digest.message.json'), JSON.stringify({ note: 'Sample data (test fixture), crew digest with CREW_MINIAPP_LINKS=1', html: msg.html, buttons: msg.buttons }, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'crew-digest-quiet.message.json'), JSON.stringify({ note: 'Sample data (test fixture), a quiet week, CREW_MINIAPP_LINKS=1', html: qLinked.html, buttons: qLinked.buttons }, null, 2) + '\n');
    console.log(`  (samples written to ${dir})`);
  }
}
const none = composeCrewDigest({ period, alerts: [], watches: 0, pass: { open: false }, daily: null, burns: null, radar: undefined, now: SLOT });
check('no watches, Crew Pass not open, no daily module, no burns file: one Wallet Watch hint line only', none.lines.length === 1 && /no wallet watched yet/.test(none.lines[0].text));
const hostile = composeCrewDigest({ period, alerts: [{ kind: '<script>x</script>', wallet: '<b>0x</b>', created: SLOT - H }], watches: 1, radar: [{ host: '<img src=x>', fromUsd: 1, toUsd: 2 }, { host: 'evil.example', fromUsd: 'x', toUsd: 2 }], now: SLOT });
const hmsg = renderCrewDigest(hostile, {});
check('hostile kind / wallet / radar host: escaped or dropped, never markup', !/<script|<img|<b>0x/.test(hmsg.html) && /&lt;|script x script|a wallet/.test(hmsg.html) && !/Radar/.test(hmsg.html), hmsg.html);
const granted = composeCrewDigest({ period, pass: { open: true, state: 'none', grantedUntil: SLOT + 9 * D + H }, now: SLOT });
check('Crew Pass granted: days left and the end day', granted.lines.find((l) => l.k === 'pass')?.text === 'granted, 10 days left (until 5 Jan)', JSON.stringify(granted.lines));
const pend = composeCrewDigest({ period, pass: { open: true, state: 'pending', countdownMs: 5.2 * H }, now: SLOT });
check('Crew Pass pending: the countdown in hours', pend.lines.find((l) => l.k === 'pass')?.text === 'active in about 6 h if your wallets keep holding');

/* ---------- 2. daily.statsFor ---------- */
console.log('— daily.statsFor');
{
  const day = (i) => new Date(SLOT - i * D).toISOString().slice(0, 10);
  const boards = {};
  const put = (i, sub, points) => { (boards[day(i)] ||= {})[sub] = { points, outUsd: 0, moves: 3, perfect: points >= 50, tricks: 0, at: SLOT - i * D }; };
  // player 9001: yesterday back to 4 days ago (today not yet), and 6 days ago; others around
  for (const i of [1, 2, 3, 4, 6]) put(i, '9001', 40 + i);
  for (const i of [1, 2, 3, 4, 6]) put(i, '9002', 60);
  put(2, '9003', 10);
  for (let i = 0; i < 14; i++) put(i, '9004', 30);
  const f = path.join(tmp, 'daily.json');
  fs.writeFileSync(f, JSON.stringify({ v: 1, boards }));
  const d = createDailyRoutes({ file: f, now: () => SLOT, loadModel: async () => ({}), log: () => {} });
  const s = d.statsFor('9001', { days: 7, at: SLOT });
  check('played 5 of the last 7 days, best rank #2 (9002 scores more every day)', s.played === 5 && s.bestRank === 2 && s.days.length === 5 && s.days[0].day === day(6), JSON.stringify(s));
  check('streak counts back from yesterday while today is not played: 4 (gap on day 5)', s.streak === 4 && !s.streakCapped);
  const all = d.statsFor('9004', { days: 7, at: SLOT });
  check('every kept day played: streak 14, capped (boards keep 14 days)', all.streak === 14 && all.streakCapped && all.played === 7);
  const no = d.statsFor('7777', { days: 7, at: SLOT });
  check('a player with no run: played 0, no rank, streak 0', no.played === 0 && no.bestRank === null && no.streak === 0);
}

/* ---------- 3. scheduler ---------- */
console.log('— scheduler');
check('lastSlot: exactly at the slot is that slot; a millisecond before is the week before', lastSlot(SLOT) === SLOT && lastSlot(SLOT - 1) === SLOT - 7 * D && lastSlot(SLOT + 6 * D) === SLOT);
check('lastSlot: across the new year (Sun 3 Jan 2027 17:00 from Sat 2 Jan)', lastSlot(Date.UTC(2027, 0, 3, 17, 30)) === Date.UTC(2027, 0, 3, 17) && lastSlot(Date.UTC(2027, 0, 2, 12)) === SLOT && weekKey(Date.UTC(2027, 0, 3, 17)) === '2027-01-03');
check('every weekday setting lands on its weekday at the hour, at or before t', ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].every((day, i) => { const s = lastSlot(SLOT + 3 * H, { day, hour: 9 }); return new Date(s).getUTCDay() === (i + 1) % 7 && new Date(s).getUTCHours() === 9 && s <= SLOT + 3 * H && SLOT + 3 * H - s < 7 * D; }));
check('nextSlot = lastSlot + 7 days; hour 0 and hour 23 edges', nextSlot(SLOT) === SLOT + 7 * D && lastSlot(Date.UTC(2026, 11, 28, 0, 0), { day: 'mon', hour: 0 }) === Date.UTC(2026, 11, 28, 0) && lastSlot(Date.UTC(2026, 11, 27, 22, 59), { day: 'sun', hour: 23 }) === Date.UTC(2026, 11, 20, 23));
const js = Array.from({ length: 200 }, (_, i) => jitterMs(`m${i}`, 60));
check('jitter: stable per member, in [0, 60 min), spread over the hour, 0 when jitter is off', jitterMs('abc', 60) === jitterMs('abc', 60) && js.every((j) => j >= 0 && j < 60 * 60_000) && new Set(js.map((j) => Math.floor(j / 600_000))).size === 6 && jitterMs('abc', 0) === 0);
{
  const c = digestConfigFromEnv({});
  const c2 = digestConfigFromEnv({ CREW_DIGEST: '1', CREW_DIGEST_DAY: 'Monday', CREW_DIGEST_UTC_HOUR: '8', CREW_DIGEST_RATE: '99', CREW_DIGEST_JITTER_MIN: '0' });
  check('config: off by default (sun 17:00, 60 min jitter, 20/s, 500 a pass); CREW_DIGEST=1 on, "Monday" -> mon, hour 8, a rate above 25 refused', !c.cfg.enabled && c.cfg.day === 'sun' && c.cfg.hour === 17 && c.cfg.jitterMin === 60 && c.cfg.rate === 20 && c.cfg.maxPerRun === 500 && c2.cfg.enabled && c2.cfg.day === 'mon' && c2.cfg.hour === 8 && c2.cfg.rate === 20 && c2.errors.length === 1 && c2.cfg.jitterMin === 0, JSON.stringify(c2));
  check('config: a bad day or hour is reported and the default kept', digestConfigFromEnv({ CREW_DIGEST_DAY: 'someday', CREW_DIGEST_UTC_HOUR: '24' }).errors.length === 2);
}
function world({ file = ':memory:', enabled = true, members = 3, cfgOver = {} } = {}) {
  const cfg = mkCfg();
  const store = openStore(file, { cfg, now: () => clock.t });
  const ms = [];
  for (let i = 0; i < members; i++) ms.push(store.ensureMember(String(70000 + i), String(70000 + i)));
  const sent = []; const gaps = [];
  let lastSend = null;
  const sender = { mode: 'ok', send: async (chatId, html, buttons) => { if (lastSend !== null) gaps.push(clock.t - lastSend); lastSend = clock.t; sent.push({ chatId, html, buttons }); if (typeof sender.mode === 'function') return sender.mode(chatId); return sender.mode === 'ok' ? { ok: true, messageId: sent.length } : sender.mode === 'blocked' ? { ok: false, blocked: true, error: 'telegram 403' } : { ok: false, error: 'telegram 502' }; } };
  const dg = createCrewDigest({ store, cfg, links: createAppLinks({ enabled: false, botUsername: 'LeewayProBot' }), burns: () => fixtureBurns, now: () => clock.t, sleep: async (ms2) => { clock.t += ms2; }, send: (...a) => sender.send(...a), config: { enabled, day: 'sun', hour: 17, jitterMin: 60, rate: 20, maxPerRun: 500, ...cfgOver }, log: () => {} });
  return { store, cfg, ms, dg, sent, gaps, sender };
}
const clock = { t: SLOT - D };
{
  const w = world({ members: 4 });
  for (const m of w.ms) w.dg.subs.turnOn(m.id, weekKey(lastSlot(clock.t)));
  clock.t = SLOT - 1;
  let r = await w.dg.scheduler.runOnce();
  check('before the slot: nothing due, nothing sent', r.sent === 0 && w.sent.length === 0 && r.week === weekKey(SLOT - 7 * D));
  clock.t = SLOT + 61 * 60_000;
  r = await w.dg.scheduler.runOnce();
  check('after slot + the whole jitter: every opted-in member gets one message', r.sent === 4 && w.sent.length === 4 && r.week === '2026-12-27', JSON.stringify(r));
  check('rate limit: sends at least 50 ms apart (20/s)', w.gaps.length === 3 && w.gaps.every((g) => g >= 50), JSON.stringify(w.gaps));
  check('each message goes to the member\'s own chat, with the week label', w.sent.every((s, i) => /^7000\d$/.test(String(s.chatId)) && /20–27 Dec 2026/.test(s.html)) && new Set(w.sent.map((s) => s.chatId)).size === 4);
  r = await w.dg.scheduler.runOnce();
  check('the same week again: nothing more (idempotent)', r.sent === 0 && w.sent.length === 4 && r.due === 0);
  clock.t = SLOT + 7 * D + 2 * H;
  r = await w.dg.scheduler.runOnce();
  check('the next week: one each again', r.sent === 4 && w.sent.length === 8 && r.week === '2027-01-03');
}
{
  clock.t = SLOT - D;
  const w = world({ members: 50 });
  for (const m of w.ms) w.dg.subs.turnOn(m.id, weekKey(lastSlot(clock.t)));
  clock.t = SLOT + 20 * 60_000;
  const due = w.ms.filter((m) => jitterMs(m.id, 60) <= 20 * 60_000).length;
  const r = await w.dg.scheduler.runOnce();
  check('jitter: 20 minutes after the slot only the members whose offset has come are sent', r.sent === due && due > 0 && due < 50, `${r.sent} vs ${due}`);
}
{
  clock.t = SLOT - D;
  const w = world({ members: 7, cfgOver: { maxPerRun: 3, jitterMin: 0 } });
  for (const m of w.ms) w.dg.subs.turnOn(m.id, weekKey(lastSlot(clock.t)));
  clock.t = SLOT + 60_000;
  const r1 = await w.dg.scheduler.runOnce();
  const r2 = await w.dg.scheduler.runOnce();
  const r3 = await w.dg.scheduler.runOnce();
  check('per-run cap 3: 3 + 3 + 1 over three passes', r1.sent === 3 && r1.capped && r2.sent === 3 && r3.sent === 1 && !r3.capped && w.sent.length === 7);
}
{
  // restart with a file-backed crew.db: done stays done; a crash in flight is never sent twice
  clock.t = SLOT - D;
  const file = path.join(tmp, 'restart', 'crew.db');
  let w = world({ file, members: 3, cfgOver: { jitterMin: 0 } });
  for (const m of w.ms) w.dg.subs.turnOn(m.id, weekKey(lastSlot(clock.t)));
  clock.t = SLOT + 60_000;
  w.sender.mode = (chatId) => (String(chatId) === '70002' ? new Promise(() => {}) : { ok: true }); // the third send never returns ("crash")
  const pass = w.dg.scheduler.runOnce();
  await new Promise((r) => setTimeout(r, 50));
  const before = w.sent.map((x) => String(x.chatId));
  check('the send to 70002 is in flight when the process "dies" (the pass waits on it)', before.at(-1) === '70002' && w.dg.subs.get(w.ms[2].id).sendingWeek === '2026-12-27', JSON.stringify(before));
  void pass; w.store.close();
  w = world({ file, members: 3, cfgOver: { jitterMin: 0 } }); // ensureMember finds the same members
  const r = await w.dg.scheduler.runOnce();
  const after = w.sent.map((x) => String(x.chatId));
  check('after the restart: the members not reached yet are sent, the one in flight is not (at most once), nobody twice', !after.includes('70002') && after.every((c) => !before.includes(c)) && before.length + after.length === 3 && r.sent === after.length, JSON.stringify({ before, after, r }));
  const r1b = await w.dg.scheduler.runOnce();
  check('and a further pass sends nothing', r1b.sent === 0 && r1b.due === 0);
  clock.t = SLOT + 7 * D + 60_000;
  const r2 = await w.dg.scheduler.runOnce();
  check('the next week after the restart: all three', r2.sent === 3);
  w.store.close();
}
{
  clock.t = SLOT - D;
  const w = world({ members: 2, cfgOver: { jitterMin: 0 } });
  for (const m of w.ms) w.dg.subs.turnOn(m.id, weekKey(lastSlot(clock.t)));
  clock.t = SLOT + 60_000;
  w.sender.mode = (chatId) => (String(chatId) === '70000' ? { ok: false, blocked: true, error: 'telegram 403' } : { ok: false, error: 'telegram 502' });
  const r1 = await w.dg.scheduler.runOnce();
  const m0 = w.store.getMember(w.ms[0].id);
  check('403: the member is marked bot-blocked (as Wallet Watch does) and done for the week', r1.blocked === 1 && m0.botBlockedAt !== null && w.dg.subs.get(w.ms[0].id).lastWeek === '2026-12-27');
  const r2 = await w.dg.scheduler.runOnce(); const r3 = await w.dg.scheduler.runOnce(); const r4 = await w.dg.scheduler.runOnce();
  check('a failing send is tried 3 times that week, then given up', r1.failed === 1 && r2.failed === 1 && r3.failed === 1 && r4.failed === 0 && w.sent.length === 4 && w.dg.subs.get(w.ms[1].id).lastWeek === '2026-12-27', JSON.stringify([r1, r2, r3, r4]));
  clock.t = SLOT + 7 * D + 60_000;
  w.sender.mode = 'ok';
  const r5 = await w.dg.scheduler.runOnce();
  check('the next week: a bot-blocked member is skipped without a call, the other is sent', r5.sent === 1 && r5.skipped === 1);
}
{
  clock.t = SLOT - D;
  const w = world({ members: 2, cfgOver: { jitterMin: 0 } });
  for (const m of w.ms) w.dg.subs.turnOn(m.id, weekKey(lastSlot(clock.t)));
  clock.t = SLOT + CATCHUP_MS + 1;
  const r = await w.dg.scheduler.runOnce();
  check('down for more than 24 h after the slot: that week is skipped (no stale digest days later)', r.sent === 0 && w.sent.length === 0);
  clock.t = SLOT + CATCHUP_MS - 1;
  const r2 = await w.dg.scheduler.runOnce();
  check('within 24 h: caught up', r2.sent === 2);
}
{
  clock.t = SLOT - D;
  const w = world({ members: 2, enabled: false, cfgOver: { jitterMin: 0 } });
  for (const m of w.ms) w.dg.subs.turnOn(m.id, null);
  clock.t = SLOT + 60_000;
  const r = await w.dg.scheduler.runOnce();
  check('CREW_DIGEST off: nothing sent, start() schedules nothing', r.sent === 0 && w.sent.length === 0 && w.dg.start() === false);
}
{
  clock.t = SLOT + 2 * H; // turned on after this week's slot
  const w = world({ members: 1, cfgOver: { jitterMin: 0 } });
  w.dg.subs.turnOn(w.ms[0].id, weekKey(lastSlot(clock.t)));
  const r = await w.dg.scheduler.runOnce();
  check('turned on after this week\'s slot: the first digest comes next week, not at once', r.sent === 0);
}
{
  // the real message through the scheduler: the member's alerts from crew.db
  clock.t = SLOT - D;
  const w = world({ members: 1, cfgOver: { jitterMin: 0 } });
  const m = w.ms[0];
  w.store.db.prepare('INSERT INTO watches(member_id, address, chain, rules, created) VALUES (?, ?, ?, ?, ?)').run(m.id, A1, 'base', '{}', clock.t);
  const wid = Number(w.store.db.prepare('SELECT id FROM watches WHERE member_id = ?').get(m.id).id);
  clock.t = SLOT - 3 * D; w.store.recordAlert({ watchId: wid, kind: 'large_outflow', chain: 'base', txHash: TX(1), logIndex: 1, summary: 's' });
  clock.t = SLOT - 2 * H; w.store.recordAlert({ watchId: wid, kind: 'approval', chain: 'base', txHash: TX(2), logIndex: 2, summary: 's' });
  w.dg.subs.turnOn(m.id, weekKey(lastSlot(SLOT - D)));
  clock.t = SLOT + 60_000;
  await w.dg.scheduler.runOnce();
  const html = w.sent[0]?.html || '';
  check('scheduled message: the member\'s Wallet Watch and Allowance Guard lines from crew.db, masked wallet', /Wallet Watch<\/b>: 1 alert on 1 wallet · large outflow ×1/.test(html) && /Allowance Guard<\/b>: 1 new approval on 0x7a3f…091c/i.test(html) && !html.toLowerCase().includes(A1.slice(2, 30)), html);
}

/* ---------- 4. routes ---------- */
console.log('— /app-api/digest');
const userJson = (id) => JSON.stringify({ id, first_name: 'Ada', username: `ada${id}`, language_code: 'en' });
function signInit(fields, token = BOT) {
  const dcs = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const p = new URLSearchParams(fields); p.set('hash', createHmac('sha256', secret).update(dcs).digest('hex'));
  return p.toString();
}
async function listen(api) {
  const server = http.createServer((req, res) => api.handle(req, res));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, { method = 'GET', token = null, body } = {}) => {
    const hd = {}; if (token) hd.authorization = `Bearer ${token}`; if (body !== undefined) hd['content-type'] = 'application/json';
    const r = await fetch(base + p, { method, headers: hd, body: body !== undefined ? JSON.stringify(body) : undefined });
    let j = null; try { j = await r.json(); } catch { /* empty */ }
    return { status: r.status, body: j, text: JSON.stringify(j) };
  };
  return { server, call };
}
{
  clock.t = SLOT + 3 * D;
  const w = world({ members: 1 });
  const mk = (dg) => createMiniAppApi({ store: w.store, cfg: w.cfg, linker: {}, botToken: BOT, sessionSecret: SECRET, now: () => clock.t, log: () => {}, launched: () => true, modules: { digest: dg.module } });
  const { server, call } = await listen(mk(w.dg));
  const login = async (id) => (await call('/app-api/auth', { method: 'POST', body: { initData: signInit({ user: userJson(id), auth_date: String(Math.floor(clock.t / 1000)) }) } })).body.token;
  const T = await login(70000), T2 = await login(81111);
  check('GET settings without a session -> 401', (await call('/app-api/digest/settings')).status === 401);
  let r = await call('/app-api/digest/settings', { token: T });
  check('GET settings: available, member, off, day sun, 17 UTC, no next send while off', r.status === 200 && r.body.available === true && r.body.member === true && r.body.on === false && r.body.day === 'sun' && r.body.hourUtc === 17 && r.body.nextAt === null, r.text);
  check('POST with an unknown field -> 400 bad_field', (await call('/app-api/digest/settings', { method: 'POST', token: T, body: { on: true, chatId: 1 } })).body?.error === 'bad_field');
  check('POST { on: "yes" } -> 400 bad_on', (await call('/app-api/digest/settings', { method: 'POST', token: T, body: { on: 'yes' } })).body?.error === 'bad_on');
  r = await call('/app-api/digest/settings', { method: 'POST', token: T2, body: { on: true } });
  check('not a member (never started the bot) -> 409 not_member', r.status === 409 && r.body.error === 'not_member', r.text);
  r = await call('/app-api/digest/settings', { method: 'POST', token: T, body: { on: true } });
  const nextAt = SLOT + 7 * D + jitterMs(w.ms[0].id, 60);
  check('POST { on: true }: on, next send = next Sunday 17:00 UTC + this member\'s offset', r.status === 200 && r.body.on === true && r.body.nextAt === nextAt, r.text);
  check('the opt-in row exists, this week is marked passed', w.dg.subs.get(w.ms[0].id)?.lastWeek === '2026-12-27');
  r = await call('/app-api/digest/settings', { method: 'POST', token: T, body: { on: false } });
  check('POST { on: false }: off, and the row is gone', r.status === 200 && r.body.on === false && w.dg.subs.get(w.ms[0].id) === null);
  check('PUT settings -> 405; unknown sub path -> 404', (await call('/app-api/digest/settings', { method: 'PUT', token: T, body: {} })).status === 405 && (await call('/app-api/digest/x', { token: T })).status === 404);
  let last = null;
  for (let i = 0; i < 10; i++) last = await call('/app-api/digest/settings', { method: 'POST', token: T, body: { on: i % 2 === 0 } });
  check('rate limit: more than 10 changes a minute -> 429 with Retry-After', last.status === 429 && last.body.error === 'rate_limited', last.text);
  clock.t += 61_000;
  const pv = await call('/app-api/digest/preview', { token: T });
  check('GET preview: label, quiet flag and plain-text lines (no HTML)', pv.status === 200 && Array.isArray(pv.body.lines) && pv.body.lines.length >= 1 && pv.body.lines.every((l) => typeof l.text === 'string' && !/[<>]/.test(l.text + l.label)) && typeof pv.body.label === 'string', pv.text);
  check('no Telegram id, username or chat id in any answer', ![r.text, pv.text].some((t) => /70000|ada70000/.test(t)));
  check('preview for a non-member -> 409', (await call('/app-api/digest/preview', { token: T2 })).status === 409);
  server.close();
  const w2 = world({ members: 1, enabled: false });
  const l2 = await listen(createMiniAppApi({ store: w2.store, cfg: w2.cfg, linker: {}, botToken: BOT, sessionSecret: SECRET, now: () => clock.t, log: () => {}, launched: () => true, modules: { digest: w2.dg.module } }));
  const T3 = (await l2.call('/app-api/auth', { method: 'POST', body: { initData: signInit({ user: userJson(70000), auth_date: String(Math.floor(clock.t / 1000)) }) } })).body.token;
  const g = await l2.call('/app-api/digest/settings', { token: T3 });
  const p = await l2.call('/app-api/digest/settings', { method: 'POST', token: T3, body: { on: true } });
  check('CREW_DIGEST off: GET says available false; POST and preview -> 503 digest_off', g.body.available === false && p.status === 503 && p.body.error === 'digest_off' && (await l2.call('/app-api/digest/preview', { token: T3 })).status === 503);
  l2.server.close();
}

/* ---------- 5. erasure ---------- */
console.log('— erasure');
{
  const w = world({ members: 1 });
  w.dg.subs.turnOn(w.ms[0].id, null);
  check('opt-in row before /delete', w.dg.subs.count() === 1);
  w.store.deleteMemberByTg('70000');
  check('/delete (deleteMemberByTg) removes the opt-in row with the member (ON DELETE CASCADE)', w.dg.subs.count() === 0 && w.store.db.prepare('SELECT COUNT(*) AS n FROM digest_subs').get().n === 0);
  const s2 = createDigestStore(w.store);
  check('the table is created once (createDigestStore twice is fine)', s2.count() === 0);
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
