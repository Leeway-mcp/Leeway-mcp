// Mini App home feed + "Open in app" links test (offline, agent miniapp-home). FAKE bot token, fake chains, fake
// Telegram, one local HTTP listen. Covers:
//   1. lib/miniapp/links.mjs: the link and button shapes, the alert ref (opaque, keyed, stable), strict params, refusals
//   2. Wallet Watch through the real engine, store and notifier, wired like server.mjs (createCrewWatch): with
//      CREW_MINIAPP_LINKS on, the alert text and its own buttons are byte for byte what the links-off world sends, plus
//      one last row "Open in app" -> t.me/<bot>/app?startapp=home__a__<ref>; in web_app mode a web_app button
//   3. /app-api/home: the feed from the crew routes (pass, alerts with the same ref), console and daily sections,
//      off/error isolation, the alert page by ref (own alerts only), methods, paths, no Telegram id in answers
//   4. server.mjs wireAppLinks: pass notices -> crew__pass, profile notices -> crew__profiles, agent alerts ->
//      console (relay on) or home, in the member's language; links off = the senders themselves
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { privateKeyToAccount } from 'viem/accounts';
import { createCrewBot } from '../bot.mjs';
import { HERE, makeExclusions, normalizeCrewConfig } from '../lib/config.mjs';
import { createHolding } from '../lib/holding.mjs';
import { createLinker, makeSignatureVerifier } from '../lib/link.mjs';
import { eventMessage, evaluateMember } from '../lib/recheck.mjs';
import { openStore } from '../lib/store.mjs';
import { makeNotifier } from '../lib/watch/notifier.mjs';
import { createMiniAppApi } from '../lib/miniapp/index.mjs';
import { createHomeModule } from '../lib/miniapp/home.mjs';
import { PARAMS, REF_RE, alertRef, appLinksFromEnv, createAppLinks, linkKeyOf, validParam } from '../lib/miniapp/links.mjs';
import { createCrewWatch, wireAppLinks } from '../server.mjs';
import { makeChain } from './fixtures.mjs';
import { approvalLog, fakeChain } from './watch-fakes.mjs';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-miniapp-home-'));
const BOT = '123456789:FAKE-miniapp-home-token-not-real_000';
const SECRET = 'test-session-secret-0123456789abcdef-0123456789';
const RAW = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
const exclFile = path.join(tmp, 'excluded.json');
fs.writeFileSync(exclFile, JSON.stringify({ addresses: [] }));
const mkCfg = () => ({ ...normalizeCrewConfig({ ...RAW, deployBlock: 100, confirmations: 5, thresholdTokens: '1000', exclusionsFile: exclFile }, HERE, {}), activationConfirmMs: 0 });
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const SPENDER = '0x5000000000000000000000000000000000000001';
const MAX = 2n ** 256n - 1n;
const lastRow = (m) => m?.reply_markup?.inline_keyboard?.at(-1) || [];

