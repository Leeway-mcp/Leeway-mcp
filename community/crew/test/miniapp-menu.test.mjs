// The way into the Mini App from @LeewayProBot (lib/miniapp/menu.mjs, CREW_MINIAPP_MENU=1): the default chat menu button
// set at start, idempotently, and the "Open Leeway" button under /start in private chats only. A fake Telegram Bot API
// keeps the menu button's state between runs and records every call. Offline: fake token, no network.
import { createCrewBot } from '../bot.mjs';
import { loadCrewConfig, HERE } from '../lib/config.mjs';
import { openStore } from '../lib/store.mjs';
import { DEFAULT_APP_URL, MENU_TEXT, checkAppUrl, createMiniAppMenu, miniAppMenuFromEnv } from '../lib/miniapp/menu.mjs';
import { createPublicCommands } from '../../probot/commands.mjs';
import { createSources } from '../../probot/sources.mjs';
import path from 'node:path';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const BOT_TOKEN = '987654321:MENU-BUTTON-TEST-TOKEN-never-log';

/**
 * A fake Bot API. `state.menu` is the bot's default menu button (Telegram's starts as {type:'commands'}); getUpdates
 * aborts the run, so run() returns after the first poll. `fail(method)` -> an error description, 'network' to throw.
 */
function fakeTelegram({ state = { menu: { type: 'commands' } }, fail = () => null } = {}) {
  const tg = { calls: [], state, ac: new AbortController() };
  tg.fetch = async (url, init = {}) => {
    const method = String(url).split('/').pop();
    const body = init.body ? JSON.parse(init.body) : {};
    tg.calls.push({ method, body });
    const err = fail(method, body);
    if (err === 'network') throw new TypeError('fetch failed');
    if (err) return { status: 400, json: async () => ({ ok: false, error_code: 400, description: err }) };
    let result = true;
    if (method === 'getMe') result = { id: 987654321, is_bot: true, username: 'LeewayProBot' };
    else if (method === 'getUpdates') { tg.ac.abort(); result = []; }
    else if (method === 'getChatMenuButton') result = tg.state.menu;
    else if (method === 'setChatMenuButton') tg.state.menu = body.menu_button;
    else if (method === 'sendMessage') result = { message_id: tg.calls.length };
    return { status: 200, json: async () => ({ ok: true, result }) };
  };
  tg.of = (m) => tg.calls.filter((c) => c.method === m);
  return tg;
}
const offline = async () => { throw new Error('offline'); };
const front = createPublicCommands({ sources: createSources({ fetchImpl: offline, readBurnsImpl: offline, rpcFetch: offline, crewLaunched: () => true }) });
const cfg = loadCrewConfig(path.join(HERE, 'config.json'), {});

function bot({ env = {}, tg = fakeTelegram(), withFront = true } = {}) {
  const logs = [];
  const { menu, warning } = miniAppMenuFromEnv(env);
  const store = openStore(':memory:', { cfg });
  const b = createCrewBot({ token: BOT_TOKEN, store, cfg: { ...cfg, botUsername: 'LeewayProBot' }, now: Date.now, log: (m) => logs.push(String(m)), fetchImpl: tg.fetch, front: withFront ? front : null, launched: () => true, setMenu: false, miniAppMenu: menu });
  return { b, tg, logs, menu, warning };
}
const run = async (o) => { const w = bot(o); await w.b.run({ signal: w.tg.ac.signal }); return w; };
const ON = { CREW_MINIAPP_MENU: '1' };
const WANT = { type: 'web_app', text: 'Open Leeway', web_app: { url: 'https://leeway.icu/app/' } };

/* ---------- the URL rule ---------- */
{
  check('default URL is https://leeway.icu/app/ and the button text is "Open Leeway"', DEFAULT_APP_URL === 'https://leeway.icu/app/' && MENU_TEXT === 'Open Leeway' && checkAppUrl(undefined).url === DEFAULT_APP_URL && checkAppUrl('').url === DEFAULT_APP_URL);
  const good = ['https://leeway.icu/app/', 'https://leeway.icu/app', 'https://staging.leeway.icu/app/', 'HTTPS://LEEWAY.ICU/app/'];
  check('accepted: https on leeway.icu or a subdomain', good.every((u) => checkAppUrl(u).url), good.filter((u) => !checkAppUrl(u).url).join(' '));
  const bad = ['http://leeway.icu/app/', 'https://evil.example/app/', 'https://leeway.icu.evil.example/app/', 'https://evilleeway.icu/app/', 'https://user@leeway.icu/app/',
    'https://leeway.icu:8443/app/', 'https://leeway.icu/app/?x=1', 'https://leeway.icu/app/#/home', 'javascript:alert(1)', 'not a url', 'tg://resolve?domain=x', 'https://leeway.icu./app/'];
  const through = bad.filter((u) => checkAppUrl(u).url);
  check(`refused: ${bad.length} bad URLs (http, other hosts, look-alikes, user, port, query, hash, other schemes)`, !through.length, through.join(' '));
  check('a bad CREW_MINIAPP_URL turns the flag off with a warning', (() => { const r = miniAppMenuFromEnv({ ...ON, CREW_MINIAPP_URL: 'http://leeway.icu/app/' }); return !r.menu.enabled && /must be https/.test(r.warning); })());
  check('flag off: no warning, even with a bad URL', (() => { const r = miniAppMenuFromEnv({ CREW_MINIAPP_URL: 'http://x' }); return !r.menu.enabled && r.warning === ''; })());
  check('only "1" turns it on', ['0', 'true', 'yes', '', ' 1'].every((v) => !miniAppMenuFromEnv({ CREW_MINIAPP_MENU: v }).menu.enabled) && miniAppMenuFromEnv(ON).menu.enabled);
}

