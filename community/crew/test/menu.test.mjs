// The command menu of @LeewayProBot as the Crew service (crew/server.mjs) sets it at start: a fake Telegram Bot API
// records every call of run() until the first poll. Before the fix the service called only getMe and getUpdates, so the
// menu stayed empty in every language. Offline: no token, no network.
import { COMMANDS, createCrewBot, crewMenus } from '../bot.mjs';
import { PUBLIC_MENU_COMMANDS, createPublicCommands } from '../../probot/commands.mjs';
import { createSources } from '../../probot/sources.mjs';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const BOT_TOKEN = '987654321:MENU-TEST-TOKEN-never-log';
const HAN = /[一-鿿]/; const HANGUL = /[가-힯]/;

/** A fake Bot API: answers getMe as @LeewayProBot, records every call, aborts the run on the first getUpdates. */
function fakeTelegram({ fail = () => null } = {}) {
  const tg = { calls: [], ac: new AbortController() };
  tg.fetch = async (url, init = {}) => {
    const method = String(url).split('/').pop();
    const body = init.body ? JSON.parse(init.body) : {};
    tg.calls.push({ method, body });
    const err = fail(method, body);
    if (err) return { status: 400, json: async () => ({ ok: false, error_code: 400, description: err }) };
    if (method === 'getUpdates') tg.ac.abort();
    const result = method === 'getMe' ? { id: 987654321, is_bot: true, username: 'LeewayProBot' } : method === 'getUpdates' ? [] : true;
    return { status: 200, json: async () => ({ ok: true, result }) };
  };
  return tg;
}
const offline = async () => { throw new Error('offline'); };
const front = createPublicCommands({ sources: createSources({ fetchImpl: offline, readBurnsImpl: offline, rpcFetch: offline, crewLaunched: () => true }) });
const store = { meta: { get: () => null, set: () => {} } };
async function start({ launched = () => true, withFront = true, fail, setMenu } = {}) {
  const tg = fakeTelegram({ fail }); const logs = [];
  const bot = createCrewBot({ token: BOT_TOKEN, store, cfg: { botUsername: 'LeewayProBot' }, now: Date.now, log: (m) => logs.push(String(m)), fetchImpl: tg.fetch, ownerId: '4242', front: withFront ? front : null, launched, setMenu });
  await bot.run({ signal: tg.ac.signal });
  return { tg, logs, menus: tg.calls.filter((c) => c.method === 'setMyCommands').map((c) => c.body), sent: tg.calls.filter((c) => c.method === 'sendMessage').map((c) => c.body) };
}
const find = (menus, type, lang) => menus.find((m) => m.scope?.type === type && (m.language_code || 'en') === lang);
const names = (m) => m?.commands.map((c) => c.command) || [];
const crew = COMMANDS.map((c) => c.slice(1)).filter((c) => c !== 'help');

/* ---------- the launched service with the public front door (production) ---------- */
{
  const { tg, menus, logs } = await start();
  const order = tg.calls.map((c) => c.method);
  check('start: getMe, then the menus, then polling', order[0] === 'getMe' && order.at(-1) === 'getUpdates' && order.slice(1, -1).every((m) => m === 'setMyCommands'), order.join(' '));
  check('9 setMyCommands calls: en (no language_code), zh, ko x default, all_private_chats, all_group_chats', menus.length === 9
    && ['en', 'zh', 'ko'].every((l) => ['default', 'all_private_chats', 'all_group_chats'].every((s) => find(menus, s, l))) && menus.every((m) => m.language_code !== 'en'));
  check('no deleteMyCommands, no setChatMenuButton (the Menu button stays the commands list)', !order.includes('deleteMyCommands') && !order.includes('setChatMenuButton'));
  for (const lang of ['en', 'zh', 'ko']) {
    const priv = find(menus, 'all_private_chats', lang); const grp = find(menus, 'all_group_chats', lang); const def = find(menus, 'default', lang);
    console.log(`  ${lang} private: ${names(priv).join(' ')}\n  ${lang} groups:  ${names(grp).join(' ')}`);
    check(`${lang}: private chats list /start, every Crew Pass command and every public one, each once`, names(priv)[0] === 'start' && [...crew, ...PUBLIC_MENU_COMMANDS].every((c) => names(priv).includes(c)) && new Set(names(priv)).size === names(priv).length, names(priv).join(' '));
    check(`${lang}: groups and the default scope list the public commands only`, names(grp).join() === PUBLIC_MENU_COMMANDS.join() && names(def).join() === PUBLIC_MENU_COMMANDS.join());
  }
  // what Telegram accepts (one bad entry fails the whole call): 1 to 100 commands, ^[a-z0-9_]{1,32}$, description 1..256
  const bad = menus.flatMap((m) => m.commands.filter((c) => !/^[a-z0-9_]{1,32}$/.test(c.command) || typeof c.description !== 'string' || !c.description.trim() || c.description.length > 256 || /^menu\./.test(c.description)));
  check('every command is valid for Telegram and has a real description (no empty text, no raw i18n key)', !bad.length && menus.every((m) => m.commands.length >= 1 && m.commands.length <= 100), JSON.stringify(bad.slice(0, 3)));
  check('zh and ko descriptions are in Chinese and Korean', menus.filter((m) => m.language_code === 'zh').every((m) => m.commands.some((c) => HAN.test(c.description))) && menus.filter((m) => m.language_code === 'ko').every((m) => m.commands.some((c) => HANGUL.test(c.description))));
  check('the log says the menu was set; the token never appears in it', logs.some((l) => /command menu set: 9 lists/.test(l)) && !logs.some((l) => l.includes(BOT_TOKEN)));
  check('crewMenus() is what start sends', JSON.stringify(crewMenus({ front: true, launched: true })) === JSON.stringify(menus));
}

/* ---------- before the launch switch: no Crew Pass commands in the menu (they answer "coming soon") ---------- */
{
  const { menus } = await start({ launched: () => false });
  check('not launched: private chats list the public commands only', ['en', 'zh', 'ko'].every((l) => names(find(menus, 'all_private_chats', l)).join() === PUBLIC_MENU_COMMANDS.join()));
}

/* ---------- without the public front door: the Crew Pass commands and /help ---------- */
{
  const { menus } = await start({ withFront: false });
  check('no front door: private chats list the Crew Pass commands and /help; groups /help', names(find(menus, 'all_private_chats', 'en')).join() === [...crew, 'help'].join() && names(find(menus, 'all_group_chats', 'ko')).join() === 'help');
}

/* ---------- a failing call is not silent, and the bot still runs ---------- */
{
  const { tg, logs, sent } = await start({ fail: (m, b) => (m === 'setMyCommands' && b.language_code === 'ko' ? 'Bad Request: BOT_COMMAND_DESCRIPTION_INVALID' : null) });
  check('a rejected list: logged with its scope and language, the owner is told, polling goes on', logs.filter((l) => /setMyCommands failed \(.*\/ko: .*DESCRIPTION_INVALID/.test(l)).length === 3
    && sent.length === 1 && String(sent[0].chat_id) === '4242' && /3 of 9 setMyCommands calls failed/.test(sent[0].text) && tg.calls.at(-1).method === 'getUpdates');
}

/* ---------- opt-out ---------- */
{
  const { tg } = await start({ setMenu: false });
  check('setMenu: false leaves the menu alone', !tg.calls.some((c) => c.method === 'setMyCommands'));
}

console.log(failed ? `\n${failed} menu check(s) failed, ${passed} passed` : `\ncrew menu: all ${passed} checks passed`);
process.exit(failed ? 1 : 0);