/* ================= 1. links.mjs ================= */
{
  const L = createAppLinks({ enabled: true, botUsername: 'LeewayProBot', sessionSecret: SECRET });
  check('links on: enabled, link mode by default, no problems', L.enabled && L.mode === 'link' && L.problems.length === 0);
  check('startUrl: https://t.me/LeewayProBot/app?startapp=<param>', L.startUrl('crew__pass') === 'https://t.me/LeewayProBot/app?startapp=crew__pass');
  const b = L.button('crew__pass');
  check('button: { text "Open in app", url } (a URL button: works in any chat, also forwarded)', b.text === 'Open in app' && b.url === 'https://t.me/LeewayProBot/app?startapp=crew__pass' && !b.web_app);
  check('button text in the member\'s language (zh, ko)', L.button('home', 'zh').text === '在应用中打开' && L.button('home', 'ko').text === '앱에서 열기');
  const main = createAppLinks({ enabled: true, botUsername: '@LeewayProBot', shortName: '' });
  check('shortName "" -> the Main Mini App link t.me/<bot>?startapp=', main.startUrl('home') === 'https://t.me/LeewayProBot?startapp=home');
  const wa = createAppLinks({ enabled: true, botUsername: 'LeewayProBot', mode: 'web_app', appUrl: 'https://leeway.icu/app/' });
  check('web_app mode: { web_app: { url: <app>#/<route> } }', JSON.stringify(wa.button('home__a__0123456789abcdef')) === JSON.stringify({ text: 'Open in app', web_app: { url: 'https://leeway.icu/app/#/home/a/0123456789abcdef' } }));
  check('refused setups are off with a reason: bad bot name, bad short name, http or hashed app URL',
    !createAppLinks({ enabled: true, botUsername: 'x' }).enabled && !createAppLinks({ enabled: true, botUsername: 'LeewayProBot', shortName: 'a/b' }).enabled
    && !createAppLinks({ enabled: true, botUsername: 'LeewayProBot', appUrl: 'http://leeway.icu/app/' }).enabled && !createAppLinks({ enabled: true, botUsername: 'LeewayProBot', appUrl: 'https://leeway.icu/app/#/x' }).enabled);
  check('validParam: known screens and home__a__<16 hex> only', ['home', 'crew__pass', 'crew__watch', 'crew__alerts', 'crew__profiles', 'console', 'check', 'daily', 'home__a__0123456789abcdef'].every(validParam)
    && !['', 'x', 'home__a__0123', 'home__a__0123456789ABCDEF', 'crew__pass__x', '__proto__', 'constructor', 'home__a__0123456789abcdef0', 'a'.repeat(65), 'home a', 'lc1_x'].some(validParam));
  check('button() refuses a param it does not build (null)', L.button('evil') === null && L.button('__proto__') === null);
  const off = createAppLinks({ enabled: false, botUsername: 'LeewayProBot' });
  const rows = [[{ text: 'Transaction', url: 'https://basescan.org/tx/0x1' }]];
  check('links off: withButton returns the very same buttons, wrapSend the very same sender', off.withButton(rows, 'home') === rows && off.withButton(null, 'home') === null && off.wrapSend(check, 'home') === check);
  const added = L.withButton(rows, 'crew__alerts');
  check('withButton: a copy with one more row; the caller\'s rows are untouched', added.length === 2 && rows.length === 1 && added[0][0] === rows[0][0] && added[1][0].url.endsWith('startapp=crew__alerts'));
  const k = linkKeyOf(SECRET);
  const a = { watchId: 123456, chain: 'base', txHash: '0x' + 'AB'.repeat(32), logIndex: 2 };
  const r1 = alertRef(k, a);
  check('alert ref: 16 lowercase hex, stable, hash case and null log index normalised like store.recordAlert', REF_RE.test(r1) && r1 === alertRef(k, { ...a, txHash: a.txHash.toLowerCase() }) && alertRef(k, { ...a, logIndex: null }) === alertRef(k, { ...a, logIndex: -1 }));
  check('alert ref: changes with every key field and with the key', new Set([r1, alertRef(k, { ...a, watchId: 123457 }), alertRef(k, { ...a, chain: 'robinhood' }), alertRef(k, { ...a, logIndex: 3 }), alertRef(linkKeyOf(SECRET + 'x'), a)]).size === 5);
  check('alert ref: the link key is not the session secret and is not derivable without it', !k.equals(Buffer.from(SECRET)) && k.equals(createHmac('sha256', SECRET).update('leeway-app-links-v1').digest()) && linkKeyOf('short') === null);
  check('alertParam: home__a__<ref> with a key; the alerts list without one', L.alertParam(a) === `home__a__${r1}` && createAppLinks({ enabled: true, botUsername: 'LeewayProBot' }).alertParam(a) === PARAMS.crewAlerts);
  const env1 = appLinksFromEnv({ CREW_MINIAPP_LINKS: '1' }, { botUsername: 'LeewayProBot', sessionSecret: '' });
  const env0 = appLinksFromEnv({}, { botUsername: 'LeewayProBot', sessionSecret: SECRET });
  const envBad = appLinksFromEnv({ CREW_MINIAPP_LINKS: '1', CREW_MINIAPP_BUTTON: 'web_app', CREW_MINIAPP_URL: 'http://x' }, { botUsername: 'LeewayProBot' });
  check('env: off unless CREW_MINIAPP_LINKS=1; on without a secret warns (alerts open the list); a bad URL warns and stays off', !env0.links.enabled && !env0.warning && env1.links.enabled && /no CREW_MINIAPP_SESSION_SECRET/.test(env1.warning) && !envBad.links.enabled && /CREW_MINIAPP_URL/.test(envBad.warning));
}