/* ---------- start: flag off, on, already set, refused URL, API errors ---------- */
{
  const { tg } = await run();
  const methods = tg.calls.map((c) => c.method);
  check('flag off: no getChatMenuButton, no setChatMenuButton (the Menu button stays the commands list)', !methods.includes('getChatMenuButton') && !methods.includes('setChatMenuButton') && methods.at(-1) === 'getUpdates', methods.join(' '));
}
{
  const state = { menu: { type: 'commands' } };
  const first = await run({ env: ON, tg: fakeTelegram({ state }) });
  const m1 = first.tg.calls.map((c) => c.method);
  const sets = first.tg.of('setChatMenuButton');
  check('flag on: getChatMenuButton, then setChatMenuButton once, before polling', m1.join(' ') === 'getMe getChatMenuButton setChatMenuButton getUpdates', m1.join(' '));
  check('the set has no chat_id (every private chat) and is the web_app button on the app URL', sets.length === 1 && !('chat_id' in sets[0].body) && JSON.stringify(sets[0].body.menu_button) === JSON.stringify(WANT), JSON.stringify(sets[0]?.body));
  check('getChatMenuButton is asked for the default (no chat_id)', first.tg.of('getChatMenuButton').every((c) => !('chat_id' in c.body)));
  check('the log says it was set; the token is never in the log', first.logs.some((l) => /menu button set: "Open Leeway" -> https:\/\/leeway\.icu\/app\//.test(l)) && !first.logs.some((l) => l.includes(BOT_TOKEN)));
  const second = await run({ env: ON, tg: fakeTelegram({ state }) });
  const m2 = second.tg.calls.map((c) => c.method);
  check('restart with the button already set: nothing is set again', !m2.includes('setChatMenuButton') && m2.includes('getChatMenuButton') && second.logs.some((l) => /already "Open Leeway"/.test(l)), m2.join(' '));
  // set by hand in BotFather with the same text and URL: also left alone
  const byHand = await run({ env: ON, tg: fakeTelegram({ state: { menu: { ...WANT, web_app: { ...WANT.web_app } } } }) });
  check('set by hand to the same button: left alone', !byHand.tg.of('setChatMenuButton').length);
  const other = await run({ env: ON, tg: fakeTelegram({ state: { menu: { type: 'web_app', text: 'Play', web_app: { url: 'https://leeway.icu/app/' } } } }) });
  check('a different text or URL is replaced', other.tg.of('setChatMenuButton').length === 1 && other.tg.state.menu.text === 'Open Leeway');
  const custom = await run({ env: { ...ON, CREW_MINIAPP_URL: 'https://staging.leeway.icu/app/' } });
  check('CREW_MINIAPP_URL is used when set', custom.tg.of('setChatMenuButton')[0]?.body.menu_button.web_app.url === 'https://staging.leeway.icu/app/');
}
{
  const w = await run({ env: { ...ON, CREW_MINIAPP_URL: 'https://evil.example/app/' } });
  const methods = w.tg.calls.map((c) => c.method);
  check('bad URL: refused, no menu call at all, the bot polls', w.warning.includes('must be on leeway.icu') && !w.menu.enabled && !methods.includes('getChatMenuButton') && !methods.includes('setChatMenuButton') && methods.at(-1) === 'getUpdates', methods.join(' '));
}
for (const [name, fail, expectSet] of [
  ['setChatMenuButton answers 400', (m) => (m === 'setChatMenuButton' ? 'Bad Request: WEB_APP_URL_INVALID' : null), false],
  ['setChatMenuButton network error', (m) => (m === 'setChatMenuButton' ? 'network' : null), false],
  ['getChatMenuButton fails: set anyway', (m) => (m === 'getChatMenuButton' ? 'Bad Request: method not found' : null), true],
  ['both fail', (m) => (/ChatMenuButton$/.test(m) ? 'network' : null), false],
]) {
  let crashed = null; let w = null;
  try { w = await run({ env: ON, tg: fakeTelegram({ fail }) }); } catch (e) { crashed = e; }
  const methods = w?.tg.calls.map((c) => c.method) || [];
  const ok = !crashed && methods.at(-1) === 'getUpdates' && (expectSet ? w.tg.state.menu.type === 'web_app' : w.logs.some((l) => /setChatMenuButton failed/.test(l)));
  check(`API error does not crash (${name}): logged, the bot polls`, ok, crashed ? crashed.message : `${methods.join(' ')} | ${w?.logs.join(' / ')}`);
}
{
  // ensure() alone never throws, even when the API function itself throws synchronously
  const m = createMiniAppMenu({ enabled: true });
  const r = await m.ensure(() => { throw new Error('boom'); });
  check('ensure() never throws (a throwing api) -> "failed"', r === 'failed');
  check('ensure() off -> "off", no call', await createMiniAppMenu({ enabled: false }).ensure(() => { throw new Error('called'); }) === 'off');
}

/* ---------- /start: the button in private chats, never in groups ---------- */
let uid = 0;
const say = async (b, { chat, from = { id: 777, language_code: 'en' }, text }) => b.handleUpdate({ update_id: ++uid, message: { message_id: uid, chat, from, text } });
const lastSend = (tg) => tg.of('sendMessage').at(-1)?.body;
const allButtons = (body) => (body?.reply_markup?.inline_keyboard || []).flat();
const appButton = (body) => allButtons(body).find((x) => x.web_app);
{
  const { b, tg } = bot({ env: ON });
  await say(b, { chat: { id: 777, type: 'private' }, text: '/start' });
  const s = lastSend(tg);
  const kb = s?.reply_markup?.inline_keyboard || [];
  check('private /start: "Open Leeway" web_app button on the app URL, as the first row', kb[0]?.length === 1 && kb[0][0].text === 'Open Leeway' && kb[0][0].web_app?.url === 'https://leeway.icu/app/' && !kb[0][0].url, JSON.stringify(kb[0]));
  check('private /start: the quick-link keyboard is still there below it', kb.length > 1 && kb.slice(1).flat().every((x) => !x.web_app));
  check('exactly one web_app button', allButtons(s).filter((x) => x.web_app).length === 1);
  await say(b, { chat: { id: 778, type: 'private' }, from: { id: 778, language_code: 'zh-hans' }, text: '/start' });
  check('private /start in Chinese: the button text is translated', appButton(lastSend(tg))?.text === '打开 Leeway', appButton(lastSend(tg))?.text);
  await say(b, { chat: { id: 779, type: 'private' }, from: { id: 779, language_code: 'ko' }, text: '/start@LeewayProBot' });
  check('private /start@LeewayProBot in Korean: the button, translated', appButton(lastSend(tg))?.text === 'Leeway 열기', appButton(lastSend(tg))?.text);
  await say(b, { chat: { id: 777, type: 'private' }, text: '/start faq' });
  check('private "/start faq" deep link: the FAQ answer, no app button', !appButton(lastSend(tg)) && tg.of('sendMessage').length === 4);
  await say(b, { chat: { id: 777, type: 'private' }, text: '/help' });
  check('private /help: no app button (only /start carries it)', !appButton(lastSend(tg)));
  // groups: through the public front door, which never adds a web_app button (Telegram refuses them outside private chats)
  for (const [i, type] of ['group', 'supergroup'].entries()) {
    const before = tg.of('sendMessage').length;
    await say(b, { chat: { id: -100123 - i, type }, from: { id: 880 + i, language_code: 'en' }, text: '/start@LeewayProBot' });
    const sent = tg.of('sendMessage').slice(before).map((c) => c.body);
    check(`${type} /start: answered, without any web_app button`, sent.length === 1 && !sent.some((m) => appButton(m)), JSON.stringify(sent.map((m) => m.reply_markup)));
  }
  // /lang -> a language button shows /start again: it keeps the app button
  const before = tg.of('sendMessage').length;
  await b.handleUpdate({ update_id: ++uid, callback_query: { id: 'cq1', from: { id: 890, language_code: 'en' }, data: 'pb:lang:ko', message: { message_id: 1, chat: { id: 890, type: 'private' } } } });
  const sent = tg.of('sendMessage').slice(before).map((c) => c.body);
  check('/lang button -> /start in Korean: the app button, in Korean', sent.length === 1 && appButton(sent[0])?.text === 'Leeway 열기', JSON.stringify(sent.map((m) => m.reply_markup)));
}
{
  const { b, tg } = bot();
  await say(b, { chat: { id: 777, type: 'private' }, text: '/start' });
  check('flag off: private /start has no web_app button (unchanged)', tg.of('sendMessage').length === 1 && !appButton(lastSend(tg)));
}
{
  const { b, tg } = bot({ env: ON, withFront: false });
  await say(b, { chat: { id: 777, type: 'private' }, text: '/start' });
  check('without the front door (/start = /help): the button still comes', appButton(lastSend(tg))?.web_app?.url === 'https://leeway.icu/app/');
}
{
  const { b, tg } = bot({ env: { ...ON, CREW_MINIAPP_URL: 'http://leeway.icu/app/' } });
  await say(b, { chat: { id: 777, type: 'private' }, text: '/start' });
  check('bad URL: private /start has no web_app button', !appButton(lastSend(tg)));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