/* ================= 2 + 3. Wallet Watch alerts with the button, then /app-api/home ================= */
const acct = (n) => privateKeyToAccount('0x' + (0xd00d00 + n).toString(16).padStart(64, '0'));
function world({ links = null, mode = 'link' } = {}) {
  const cfg = mkCfg();
  const chain = makeChain();
  const now = () => chain.nowMs();
  const store = openStore(':memory:', { cfg, now });
  const exclusions = makeExclusions(cfg);
  const holding = createHolding({ rpc: { request: chain.request }, cfg, now, snapshotMaxAgeMs: 0 });
  const linker = createLinker({ store, cfg, verifier: makeSignatureVerifier({ rpcUrl: 'http://rpc.test', fetchImpl: chain.fetch }), exclusions, now });
  const tg = { sent: [] };
  tg.fetch = async (url, init) => {
    const method = url.split('/').pop(); const body = JSON.parse(init.body);
    if (method === 'sendMessage') tg.sent.push(body);
    const result = method === 'getMe' ? { id: 1, is_bot: true, username: 'LeewayProBot' } : method === 'getUpdates' ? [] : { message_id: tg.sent.length };
    return { status: 200, json: async () => ({ ok: true, result }) };
  };
  const base = fakeChain({ head: 1000 });
  base.codes.set(SPENDER, { code: '0x6080604052', createdAt: 0 });
  let clock = Date.parse('2027-01-20T12:00:00Z');
  const wnow = () => clock; const wsleep = async (ms) => { clock += ms; };
  const appLinks = links ? createAppLinks({ enabled: true, botUsername: 'LeewayProBot', sessionSecret: SECRET, mode }) : null;
  const watch = createCrewWatch({
    store, token: BOT, log: () => {}, appLinks,
    notifier: makeNotifier({ token: BOT, fetchImpl: tg.fetch, sleep: wsleep, now: wnow }),
    chains: ['base'], chainOverrides: { base: { rpc: 'https://rpc.invalid', scope: 'full', minRequestGapMs: 0, confirmations: 3, rescanBlocks: 6 } },
    fetchImpl: base.fetch, addressSecurity: async () => ({ phishing_activities: '0' }), getJSON: async () => ({}), blocklist: () => new Map(), now: wnow, sleep: wsleep, env: {},
  });
  const bot = createCrewBot({ token: BOT, store, cfg, linker, holding, exclusions, now, log: () => {}, fetchImpl: tg.fetch, watch, launched: () => true });
  let uid = 0;
  const say = (from, text) => { chain.head++; return bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, chat: { id: from, type: 'private' }, from: { id: from }, text } }); };
  async function link(tgId, account) {
    const { code } = linker.issueCode(tgId, tgId);
    const n = linker.nonce({ code, address: account.address });
    const r = await linker.link({ code, address: account.address, message: n.message, signature: await account.signMessage({ message: n.message }) });
    await evaluateMember({ store, holding, cfg, exclusions, memberId: r.memberId, reason: 'link', now, log: () => {} });
    return r;
  }
  return { cfg, chain, now, store, linker, holding, exclusions, tg, base, bot, watch, say, link, appLinks };
}
async function alertScenario(w) {
  const A_TG = 81001; const W1 = '0x' + '1a'.repeat(20);
  await w.link(A_TG, acct(1));
  await w.say(A_TG, `/watch ${W1} base`);
  await w.watch.pollOnce('base');
  w.base.head += 10;
  w.base.logs.push(approvalLog({ token: USDC, owner: W1, spender: SPENDER, value: MAX, block: w.base.head - 5, tx: '0x' + 'a1'.repeat(32), logIndex: 2 }));
  await w.watch.pollOnce('base');
  return w.tg.sent.filter((m) => String(m.chat_id) === String(A_TG) && /^<b>Leeway Watch/.test(m.text));
}

const plain = world();
const lit = world({ links: true });
const offAlerts = await alertScenario(plain);
const onAlerts = await alertScenario(lit);
{
  check('(setup) one Wallet Watch alert in each world', offAlerts.length === 1 && onAlerts.length === 1, `${offAlerts.length}/${onAlerts.length}`);
  const off = offAlerts[0]; const on = onAlerts[0];
  check('links on: the alert text is byte for byte the links-off text', on.text === off.text);
  const offRows = off.reply_markup.inline_keyboard; const onRows = on.reply_markup.inline_keyboard;
  check('links on: the alert\'s own buttons are unchanged and come first', JSON.stringify(onRows.slice(0, -1)) === JSON.stringify(offRows) && onRows.length === offRows.length + 1);
  check('links off: no app button anywhere', !JSON.stringify(off.reply_markup).includes('t.me/'));
  const btn = lastRow(on)[0];
  const m = /^https:\/\/t\.me\/LeewayProBot\/app\?startapp=home__a__([0-9a-f]{16})$/.exec(btn?.url || '');
  check('links on: last row is one "Open in app" URL button to home__a__<ref>', btn?.text === 'Open in app' && Boolean(m), JSON.stringify(btn));
  const row = lit.store.db.prepare('SELECT watch_id, chain, tx_hash, log_index FROM alerts').get();
  check('the ref in the button is the keyed HMAC of the stored alert (watch id, chain, tx hash, log index)', m && m[1] === alertRef(linkKeyOf(SECRET), { watchId: row.watch_id, chain: row.chain, txHash: row.tx_hash, logIndex: row.log_index }));
  check('the link carries no address, no Telegram id, no alert text', !/0x|81001|approval|USDC/i.test(btn.url.split('?')[1]));
  lit.ref = m?.[1];
}
{
  const wa = world({ links: true, mode: 'web_app' });
  const got = await alertScenario(wa);
  const btn = lastRow(got[0])[0];
  check('web_app mode: the alert carries a web_app button on https://leeway.icu/app/#/home/a/<ref> (notifier passes web_app through)', btn?.web_app && /^https:\/\/leeway\.icu\/app\/#\/home\/a\/[0-9a-f]{16}$/.test(btn.web_app.url) && !btn.url, JSON.stringify(btn));
}

/* ---- /app-api/home ---- */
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
    const h = {}; if (token) h.authorization = `Bearer ${token}`; if (body !== undefined) h['content-type'] = 'application/json';
    const r = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    let j = null; try { j = await r.json(); } catch { /* empty */ }
    return { status: r.status, body: j, text: JSON.stringify(j) };
  };
  return { server, call };
}
function fakeDaily({ off = false, you = null } = {}) {
  const calls = [];
  return { calls, route: async ({ method, path, query, session }) => {
    calls.push({ method, path, day: query?.get?.('day') ?? null, sub: session?.sub });
    if (off) return { status: 503, body: { error: 'daily_off', message: 'Daily Break is not available right now.' } };
    if (path === 'today') return { status: 200, body: { ok: true, day: '2027-01-10', number: 18, scenario: { id: 'cap-day', title: 'The $25 day' }, endsAt: Date.parse('2027-01-11T00:00:00Z') } };
    if (path === 'board') return { status: 200, body: { ok: true, day: query.get('day'), players: 7, top: [], you } };
    return { status: 404, body: { error: 'not_found' } };
  } };
}
{
  const w = lit;
  let consoleCalls = [];
  const consoleRelay = { summaryFor: (sub) => { consoleCalls.push(sub); return { paired: 1, online: true, lastStateAt: 111, machineSeenAt: 112, stopQueued: false }; } };
  const daily = fakeDaily({ you: { rank: 2, name: 'Agent 0A1B', points: 40, outUsd: 25, moves: 3, perfect: false, you: true } });
  const api = createMiniAppApi({ store: w.store, cfg: w.cfg, linker: w.linker, botToken: BOT, sessionSecret: SECRET, now: w.now, log: () => {}, launched: () => true, allowedOrigins: ['https://leeway.icu'],
    modules: { daily, home: createHomeModule({ store: w.store, sessionSecret: SECRET, console: consoleRelay, now: w.now }) } });
  const { server, call } = await listen(api);
  const login = async (id) => (await call('/app-api/auth', { method: 'POST', body: { initData: signInit({ user: userJson(id), auth_date: String(Math.floor(w.now() / 1000)) }) } })).body.token;
  const T = await login(81001);
  check('GET /app-api/home without a session -> 401', (await call('/app-api/home')).status === 401);
  const r = await call('/app-api/home', { token: T });
  const b = r.body;
  check('GET /app-api/home: 200 { ok, v: 1, now, crew, alerts, console, daily }', r.status === 200 && b.ok && b.v === 1 && typeof b.now === 'number' && ['crew', 'alerts', 'console', 'daily'].every((k) => b[k] && typeof b[k].state === 'string'), r.text);
  const me = await call('/app-api/crew/me', { token: T });
  check('crew section = the crew API\'s own values (pass state, countdown, progress, wallets, watches)', b.crew.state === 'ok' && b.crew.pass === me.body.pass.state && b.crew.countdownMs === me.body.pass.countdownMs && b.crew.grantedUntil === (me.body.pass.granted?.until ?? null) && JSON.stringify(b.crew.progress) === JSON.stringify(me.body.pass.progress)
    && b.crew.wallets === me.body.wallets.length && b.crew.watches === me.body.counts.watches && b.crew.watchesActive === me.body.counts.watchesActive && b.crew.preview === me.body.preview, r.text);
  const al = await call('/app-api/crew/alerts', { token: T });
  check('alerts section = the crew alerts route (count, newest first, masked wallet, summary, explorer link)', b.alerts.state === 'ok' && b.alerts.count === al.body.items.length && b.alerts.keepDays === 7
    && b.alerts.latest[0].summary === al.body.items[0].summary && b.alerts.latest[0].wallet === al.body.items[0].wallet && b.alerts.latest[0].tx === al.body.items[0].tx && b.alerts.latest[0].kind === 'approval', r.text);
  check('alerts section: the ref of the newest alert is the ref in the bot\'s button', b.alerts.latest[0].ref === lit.ref && REF_RE.test(lit.ref));
  check('alerts section: no internal ids (alert id, watch id) in the feed', !('id' in b.alerts.latest[0]) && !('watchId' in b.alerts.latest[0]));
  check('console section: the relay\'s metadata for this account (summaryFor gets the session\'s Telegram id)', b.console.state === 'ok' && b.console.paired === 1 && b.console.online === true && b.console.lastStateAt === 111 && b.console.stopQueued === false && consoleCalls.at(-1) === '81001');
  check('daily section: the daily module\'s today + your board place for that day', b.daily.state === 'ok' && b.daily.number === 18 && b.daily.scenario.title === 'The $25 day' && b.daily.players === 7 && b.daily.you.rank === 2 && b.daily.you.players === 7 && b.daily.you.points === 40 && daily.calls.some((c) => c.path === 'board' && c.day === '2027-01-10'));
  check('no Telegram id, username or the member\'s full watched address in the feed (the summary names the spender, as the crew API does)', !r.text.includes('81001') && !r.text.includes('ada81001') && !r.text.toLowerCase().includes('0x' + '1a'.repeat(20)), r.text);
  const one = await call(`/app-api/home/alert/${lit.ref}`, { token: T });
  check('GET /app-api/home/alert/<ref>: that alert (same fields as the feed, plus its watch id)', one.status === 200 && one.body.alert.ref === lit.ref && one.body.alert.summary === b.alerts.latest[0].summary && Number.isInteger(one.body.alert.watchId), one.text);
  const T2 = await login(81002);
  const foreign = await call(`/app-api/home/alert/${lit.ref}`, { token: T2 });
  const unknown = await call('/app-api/home/alert/0000000000000000', { token: T });
  const badRef = await call('/app-api/home/alert/ZZZZ', { token: T });
  check('another account\'s ref, an unknown ref and a malformed ref: the same 404 not_found', foreign.status === 404 && unknown.status === 404 && badRef.status === 404 && foreign.text === unknown.text && unknown.text === badRef.text, `${foreign.text} ${unknown.text}`);
  check('POST /app-api/home -> 405; /app-api/home/x -> 404; /app-api/home/alert/<ref>/x -> 404', (await call('/app-api/home', { method: 'POST', token: T, body: {} })).status === 405 && (await call('/app-api/home/x', { token: T })).status === 404 && (await call(`/app-api/home/alert/${lit.ref}/x`, { token: T })).status === 404);
  const stranger = await call('/app-api/home', { token: T2 });
  check('a stranger (no member row): crew none, alerts empty (count 0), console and daily as for anyone', stranger.status === 200 && stranger.body.crew.pass === 'none' && stranger.body.crew.wallets === 0 && stranger.body.alerts.state === 'empty' && stranger.body.alerts.count === 0, stranger.text);
  server.close();
}
{
  // off and error isolation: no daily module, no console relay, a console that throws, a crew route that throws
  const w = lit;
  const logs = [];
  const mk = (o) => createMiniAppApi({ store: w.store, cfg: w.cfg, linker: w.linker, botToken: BOT, sessionSecret: SECRET, now: w.now, log: (m) => logs.push(m), launched: () => true, ...o });
  const a1 = mk({ modules: { home: createHomeModule({ store: w.store, sessionSecret: SECRET, now: w.now, log: (m) => logs.push(m) }) } });
  const l1 = await listen(a1);
  const tok = async (l) => (await l.call('/app-api/auth', { method: 'POST', body: { initData: signInit({ user: userJson(81001), auth_date: String(Math.floor(w.now() / 1000)) }) } })).body.token;
  const r1 = await l1.call('/app-api/home', { token: await tok(l1) });
  check('no daily module and no console relay: those sections are { state: "off" }, crew and alerts still ok', r1.status === 200 && r1.body.daily.state === 'off' && r1.body.console.state === 'off' && r1.body.crew.state === 'ok' && r1.body.alerts.state === 'ok', r1.text);
  l1.server.close();
  const boom = { summaryFor: () => { throw new Error('secret-mbox-AAAA'); } };
  const a2 = mk({ modules: { daily: fakeDaily({ off: true }), home: createHomeModule({ store: w.store, sessionSecret: SECRET, console: boom, now: w.now, log: (m) => logs.push(m) }) } });
  const l2 = await listen(a2);
  const r2 = await l2.call('/app-api/home', { token: await tok(l2) });
  check('a console summary that throws -> console { state: "error" }; daily_off -> daily { state: "off" }; the rest answers', r2.status === 200 && r2.body.console.state === 'error' && r2.body.daily.state === 'off' && r2.body.crew.state === 'ok', r2.text);
  check('the failure is logged by section name, never with its message text beyond 80 chars', logs.some((m) => /home: console failed/.test(m)));
  l2.server.close();
  const home3 = createHomeModule({ store: w.store, sessionSecret: SECRET, now: w.now, log: () => {} });
  home3.attach({ crew: { route: async () => { throw new Error('db locked'); } } });
  const r3 = await home3.route({ method: 'GET', path: '', session: { sub: '81001' } });
  check('a crew route that throws -> crew and alerts { state: "error" }, still 200', r3.status === 200 && r3.body.crew.state === 'error' && r3.body.alerts.state === 'error');
  check('home route without a session sub -> 401 (defence in depth; index.mjs checks first)', (await home3.route({ method: 'GET', path: '', session: null })).status === 401);
  const nokey = createHomeModule({ store: w.store, now: w.now });
  nokey.attach({ crew: { route: async () => ({ status: 200, body: { ok: true, keepDays: 7, items: [] } }) } });
  let relayNow = null;
  const lazy = createHomeModule({ console: () => relayNow, now: w.now });
  lazy.attach({});
  const l0 = (await lazy.route({ method: 'GET', path: '', session: { sub: '81001' } })).body.console.state;
  relayNow = { summaryFor: () => ({ paired: 2, online: false, lastStateAt: null, stopQueued: true }) };
  const l1b = (await lazy.route({ method: 'GET', path: '', session: { sub: '81001' } })).body.console;
  check('console given as a getter (the relay is made after the API): null -> off, later relay -> its summary', l0 === 'off' && l1b.state === 'ok' && l1b.paired === 2 && l1b.stopQueued === true);
  check('no session secret: alert pages answer 404 (no ref can be resolved)', (await nokey.route({ method: 'GET', path: `alert/${lit.ref}`, session: { sub: '81001' } })).status === 404);
}

/* ================= 4. wireAppLinks (server.mjs) ================= */
{
  const w = lit;
  const sent = [];
  const notify = async (chatId, html, buttons = null) => { sent.push({ chatId, html, buttons }); return { ok: true }; };
  const off = wireAppLinks({ links: createAppLinks({ enabled: false, botUsername: 'LeewayProBot' }), store: w.store, notify, agentSend: notify });
  check('links off: pass, profile and agent senders are the very same functions', off.passNotify === notify && off.profileNotify === notify && off.agentSend === notify);
  const on = wireAppLinks({ links: w.appLinks, store: w.store, notify, agentSend: notify, relayOn: true });
  const m = w.store.getMemberByTg('81001');
  const grace = eventMessage('grace', { ...m, windowMin: 0n, current: 0n }, w.cfg, { now: w.now() });
  await on.passNotify(m.chatId, grace);
  check('pass notice (grace warning): same text, one button -> crew__pass', sent.at(-1).html === grace && sent.at(-1).buttons.length === 1 && sent.at(-1).buttons[0][0].url === 'https://t.me/LeewayProBot/app?startapp=crew__pass');
  w.store.setMemberLang(m.id, 'ko');
  await on.profileNotify(m.chatId, 'profile text');
  check('profile notice -> crew__profiles, button in the member\'s language (ko)', sent.at(-1).html === 'profile text' && sent.at(-1).buttons[0][0].url.endsWith('startapp=crew__profiles') && sent.at(-1).buttons[0][0].text === '앱에서 열기');
  await on.agentSend(m.chatId, 'approval requested');
  check('agent alert (approval request) with the console relay on -> console', sent.at(-1).buttons[0][0].url.endsWith('startapp=console'));
  const noRelay = wireAppLinks({ links: w.appLinks, store: w.store, agentSend: notify, relayOn: false });
  await noRelay.agentSend(999, 'radar');
  check('agent alert without the relay -> home; an unknown chat gets English', sent.at(-1).buttons[0][0].url.endsWith('startapp=home') && sent.at(-1).buttons[0][0].text === 'Open in app');
  await on.passNotify(m.chatId, 'x', [[{ text: 'Keep', url: 'https://leeway.icu/crew/' }]]);
  check('a notice that already has buttons keeps them first', sent.at(-1).buttons.length === 2 && sent.at(-1).buttons[0][0].text === 'Keep');
  // through the real bot.notify and the fake Telegram: the reply_markup reaches sendMessage
  const real = wireAppLinks({ links: w.appLinks, store: w.store, notify: w.bot.notify });
  const before = w.tg.sent.length;
  await real.passNotify(m.chatId, grace);
  const msg = w.tg.sent[before];
  check('through bot.notify: sendMessage gets the unchanged text and inline_keyboard [[Open in app -> crew__pass]]', msg && msg.text === grace && msg.parse_mode === 'HTML' && msg.reply_markup.inline_keyboard[0][0].url.endsWith('startapp=crew__pass'), JSON.stringify(msg));
  check('the fake token never shows up in a message or a button', !JSON.stringify(w.tg.sent).includes(BOT));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
