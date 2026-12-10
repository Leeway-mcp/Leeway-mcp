// @LeewayProBot chat guard (probot/chatguard.mjs): every feature, the false positives it must not have on normal chat,
// its rate limits, off by default, a bot without admin rights, no DM ever, token- and text-free logs, and the same guard
// inside the Crew Pass runner. Offline: a fake Bot API (sendMessage, deleteMessage, getChatMember, restrictChatMember,
// getChat, editMessageReplyMarkup, answerCallbackQuery, getUpdates); no network, nothing written outside a temp dir.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOKEN } from '../../burns/snapshot.mjs';
import { createPublicCommands } from '../commands.mjs';
import { createProBot } from '../bot.mjs';
import {
  GUARD_LIMITS, GUARD_TEXT, createChatGuard, createChatGuardFromEnv, detectSecret, extractLinks, fakeContractMention, hasHexKey,
  hasMnemonic, linkVerdict, parseGuardConfig, scanMessageLinks, skeleton, staffTerm, tgUsernameVerdict, validMnemonic, welcomeText,
} from '../chatguard.mjs';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 700)}` : ''}`); if (cond) passed++; else failed++; };
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-chatguard-'));

const BOT_TOKEN = '7123456789:AAguard-SECRET-token-never-in-logs_xyz';
const BOT_ID = 7123456789;
const GROUP = '-1006025932458'; // the community group @leewaymcpchat
const OTHER = '-1001111111111'; // a group the bot is in but the guard is not enabled for
const OWNER = '555000111';
const STAFF = 42;
const ADMIN = 900100; const MEMBER = 900200; const NEWBIE = 900300; const SCAMMER = 900400;
const OTHER_TOKEN_ADDR = '0x1234567890abcdef1234567890abcdef12345678';
const USDT = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
const SEED12 = 'legal winner thank year wave sausage worth useful legal winner thank yellow'; // BIP-39 test vector (valid)
const SEED24 = `${'abandon '.repeat(23)}art`; // valid 24-word vector
const SEED12_BAD = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon'; // bad checksum
const KEY = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'; // the well-known example key (no funds)
const TXH = `0x${'9f3c2a'.repeat(10)}a1b2`; // a 64-hex tx hash

let clock = Date.parse('2026-12-11T12:00:00Z');
const now = () => clock;
const nowSec = () => Math.floor(clock / 1000);
const advance = (ms) => { clock += ms; };

/* ---------- the fake Bot API ---------- */
const ALL_SENDS = []; // every sendMessage of every fake, for the no-DM check
const ALL_CALLS = [];
function makeTg({ bot = 'admin', admins = [ADMIN], deleteFails = false, memberFails = false } = {}) {
  const tg = { calls: [], updates: [], nextId: 5000, deleteFails, memberFails, chatPermissions: { can_send_messages: true, can_send_photos: true, can_invite_users: true } };
  tg.botMember = bot === 'admin' ? { status: 'administrator', can_delete_messages: true, can_restrict_members: true }
    : bot === 'admin-nodelete' ? { status: 'administrator', can_delete_messages: false, can_restrict_members: false }
      : { status: 'member' };
  tg.admins = new Set(admins.map(String));
  tg.fetch = async (url, init = {}) => {
    const method = url.split('/').pop(); const body = JSON.parse(init.body || '{}');
    const call = { method, body, url }; tg.calls.push(call); ALL_CALLS.push(call);
    const ok = (result) => ({ status: 200, json: async () => ({ ok: true, result }) });
    const bad = (description, status = 400) => ({ status, json: async () => ({ ok: false, description }) });
    switch (method) {
      case 'getMe': return ok({ id: BOT_ID, is_bot: true, username: 'LeewayProBot' });
      case 'getUpdates': return ok(tg.updates.splice(0));
      case 'sendMessage': ALL_SENDS.push(body); return ok({ message_id: ++tg.nextId, chat: { id: Number(body.chat_id) }, date: nowSec(), text: body.text });
      case 'deleteMessage': return tg.deleteFails ? bad("Bad Request: message can't be deleted") : ok(true);
      case 'getChatMember': {
        if (tg.memberFails) return bad('Bad Request: chat not found');
        if (Number(body.user_id) === BOT_ID) return ok({ user: { id: BOT_ID, is_bot: true }, ...tg.botMember });
        return ok({ user: { id: body.user_id }, status: tg.admins.has(String(body.user_id)) ? 'administrator' : 'member' });
      }
      case 'restrictChatMember': return tg.botMember.can_restrict_members ? ok(true) : bad('Bad Request: not enough rights to restrict/unrestrict chat member');
      case 'getChat': return ok({ id: Number(body.chat_id), type: 'supergroup', permissions: tg.chatPermissions });
      case 'editMessageReplyMarkup': case 'answerCallbackQuery': case 'setMyCommands': return ok(true);
      default: return bad(`unexpected method ${method}`, 404);
    }
  };
  tg.of = (method) => tg.calls.filter((c) => c.method === method).map((c) => c.body);
  tg.sent = () => tg.of('sendMessage');
  tg.clear = () => { tg.calls.length = 0; };
  return tg;
}

/* ---------- a front door without network (only /ca and /guard are used) ---------- */
const sources = {
  crewLaunched: () => false, burns: async () => null, round: () => null, roundStatusAt: () => ({ key: 'soon' }), release: async () => null,
  guard: () => ({ chrome: '0.4.2', firefox: '0.4.2', repo: '0.4.2' }),
};

let uid = 1; let mid = 100;
const user = (id, first = 'Sam', extra = {}) => ({ id, is_bot: false, first_name: first, ...extra });
const msgOf = (chatId, from, text, extra = {}) => ({ message_id: ++mid, chat: { id: Number(chatId), type: 'supergroup', title: 'Leeway' }, from, date: nowSec(), ...(text !== null ? { text } : {}), ...extra });
function mk(env = {}, tgOpts = {}) {
  const tg = makeTg(tgOpts); const logs = [];
  const chatGuard = createChatGuardFromEnv({ env: { PROBOT_GUARD_CHATS: GROUP, CREW_OWNER_ID: OWNER, PROBOT_GUARD_STAFF: String(STAFF), ...env }, now, log: (m) => logs.push(String(m)) });
  const front = createPublicCommands({ sources, now, chatGuard });
  const bot = createProBot({ token: BOT_TOKEN, front, fetchImpl: tg.fetch, now, log: (m) => logs.push(String(m)), username: 'LeewayProBot', animations: false, setMenu: false });
  const say = (chatId, from, text, extra) => bot.handleUpdate({ update_id: ++uid, message: msgOf(chatId, from, text, extra) });
  const edit = (chatId, from, text, extra) => bot.handleUpdate({ update_id: ++uid, edited_message: { ...msgOf(chatId, from, text, extra), edit_date: nowSec() } });
  const join = (chatId, members, adder = null) => bot.handleUpdate({ update_id: ++uid, message: msgOf(chatId, adder || members[0], null, { new_chat_members: members }) });
  const memberUpdate = (chatId, u, from = u, oldStatus = 'left', newStatus = 'member') => bot.handleUpdate({ update_id: ++uid, chat_member: { chat: { id: Number(chatId), type: 'supergroup' }, from, date: nowSec(), old_chat_member: { status: oldStatus, user: u }, new_chat_member: { status: newStatus, user: u } } });
  const press = (chatId, from, data, messageId = 1) => bot.handleUpdate({ update_id: ++uid, callback_query: { id: `cq${++uid}`, from, data, message: { message_id: messageId, chat: { id: Number(chatId), type: 'supergroup' } } } });
  return { tg, bot, logs, guard: chatGuard, say, edit, join, memberUpdate, press };
}
const ALL_LOGS = [];
const finish = (w) => { ALL_LOGS.push(...w.logs); };

/* =========================================================================================================== */
/* pure detection                                                                                              */
/* =========================================================================================================== */
check('validMnemonic: BIP-39 vectors pass (12 "about", "legal winner…yellow", 24 "art"), a bad checksum and wrong sizes fail',
  validMnemonic(`${'abandon '.repeat(11)}about`.split(' ')) && validMnemonic(SEED12.split(' ')) && validMnemonic(SEED24.split(' '))
  && validMnemonic(`${'zoo '.repeat(11)}wrong`.split(' ')) && !validMnemonic(SEED12_BAD.split(' ')) && !validMnemonic(SEED12.split(' ').slice(0, 11)) && !validMnemonic([...SEED12.split(' '), 'zoo']));
check('hasMnemonic: numbered, a label word in front, a word after, upper case, one word per line, dashes',
  hasMnemonic(SEED12) && hasMnemonic(`seed: ${SEED12.split(' ').map((w, i) => `${i + 1}. ${w}`).join(' ')}`) && hasMnemonic(`my wallet ${SEED12} pls`)
  && hasMnemonic(SEED12.toUpperCase()) && hasMnemonic(SEED12.split(' ').join('\n')) && hasMnemonic(SEED12.split(' ').join('-')) && hasMnemonic(SEED24));
check('hasMnemonic: not a bad checksum, not 11 words, not 13 dictionary words with no valid 12-window, not a 30-word run',
  !hasMnemonic(SEED12_BAD) && !hasMnemonic(SEED12.split(' ').slice(0, 11).join(' ')) && !hasMnemonic(`${SEED12_BAD} abandon`) && !hasMnemonic(`${SEED12} ${SEED12} ${SEED12.split(' ').slice(0, 6).join(' ')}`));
check('hasHexKey: a bare 64-hex key, and 0x… with "private key"',
  hasHexKey(KEY) && hasHexKey(`here ${KEY} thanks`) && hasHexKey(`my private key is 0x${KEY}`) && hasHexKey(`pk: 0x${KEY}`) && detectSecret(KEY) === 'key' && detectSecret(SEED12) === 'seed');
check('hasHexKey: not a 0x tx hash, not a tx hash in an explorer link, not a bare hash with "tx", not a pool id link, not all letters',
  !hasHexKey(`my buy went through ${TXH}`) && !hasHexKey(`https://robinhoodchain.blockscout.com/tx/${TXH}`) && !hasHexKey(`tx ${TXH.slice(2)}`)
  && !hasHexKey('chart https://www.geckoterminal.com/robinhood/pools/0xd81560543a5221a49e12267ba4032fd05d58ba0bcd348156cecbbe0410084552')
  && !hasHexKey('a'.repeat(64)) && !hasHexKey(`txid: ${KEY}`) && detectSecret(`the hash is ${TXH}`) === null);
check('fakeContractMention: another 0x address with CA / contract / token / buy wording',
  fakeContractMention(`CA: ${OTHER_TOKEN_ADDR}`) && fakeContractMention(`new contract ${OTHER_TOKEN_ADDR} migrate now`) && fakeContractMention(`buy here https://dexscreener.com/robinhood/${OTHER_TOKEN_ADDR}`)
  && fakeContractMention(`Leeway token v2 → ${OTHER_TOKEN_ADDR.toUpperCase().replace('0X', '0x')}`) && fakeContractMention(`old CA ${TOKEN}, NEW CA ${OTHER_TOKEN_ADDR}`));
check('fakeContractMention: not the real token, not other addresses without the wording, not wording only inside a link, not a tx hash',
  !fakeContractMention(`CA ${TOKEN}`) && !fakeContractMention(`CA ${TOKEN.toUpperCase().replace('0X', '0x')}`) && !fakeContractMention(`${USDT} is USDT on mainnet, ${OTHER_TOKEN_ADDR} is my cold wallet`)
  && !fakeContractMention(`https://robinhoodchain.blockscout.com/token/${OTHER_TOKEN_ADDR}`) && !fakeContractMention('what is the contract address?') && !fakeContractMention(`buy tx ${TXH}`));
{
  const pos = ['Leeway Support', 'LEEWAY', 'Lееwаy', 'ᴀᴅᴍɪɴ', 'adm1n', 'Leeway_Admin', 'Crypto Mod', 'The Mods', 'Official Help', 'Support Desk', 'Dream Team', 'A D M I N', 'TeamLeeway', 'Leway Official', 'helpdesk24', 'Админ чата', 'L e e w a y'];
  const neg = ['Alice', 'badminton club', 'Modern Art', 'Steam fan', 'moderately bullish', 'BTC supporter', 'Ivan', 'Mohammed', 'Teamviewer guy', 'Commodore', 'Sam', 'Иван Петров', 'Leah Way', 'Deadmind'];
  const p = pos.map((n) => [n, staffTerm(n)]); const n = neg.map((x) => [x, staffTerm(x)]);
  check('staffTerm: Leeway / admin / support / mod / team / official, folded (case, homoglyphs, small caps, digits, spacing, Russian)', p.every(([, t]) => t), JSON.stringify(p.filter(([, t]) => !t)));
  check('staffTerm: ordinary names are not flagged (badminton, Modern, Steam, supporter, Teamviewer, Commodore, Leah Way)', n.every(([, t]) => !t), JSON.stringify(n.filter(([, t]) => t)));
  check('skeleton: homoglyphs and digits fold to the same letters', skeleton('Lееwаy') === skeleton('leeway') && skeleton('ADM1N') === skeleton('admin') && skeleton('𝐋𝐞𝐞𝐰𝐚𝐲') === skeleton('leeway'));
}
{
  const cyr = new URL('http://lееway.icu/claim').hostname; // Cyrillic е -> punycode
  const bad = [
    ['https://telegra.ph/Leeway-Airdrop-Claim-12-10', 'telegraph-lure'], ['https://telegra.ph/Connect-Wallet-12-01', 'telegraph-lure'],
    [`http://${cyr}/claim`, 'punycode-lookalike'], ['http://xn--lway-v4da.icu', 'punycode-lookalike'], ['https://leway.icu', 'typosquat'], ['leevvay.icu', 'lookalike'],
    ['https://1eeway.icu', 'lookalike'], ['leeway-claim.com', 'lookalike'], ['https://leeway-airdrop.xyz/connect', 'lookalike'], ['app-leeway.icu', 'lookalike'],
    ['leeway.icu.claim-now.xyz', 'lookalike'], ['https://leewayicu.com', 'lookalike'], ['t.me/LeewaySupport', 'fake-support'], ['https://t.me/leeway_mcp', 'tg-lookalike'],
    ['https://t.me/leewaymcpchat1', 'tg-lookalike'],
  ];
  const good = ['https://leeway.icu', 'https://leeway.icu/docs.html', 'docs.leeway.icu', 'https://github.com/Leeway-mcp/Leeway-mcp', 'https://www.npmjs.com/package/leeway-mcp',
    'https://t.me/leewaymcp', 'https://t.me/+j7N96cmnZ24yMGQ1', 'https://t.me/LeewayProBot', 'https://telegra.ph/My-trip-to-Lisbon-12-01', 'leewayhertz.com',
    'https://robinhoodchain.blockscout.com/token/0x5be29ba60b02e87e50c50b7a75b28cba204ab986', 'https://dexscreener.com/robinhood/0xd815', 'https://x.com/Leewayicu', 'https://youtube.com/watch?v=abc'];
  const b = bad.map(([u, r]) => [u, linkVerdict(u), r]); const g = good.map((u) => [u, linkVerdict(u)]);
  check('linkVerdict: telegra.ph wallet lures, punycode / typo / claim look-alikes of leeway.icu, fake Leeway support on t.me', b.every(([, got, want]) => got === want), JSON.stringify(b.filter(([, got, want]) => got !== want)));
  check('linkVerdict: leeway.icu, GitHub, npm, the official t.me links, an ordinary telegra.ph post, other projects, explorers are fine', g.every(([, v]) => v === null), JSON.stringify(g.filter(([, v]) => v)));
  check('linkVerdict: "https://leeway.icu@evil.example" (the user-name trick) → flagged; a hidden link that shows "leeway.icu" but opens another site → flagged',
    linkVerdict('https://leeway.icu@evil.example/claim') === 'userinfo-lookalike' && linkVerdict('https://user@example.com') === null
    && scanMessageLinks({ text: 'official site: leeway.icu', entities: [{ type: 'text_link', offset: 15, length: 10, url: 'https://evil.example/x' }] })?.reason === 'masked-link'
    && scanMessageLinks({ text: 'Leeway docs', entities: [{ type: 'text_link', offset: 0, length: 11, url: 'https://leeway.icu/docs.html' }] }) === null
    && scanMessageLinks({ text: 'Leeway repo', entities: [{ type: 'text_link', offset: 0, length: 11, url: 'https://github.com/Leeway-mcp/Leeway-mcp' }] }) === null
    && scanMessageLinks({ text: 'claim: https://leeway.icu/claim', entities: [{ type: 'text_link', offset: 7, length: 24, url: 'https://evil.example/claim' }] })?.reason === 'masked-link'
    && scanMessageLinks({ text: 'Leeway on X', entities: [{ type: 'text_link', offset: 0, length: 11, url: 'https://x.com/Leewayicu/status/1' }] }) === null);
  check('linkVerdict: PROBOT_GUARD_DENY domains and their subdomains', linkVerdict('https://sub.evil.example/x', '', ['evil.example']) === 'denylist' && linkVerdict('https://notevil.example', '', ['evil.example']) === null);
  check('tgUsernameVerdict: @Leeway_Support and @LeewayAdminDesk; not @leewaymcp or @alice_dev', tgUsernameVerdict('Leeway_Support') === 'fake-support' && tgUsernameVerdict('LeewayAdminDesk') === 'fake-support' && !tgUsernameVerdict('leewaymcp') && !tgUsernameVerdict('alice_dev'));
  const ent = { text: 'claim your reward here', entities: [{ type: 'text_link', offset: 0, length: 5, url: 'https://leeway-rewards.app/claim' }] };
  check('extractLinks: hidden text_link urls, url entities and bare hosts in text and captions', extractLinks(ent).includes('https://leeway-rewards.app/claim') && extractLinks({ caption: 'see leeway-claim.com now' }).includes('leeway-claim.com') && scanMessageLinks(ent)?.reason === 'lookalike');
  check('scanMessageLinks: a fake support @mention counts like a t.me link', scanMessageLinks({ text: 'DM @Leeway_Support for help with your wallet' })?.reason === 'fake-support (mention)' && scanMessageLinks({ text: 'ask @alice or @leewaymcp' }) === null);
}

/* ---------- config and off by default ---------- */
{
  const c0 = parseGuardConfig({});
  check('off by default: no PROBOT_GUARD_CHATS → disabled, createChatGuardFromEnv → null', c0.enabled === false && c0.chats.length === 0 && createChatGuardFromEnv({ env: {} }) === null);
  const errs = [];
  const c1 = parseGuardConfig({ PROBOT_GUARD_CHATS: '12345678, -100abc, -1006025932458', PROBOT_GUARD_STAFF: '42, -5, x', PROBOT_GUARD_LINKS: 'maybe', PROBOT_GUARD_NEW_HOURS: '0', PROBOT_GUARD_DENY: 'evil.example, leeway.icu, not_a_domain', CREW_OWNER_ID: '12ab' });
  check('config: a user id (positive) is never a guard chat; bad staff ids, links mode, hours and denied domains are reported and dropped; leeway.icu cannot be denied',
    c1.chats.length === 1 && c1.chats[0] === GROUP && c1.staff.size === 1 && c1.staff.has('42') && c1.links === 'new' && c1.newMemberMs === 24 * 3_600_000
    && c1.deny.join() === 'evil.example' && c1.ownerId === '' && c1.errors.length === 8, JSON.stringify(c1.errors));
  const onlyUser = createChatGuardFromEnv({ env: { PROBOT_GUARD_CHATS: '555000111' }, log: (m) => errs.push(m) });
  check('config: PROBOT_GUARD_CHATS with only a user id → stays off (and says why)', onlyUser === null && errs.some((e) => /not a group chat id/.test(e)));
  const c2 = parseGuardConfig({ PROBOT_GUARD_CHATS: GROUP, PROBOT_GUARD_RESTRICT: '1', PROBOT_GUARD_LINKS: 'all', PROBOT_GUARD_NEW_HOURS: '48', PROBOT_GUARD_WELCOME: '0', PROBOT_GUARD_CA: 'off', PROBOT_GUARD_NAMES: 'no' });
  check('config: restrict, links all, 48 h, welcome/CA/names off', c2.restrict && c2.links === 'all' && c2.newMemberMs === 48 * 3_600_000 && !c2.welcome && !c2.ca && !c2.names);
}
{
  // a bot without the guard: nothing in groups changes (seed, join, scam link, fake CA: no call at all)
  const tg = makeTg();
  const front = createPublicCommands({ sources, now });
  const bot = createProBot({ token: BOT_TOKEN, front, fetchImpl: tg.fetch, now, log: () => {}, username: 'LeewayProBot', animations: false, setMenu: false });
  await bot.handleUpdate({ update_id: ++uid, message: msgOf(GROUP, user(MEMBER), SEED12) });
  await bot.handleUpdate({ update_id: ++uid, message: msgOf(GROUP, user(NEWBIE), null, { new_chat_members: [user(NEWBIE, 'Leeway Support')] }) });
  await bot.handleUpdate({ update_id: ++uid, message: msgOf(GROUP, user(NEWBIE), 'claim https://telegra.ph/Leeway-Airdrop-Claim-1') });
  await bot.handleUpdate({ update_id: ++uid, message: msgOf(GROUP, user(MEMBER), `CA ${OTHER_TOKEN_ADDR}`) });
  await bot.handleUpdate({ update_id: ++uid, edited_message: msgOf(GROUP, user(MEMBER), KEY) });
  await bot.handleUpdate({ update_id: ++uid, chat_member: { chat: { id: Number(GROUP), type: 'supergroup' }, from: user(SCAMMER), date: nowSec(), old_chat_member: { status: 'left', user: user(SCAMMER) }, new_chat_member: { status: 'member', user: user(SCAMMER, 'Admin') } } });
  await bot.handleUpdate({ update_id: ++uid, message: msgOf(GROUP, user(ADMIN), '/warn', { reply_to_message: { message_id: 1, from: user(MEMBER) } }) });
  await bot.pollOnce({ timeout: 0 });
  const gu = tg.of('getUpdates')[0];
  check('off by default: without PROBOT_GUARD_CHATS the bot makes no call for seeds, joins, links, addresses, edits, chat_member or /warn',
    tg.calls.filter((c) => c.method !== 'getUpdates').length === 0, JSON.stringify(tg.calls.map((c) => c.method)));
  check('off by default: getUpdates asks only for message and callback_query (no edits, no chat_member)', JSON.stringify(gu.allowed_updates) === '["message","callback_query"]', JSON.stringify(gu));
}
{
  // guard on for GROUP only: the same in another group → no call at all
  const w = mk();
  await w.say(OTHER, user(MEMBER), SEED12);
  await w.join(OTHER, [user(SCAMMER, 'Leeway Support')]);
  await w.say(OTHER, user(MEMBER), `CA ${OTHER_TOKEN_ADDR}`);
  await w.edit(OTHER, user(MEMBER), KEY);
  await w.memberUpdate(OTHER, user(SCAMMER, 'Admin'));
  await w.press(OTHER, user(ADMIN), `cg:ok:${SCAMMER}`);
  advance(6 * 60_000); await w.bot.guardTick();
  check('never acts in other chats: a guard for one group makes no call in another group (seed, join, CA, edit, chat_member, approve button, tick)',
    w.tg.calls.filter((c) => c.method !== 'answerCallbackQuery').length === 0, JSON.stringify(w.tg.calls.map((c) => [c.method, c.body.chat_id])));
  await w.bot.pollOnce({ timeout: 0 });
  check('guard on: getUpdates also asks for edited_message and chat_member', JSON.stringify(w.tg.of('getUpdates')[0].allowed_updates) === '["message","callback_query","edited_message","chat_member"]');
  finish(w);
}

/* =========================================================================================================== */
/* seed phrases and private keys                                                                               */
/* =========================================================================================================== */
{
  const w = mk();
  const m1 = await w.say(GROUP, user(MEMBER, 'Bob'), `help, is this right? ${SEED12}`);
  const del = w.tg.of('deleteMessage'); const s = w.tg.sent();
  check('seed phrase in the group → the message is deleted', del.length === 1 && del[0].chat_id === GROUP && del[0].message_id === mid, JSON.stringify(del));
  check('…and a short warning is posted: "Never share a seed phrase or private key. Admins never DM first."', s.length === 1 && s[0].chat_id === GROUP && s[0].text.includes(GUARD_TEXT.secret) && !s[0].reply_parameters && /tg:\/\/user\?id=900200/.test(s[0].text), JSON.stringify(s));
  check('…the bot checked its own rights with getChatMember (can_delete_messages)', w.tg.of('getChatMember').some((b) => b.user_id === BOT_ID));
  check('…nothing else answers it (no hello, no reply)', m1 === null);
  const warnId = w.tg.nextId;
  w.tg.clear();
  advance(30_000); await w.bot.guardTick();
  check('the warning stays for now (30 s)', w.tg.of('deleteMessage').length === 0);
  advance(31_000); await w.bot.guardTick();
  check('…and is deleted after about 60 s', w.tg.of('deleteMessage').length === 1 && w.tg.of('deleteMessage')[0].message_id === warnId);
  w.tg.clear();
  await w.say(GROUP, user(MEMBER), KEY);
  check('a 64-hex private key → deleted and warned', w.tg.of('deleteMessage').length === 1 && w.tg.sent().length === 1);
  w.tg.clear();
  await w.say(GROUP, user(MEMBER), SEED24);
  check('rate limit: another secret within 30 s → still deleted, no second warning', w.tg.of('deleteMessage').length === 1 && w.tg.sent().length === 0);
  w.tg.clear(); advance(31_000);
  await w.say(GROUP, user(MEMBER), null, { photo: [{ file_id: 'x' }], caption: SEED12 });
  check('a seed phrase in a photo caption → deleted and warned', w.tg.of('deleteMessage').length === 1 && w.tg.sent().length === 1);
  w.tg.clear(); advance(31_000);
  await w.edit(GROUP, user(MEMBER), `edited: ${SEED12}`);
  check('a message edited into a seed phrase (edited_message) → deleted and warned', w.tg.of('deleteMessage').length === 1 && w.tg.sent().length === 1);
  w.tg.clear(); advance(31_000);
  await w.say(GROUP, user(ADMIN), SEED12);
  check('an admin\'s seed phrase is deleted too (it protects them)', w.tg.of('deleteMessage').length === 1);
  w.tg.clear(); advance(31_000);
  await w.bot.handleUpdate({ update_id: ++uid, message: { ...msgOf(GROUP, user(MEMBER), SEED12), date: nowSec() - 3600 } });
  check('a backlog message (1 h old, after a restart) with a seed → deleted, but no warning', w.tg.of('deleteMessage').length === 1 && w.tg.sent().length === 0);
  check('logs: a keyed hash of the text, never the words', w.logs.some((l) => /seed phrase in -1006025932458 \(msg#[0-9a-f]{12}/.test(l)) && !w.logs.some((l) => /legal|winner|sausage|abandon|4c0883a6/.test(l)), JSON.stringify(w.logs));
  check('stats: counters only', w.guard.stats.secretsDeleted === 7 && w.guard.stats.secretsWarnedOnly === 0);
  finish(w);
}
{
  // false positives: normal chat with BIP-39 words, tx hashes, explorer links
  const w = mk();
  const normal = [
    'I think this token will win big because the team is strong and the community is great, just wait and see',
    'Abandon all hope, the market is a casino: buy the dip, sell the rally, repeat until you lose your shirt',
    'Remember: never share your seed phrase, never click random links, and always double check the contract address',
    'gm gm, what a wild ride, i bought at the top again lol, diamond hands, never selling, this is the way',
    'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo', // 12 dictionary words, bad checksum
    `my buy went through ${TXH}`,
    `https://robinhoodchain.blockscout.com/tx/${TXH}`,
    'chart: https://www.geckoterminal.com/robinhood/pools/0xd81560543a5221a49e12267ba4032fd05d58ba0bcd348156cecbbe0410084552',
    `tx hash ${TXH.slice(2)} confirmed`,
    'what words are in a seed phrase? like abandon ability able about, right?',
  ];
  for (const t of normal) { await w.say(GROUP, user(MEMBER), t); advance(1000); }
  check('false positives: prose full of BIP-39 words, a bad-checksum run, tx hashes and explorer/pool links → no Bot API call at all',
    w.tg.calls.length === 0, JSON.stringify(w.tg.calls.map((c) => c.method)));
  await w.say(GROUP, user(MEMBER), SEED12, { is_topic_message: true, message_thread_id: 77 });
  check('forum topics: the warning goes to the topic of the deleted message', w.tg.sent()[0]?.message_thread_id === 77 && w.tg.of('deleteMessage').length === 1);
  finish(w);
}

/* =========================================================================================================== */
/* fake contract address                                                                                       */
/* =========================================================================================================== */
{
  const w = mk();
  await w.say(GROUP, user(MEMBER), `NEW CA ${OTHER_TOKEN_ADDR} migrate now`);
  const s = w.tg.sent();
  check('fake contract: another address with "CA" → a reply with the real contract (the /ca text) and the trust line',
    s.length === 1 && s[0].chat_id === GROUP && s[0].text.includes(TOKEN) && s[0].text.includes(GUARD_TEXT.trustCa) && s[0].text.includes('$LEEWAY contract') && s[0].reply_parameters?.message_id === mid, JSON.stringify(s));
  check('fake contract: never deleted', w.tg.of('deleteMessage').length === 0);
  w.tg.clear();
  advance(60_000); await w.say(GROUP, user(MEMBER), `buy ${OTHER_TOKEN_ADDR}`);
  check('rate limit: a second one within 2 minutes → no reply', w.tg.sent().length === 0);
  advance(61_000); await w.say(GROUP, user(MEMBER), `token: ${OTHER_TOKEN_ADDR}`);
  check('…after 2 minutes → replied again', w.tg.sent().length === 1);
  w.tg.clear(); advance(3 * 60_000);
  await w.say(GROUP, user(MEMBER), `CA ${TOKEN}`);
  await w.say(GROUP, user(MEMBER), `${USDT} is USDT on mainnet and ${OTHER_TOKEN_ADDR} is my cold wallet`);
  await w.say(GROUP, user(MEMBER), `look https://robinhoodchain.blockscout.com/token/${OTHER_TOKEN_ADDR}`);
  check('false positives: the real CA, other addresses without CA wording, an explorer /token/ link → no reply', w.tg.sent().length === 0, JSON.stringify(w.tg.sent()));
  await w.say(GROUP, user(ADMIN), `the router contract is ${OTHER_TOKEN_ADDR}`);
  await w.say(GROUP, user(STAFF), `CA of the old test token: ${OTHER_TOKEN_ADDR}`);
  check('admins and PROBOT_GUARD_STAFF are not answered', w.tg.sent().length === 0);
  await w.bot.handleUpdate({ update_id: ++uid, message: { ...msgOf(GROUP, user(MEMBER), `CA ${OTHER_TOKEN_ADDR}`), date: nowSec() - 3600 } });
  check('a backlog message after a restart → no reply', w.tg.sent().length === 0);
  const ca = await w.say(GROUP, user(MEMBER), '/ca');
  check('/ca still answers as before', typeof ca === 'string' && ca.includes(TOKEN));
  finish(w);
}
{
  const w = mk({ PROBOT_GUARD_CA: '0' });
  await w.say(GROUP, user(MEMBER), `CA ${OTHER_TOKEN_ADDR}`);
  check('PROBOT_GUARD_CA=0 → no contract replies', w.tg.sent().length === 0);
  finish(w);
}

/* =========================================================================================================== */
/* impersonation                                                                                               */
/* =========================================================================================================== */
{
  const w = mk();
  await w.join(GROUP, [user(SCAMMER, 'Leeway', { last_name: 'Support', username: 'leeway_help_desk' })]);
  const s = w.tg.sent();
  const group = s.filter((b) => b.chat_id === GROUP); const owner = s.filter((b) => b.chat_id === OWNER);
  check('impersonation: a staff-like new member → a warning in the group, as a reply to the join, with a tap-to-profile link',
    group.some((b) => /looks like Leeway staff/.test(b.text) && /tg:\/\/user\?id=900400/.test(b.text) && b.reply_parameters?.message_id === mid), JSON.stringify(group));
  check('…and a notice to the owner (CREW_OWNER_ID) with the id, username and what matched', owner.length === 1 && /900400/.test(owner[0].text) && /@leeway_help_desk/.test(owner[0].text) && /matched "leeway"/.test(owner[0].text), JSON.stringify(owner));
  check('…no ban and no mute by default', w.tg.calls.every((c) => !['banChatMember', 'restrictChatMember', 'kickChatMember'].includes(c.method)));
  check('…the name is not in the group warning (it could carry a link) and not in the log', !group.some((b) => /Support|leeway_help_desk/.test(b.text)) && !w.logs.some((l) => /leeway_help_desk|Support|900400/.test(l)), JSON.stringify(w.logs));
  w.tg.clear(); advance(6 * 60_000);
  await w.join(GROUP, [user(STAFF, 'Leeway', { last_name: 'Admin' })]);
  check('PROBOT_GUARD_STAFF: a real team member with "Leeway Admin" → no warning, no notice (only the welcome)', w.tg.sent().every((b) => !/staff/.test(b.text)) && !w.tg.sent().some((b) => b.chat_id === OWNER));
  w.tg.clear();
  await w.join(GROUP, [user(SCAMMER + 1, 'Lееwаy')]); // Cyrillic е/а
  await w.join(GROUP, [user(SCAMMER + 2, 'Kate', { username: 'adm1n_official' })]);
  await w.join(GROUP, [user(SCAMMER + 3, 'ᴍᴏᴅ')]);
  check('homoglyphs, digits and small caps are folded: 3 more warnings', w.tg.sent().filter((b) => b.chat_id === GROUP && /looks like Leeway staff/.test(b.text)).length === 3);
  w.tg.clear();
  await w.join(GROUP, [user(SCAMMER + 4, 'Support Bot', { is_bot: true })], user(ADMIN, 'Ann'));
  check('a member added by a group admin is not flagged', !w.tg.sent().some((b) => /looks like Leeway staff/.test(b.text)));
  w.tg.clear();
  for (const n of ['Alice', 'badminton club', 'Modern Art', 'Steam fan', 'Иван', 'BTC supporter']) await w.join(GROUP, [user(++mid * 10, n)]);
  check('false positives: ordinary names → no warning, no owner notice', !w.tg.sent().some((b) => /looks like Leeway staff/.test(b.text) || b.chat_id === OWNER));
  w.tg.clear();
  // the same join seen twice (service message + chat_member update) counts once
  await w.join(GROUP, [user(SCAMMER + 5, 'Team Leeway')]);
  await w.memberUpdate(GROUP, user(SCAMMER + 5, 'Team Leeway'));
  check('a join seen as a message and as a chat_member update → one warning', w.tg.sent().filter((b) => /looks like Leeway staff/.test(b.text)).length === 1);
  w.tg.clear(); advance(10 * 60_000); // past the 5-per-10-minutes warning limit used above
  await w.memberUpdate(GROUP, user(SCAMMER + 6, 'Official Leeway'));
  check('a join seen only as a chat_member update → flagged', w.tg.sent().filter((b) => /looks like Leeway staff/.test(b.text)).length === 1);
  w.tg.clear();
  await w.join(GROUP, [user(SCAMMER + 7, 'Bob')]); w.tg.clear(); advance(30_000);
  await w.say(GROUP, user(SCAMMER + 7, 'Leeway', { last_name: 'Support' }), 'hi all, DM me if you need help');
  await w.say(GROUP, user(SCAMMER + 7, 'Leeway', { last_name: 'Support' }), 'anyone?');
  check('a new member who renamed to a staff-like name after joining → flagged once when they post', w.tg.sent().filter((b) => /looks like Leeway staff/.test(b.text)).length === 1 && w.tg.sent().some((b) => b.chat_id === OWNER));
  w.tg.clear();
  await w.say(GROUP, user(MEMBER, 'Dream Team'), 'gm');
  check('…but a long-time member (join not seen) with "team" in the name is never flagged for posting', w.tg.calls.length === 0);
  w.tg.clear();
  await w.memberUpdate(GROUP, user(SCAMMER + 6, 'Official Leeway'), user(SCAMMER + 6), 'member', 'restricted');
  check('a chat_member update that is not a join (member → restricted) → nothing', w.tg.calls.length === 0);
  finish(w);
}
{
  // rate limits: a raid of 8 staff-like accounts
  const w = mk();
  for (let i = 0; i < 8; i++) await w.join(GROUP, [user(800000 + i, `Leeway Support ${i}`)]);
  const warns = w.tg.sent().filter((b) => b.chat_id === GROUP && /looks like Leeway staff/.test(b.text)).length;
  check(`rate limit: a raid of 8 staff-like joins → at most ${GUARD_LIMITS.nameWarn.max} group warnings in 10 minutes`, warns === GUARD_LIMITS.nameWarn.max, warns);
  for (let i = 8; i < 14; i++) await w.join(GROUP, [user(800000 + i, `Admin ${i}`)]);
  const notices = w.tg.sent().filter((b) => b.chat_id === OWNER).length;
  check(`rate limit: owner notices at most ${GUARD_LIMITS.ownerNotice.max} an hour`, notices === GUARD_LIMITS.ownerNotice.max, notices);
  finish(w);
}
{
  // PROBOT_GUARD_RESTRICT=1: muted until an admin approves
  const w = mk({ PROBOT_GUARD_RESTRICT: '1' });
  await w.join(GROUP, [user(SCAMMER, 'Leeway Admin')]);
  const r = w.tg.of('restrictChatMember');
  const warn = w.tg.sent().find((b) => /looks like Leeway staff/.test(b.text));
  check('PROBOT_GUARD_RESTRICT=1: the staff-like member is muted (restrictChatMember, can_send_messages false)', r.length === 1 && r[0].chat_id === GROUP && r[0].user_id === SCAMMER && r[0].permissions.can_send_messages === false, JSON.stringify(r));
  check('…the warning says so and carries an "Approve (admins)" button', /until an admin approves/.test(warn?.text) && warn?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === `cg:ok:${SCAMMER}`);
  check('…the owner notice says muted', w.tg.sent().some((b) => b.chat_id === OWNER && /Muted until an admin taps Approve/.test(b.text)));
  w.tg.clear();
  const no = await w.press(GROUP, user(MEMBER), `cg:ok:${SCAMMER}`, 77);
  check('a non-admin tapping Approve → "Only group admins can approve.", nothing lifted', /Only group admins/.test(no) && w.tg.of('restrictChatMember').length === 0 && w.tg.of('answerCallbackQuery')[0].show_alert === true);
  w.tg.clear();
  const yes = await w.press(GROUP, user(ADMIN), `cg:ok:${SCAMMER}`, 77);
  const lift = w.tg.of('restrictChatMember');
  check('an admin tapping Approve → the group\'s default permissions back, button removed', /Approved/.test(yes) && lift.length === 1 && lift[0].user_id === SCAMMER && lift[0].permissions.can_send_messages === true
    && w.tg.of('getChat').length === 1 && w.tg.of('editMessageReplyMarkup')[0]?.message_id === 77, JSON.stringify(w.tg.calls.map((c) => c.method)));
  w.tg.clear();
  await w.press(GROUP, user(ADMIN), 'cg:ok:notanumber', 77);
  await w.press(GROUP, user(ADMIN), `cg:ok:${SCAMMER}`.replace('cg:ok', 'cg:ban'), 77);
  check('other cg: data → nothing done', w.tg.calls.every((c) => c.method === 'answerCallbackQuery'));
  finish(w);
}
{
  const w = mk({ PROBOT_GUARD_RESTRICT: '1' }, { bot: 'admin-nodelete' });
  await w.join(GROUP, [user(SCAMMER, 'Leeway Admin')]);
  const warn = w.tg.sent().find((b) => /looks like Leeway staff/.test(b.text));
  check('restrict on, but the bot may not restrict → no restrict call, a warning without the button, logged once', w.tg.of('restrictChatMember').length === 0 && warn && !warn.reply_markup && w.logs.some((l) => /no "Ban users" \(restrict\) right/.test(l)));
  finish(w);
}
{
  const w = mk({ PROBOT_GUARD_NAMES: '0' });
  await w.join(GROUP, [user(SCAMMER, 'Leeway Admin')]);
  check('PROBOT_GUARD_NAMES=0 → no name warning (the welcome still goes out)', !w.tg.sent().some((b) => /staff/.test(b.text)) && w.tg.sent().some((b) => /Welcome/.test(b.text)));
  finish(w);
}

/* =========================================================================================================== */
/* scam links                                                                                                  */
/* =========================================================================================================== */
{
  const w = mk();
  const newbie = user(NEWBIE, 'Nina');
  await w.join(GROUP, [newbie]); w.tg.clear(); advance(60_000);
  await w.say(GROUP, newbie, 'free tokens https://telegra.ph/Leeway-Airdrop-Claim-12-10');
  check('scam link from a member who joined < 24 h ago (telegra.ph claim lure) → deleted, short note', w.tg.of('deleteMessage').length === 1 && w.tg.sent().length === 1 && /Removed a link/.test(w.tg.sent()[0].text));
  const noteId = w.tg.nextId;
  w.tg.clear(); advance(61_000); await w.bot.guardTick();
  check('…the note is removed after about 60 s', w.tg.of('deleteMessage').some((b) => b.message_id === noteId));
  w.tg.clear();
  await w.say(GROUP, newbie, 'claim at leeway-claim.com before it ends');
  await w.say(GROUP, newbie, 'here', { entities: [{ type: 'text_link', offset: 0, length: 4, url: `http://${new URL('http://lееway.icu').hostname}/connect` }] });
  await w.say(GROUP, newbie, 'DM @Leeway_Support if your wallet is stuck');
  check('claim look-alike, a hidden punycode link, a fake support @mention → all deleted; the note at most once a minute', w.tg.of('deleteMessage').length === 3 && w.tg.sent().length === 1, JSON.stringify(w.tg.calls.map((c) => c.method)));
  w.tg.clear(); advance(61_000);
  for (const t of ['docs are at https://leeway.icu/docs.html', 'code: https://github.com/Leeway-mcp/Leeway-mcp', 'nice thread https://x.com/someone/status/1', 'my trip https://telegra.ph/Lisbon-Trip-12-01', 'join https://t.me/leewaymcp', 'leewayhertz.com wrote about agents']) await w.say(GROUP, newbie, t);
  check('false positives: a new member\'s ordinary links (leeway.icu, GitHub, X, a telegra.ph travel post, the official channel, other companies) → left alone', w.tg.calls.filter((c) => ['deleteMessage', 'sendMessage'].includes(c.method)).length === 0, JSON.stringify(w.tg.calls.map((c) => c.method)));
  await w.say(GROUP, user(MEMBER, 'Old Timer'), 'claim https://telegra.ph/Leeway-Airdrop-Claim-12-10');
  check('false positives: the same lure from a member whose join was not seen (long-time member) → left alone (PROBOT_GUARD_LINKS=new)', w.tg.calls.filter((c) => ['deleteMessage', 'sendMessage'].includes(c.method)).length === 0);
  advance(24 * 3_600_000);
  await w.say(GROUP, newbie, 'claim https://telegra.ph/Leeway-Airdrop-Claim-12-10');
  check('…and from the new member 24 h after the join → left alone (no longer new)', w.tg.calls.filter((c) => ['deleteMessage', 'sendMessage'].includes(c.method)).length === 0);
  check('memory: the 24 h join record is dropped after 24 h (only a keyed hash was kept)', w.guard.memory().joins === 0 && w.guard.memory().flagged === 0, JSON.stringify(w.guard.memory()));
  await w.join(GROUP, [user(ADMIN, 'Ann')]); w.tg.clear();
  await w.say(GROUP, user(ADMIN, 'Ann'), 'test https://leeway-claim.com');
  check('an admin who just (re)joined is not deleted', w.tg.of('deleteMessage').length === 0);
  check('logs: the reason and a keyed host hash, never the URL or the text', w.logs.some((l) => /scam link \(telegraph-lure, host#[0-9a-f]{12}\)/.test(l)) && !w.logs.some((l) => /telegra\.ph|leeway-claim|Airdrop|Leeway_Support/.test(l)), JSON.stringify(w.logs.filter((l) => /scam/.test(l))));
  finish(w);
}
{
  const w = mk({ PROBOT_GUARD_LINKS: 'all', PROBOT_GUARD_DENY: 'evil.example' });
  await w.say(GROUP, user(MEMBER), 'claim https://telegra.ph/Leeway-Airdrop-Claim-12-10');
  advance(61_000); await w.say(GROUP, user(MEMBER), 'see https://login.evil.example/x');
  advance(61_000); await w.say(GROUP, user(MEMBER), 'https://github.com/Leeway-mcp/Leeway-mcp');
  check('PROBOT_GUARD_LINKS=all + PROBOT_GUARD_DENY: lures and denied domains from anyone → deleted; ordinary links stay', w.tg.of('deleteMessage').length === 2);
  finish(w);
}
{
  const w = mk({ PROBOT_GUARD_LINKS: 'off' });
  await w.join(GROUP, [user(NEWBIE)]); w.tg.clear();
  await w.say(GROUP, user(NEWBIE), 'claim https://telegra.ph/Leeway-Airdrop-Claim-12-10');
  check('PROBOT_GUARD_LINKS=off → links are never deleted', w.tg.of('deleteMessage').length === 0);
  finish(w);
}

/* =========================================================================================================== */
/* welcome                                                                                                     */
/* =========================================================================================================== */
{
  const w = mk();
  await w.join(GROUP, [user(700001, 'A')]);
  const s1 = w.tg.sent();
  check('welcome: the first join → one short welcome with /ca, leeway.icu, docs and the safety line',
    s1.length === 1 && s1[0].text === welcomeText() && /\/ca/.test(s1[0].text) && /leeway\.icu/.test(s1[0].text) && /docs\.html/.test(s1[0].text) && s1[0].text.includes('Admins never DM first. Leeway will never ask for your seed phrase.'));
  const firstId = w.tg.nextId;
  w.tg.clear();
  advance(60_000); await w.join(GROUP, [user(700002, 'B')]);
  advance(60_000); await w.join(GROUP, [user(700003, 'C'), user(700004, 'D')]);
  await w.memberUpdate(GROUP, user(700005, 'E'));
  advance(60_000); await w.bot.guardTick();
  check('rate limit: more joins within 5 minutes → no second welcome yet', w.tg.sent().length === 0);
  advance(2 * 60_000 + 1000); await w.bot.guardTick();
  check('…5 minutes after the first: one batched welcome for all of them, the previous welcome removed', w.tg.sent().length === 1 && w.tg.of('deleteMessage').some((b) => b.message_id === firstId));
  w.tg.clear(); advance(10 * 60_000); await w.bot.guardTick();
  check('no join since → no welcome', w.tg.sent().length === 0);
  await w.join(GROUP, [user(700006, 'Bot', { is_bot: true })]);
  check('a bot joining → no welcome', w.tg.sent().length === 0);
  finish(w);
}
{
  const w = mk({ PROBOT_GUARD_WELCOME: '0' });
  await w.join(GROUP, [user(700001, 'A')]);
  advance(6 * 60_000); await w.bot.guardTick();
  check('PROBOT_GUARD_WELCOME=0 → no welcome', w.tg.sent().length === 0);
  finish(w);
}

/* =========================================================================================================== */
/* admin commands                                                                                              */
/* =========================================================================================================== */
{
  const w = mk();
  const st = await w.say(GROUP, user(ADMIN), '/guard status');
  check('/guard status (admin) → the guard\'s state, the bot\'s rights and the counters', /Chat guard/.test(st) && /State: <b>on<\/b>/.test(st) && /delete messages ✅/.test(st) && /Since start/.test(st), st);
  const ext = await w.say(GROUP, user(MEMBER), '/guard status');
  check('/guard status from a non-admin → the usual /guard reply (Leeway Guard, the browser extension)', /Leeway Guard/.test(ext) && !/Chat guard/.test(ext), ext);
  advance(31_000);
  const plain = await w.say(GROUP, user(ADMIN), '/guard');
  check('/guard without an argument (even from an admin) → the extension reply as before', /Leeway Guard/.test(plain));
  const off = await w.say(GROUP, user(ADMIN), '/guard off');
  check('/guard off (admin) → off for this session', /off<\/b> in this chat until \/guard on or the next restart/.test(off) && w.guard.active(GROUP) === false);
  w.tg.clear();
  await w.say(GROUP, user(MEMBER), SEED12);
  await w.join(GROUP, [user(SCAMMER, 'Leeway Support')]);
  check('…while off: nothing is checked (no delete, no warning, no welcome)', w.tg.calls.length === 0, JSON.stringify(w.tg.calls.map((c) => c.method)));
  advance(31_000);
  const st2 = await w.say(GROUP, user(ADMIN), '/guard status');
  check('…/guard status says "off for this session"', /off for this session/.test(st2));
  const on = await w.say(GROUP, user(ADMIN), '/guard on');
  check('/guard on → back on', /on<\/b> in this chat/.test(on) && w.guard.active(GROUP));
  w.tg.clear();
  const nope = await w.say(GROUP, user(MEMBER), '/guard off');
  check('/guard off from a non-admin → not turned off (the extension reply instead)', w.guard.active(GROUP) && /Leeway Guard/.test(nope));
  const oth = await w.say(OTHER, user(ADMIN), '/guard on');
  const oths = await w.say(OTHER, user(ADMIN), '/guard status');
  check('/guard on in a chat that is not in PROBOT_GUARD_CHATS → refused; status there says "Not enabled here" with the id', /can only run in chats listed in PROBOT_GUARD_CHATS/.test(oth) && /Not enabled here/.test(oths) && oths.includes(OTHER) && !w.guard.active(OTHER));
  w.tg.clear(); advance(61_000); // the admin's per-user command limit (6 a minute) from the commands above
  await w.say(GROUP, user(ADMIN), '/warn', { reply_to_message: { message_id: 4242, from: user(SCAMMER, 'X'), text: 'dm me for support' } });
  const warn = w.tg.sent();
  check('/warn as a reply (admin) → a warning as a reply to that message; the /warn itself is removed', warn.length === 1 && warn[0].reply_parameters.message_id === 4242 && /Warning from the admins/.test(warn[0].text) && warn[0].text.includes(GUARD_TEXT.secret)
    && w.tg.of('deleteMessage').some((b) => b.message_id === mid), JSON.stringify(w.tg.calls.map((c) => c.method)));
  w.tg.clear();
  const nw = await w.say(GROUP, user(MEMBER), '/warn', { reply_to_message: { message_id: 4243, from: user(ADMIN) } });
  check('/warn from a non-admin → silence', nw === null && w.tg.sent().length === 0);
  const usage = await w.say(GROUP, user(ADMIN), '/warn');
  check('/warn without a reply → how to use it', /Reply to the message/.test(usage));
  w.tg.clear();
  await w.say(OTHER, user(ADMIN), '/warn', { reply_to_message: { message_id: 4244, from: user(MEMBER) } });
  check('/warn in another chat → silence (the guard does not act there)', w.tg.calls.filter((c) => c.method === 'sendMessage' || c.method === 'deleteMessage').length === 0);
  // restart: the env is the source of truth again
  advance(61_000);
  await w.say(GROUP, user(ADMIN), '/guard off');
  const w2 = mk();
  check('restart: a new process reads PROBOT_GUARD_CHATS again → on (a session /guard off is forgotten)', w.guard.active(GROUP) === false && w2.guard.active(GROUP) === true);
  const anon = await w.say(GROUP, { id: 1087968824, is_bot: true, first_name: 'Group', username: 'GroupAnonymousBot' }, '/guard status', { sender_chat: { id: Number(GROUP), type: 'supergroup' } });
  check('an anonymous admin (posting as the group) can use /guard status', /Chat guard/.test(anon || ''), anon);
  finish(w); finish(w2);
}

/* =========================================================================================================== */
/* a bot without admin rights degrades gracefully                                                              */
/* =========================================================================================================== */
{
  const w = mk({}, { bot: 'member' });
  await w.say(GROUP, user(MEMBER), SEED12);
  const s = w.tg.sent();
  check('bot not an admin: a seed phrase → no deleteMessage attempted, a warning as a reply asking to delete it', w.tg.of('deleteMessage').length === 0 && s.length === 1 && /delete it now/.test(s[0].text) && s[0].reply_parameters?.message_id === mid && s[0].text.includes(GUARD_TEXT.secret));
  check('…logged once: no "Delete messages" right', w.logs.filter((l) => /no "Delete messages" right/.test(l)).length === 1);
  await w.join(GROUP, [user(NEWBIE)]); w.tg.clear(); advance(61_000);
  await w.say(GROUP, user(NEWBIE), 'claim https://telegra.ph/Leeway-Airdrop-Claim-12-10');
  check('…a scam link → not deleted, a warning reply instead', w.tg.of('deleteMessage').length === 0 && /looks like a scam/.test(w.tg.sent()[0]?.text) && w.guard.stats.linksWarnedOnly === 1);
  advance(31_000);
  const st = await w.say(GROUP, user(ADMIN), '/guard status');
  check('…/guard status says the bot is not an admin', /not an admin: warnings only/.test(st), st);
  advance(61_000); await w.bot.guardTick();
  check('…its own warnings are still removed after a minute (a bot may delete its own messages)', w.tg.of('deleteMessage').length >= 1);
  check('…the log line stays once an hour', w.logs.filter((l) => /no "Delete messages" right/.test(l)).length === 1);
  finish(w);
}
{
  const w = mk({}, { deleteFails: true });
  await w.say(GROUP, user(MEMBER), SEED12);
  check('delete fails (rights revoked, too old) → logged, warning posted, no crash', w.tg.of('deleteMessage').length === 1 && w.tg.sent().length === 1 && /delete it now/.test(w.tg.sent()[0].text) && w.logs.some((l) => /delete failed/.test(l)));
  finish(w);
}
{
  const w = mk({ PROBOT_GUARD_RESTRICT: '1' }, { memberFails: true });
  await w.say(GROUP, user(MEMBER), SEED12);
  await w.join(GROUP, [user(SCAMMER, 'Leeway Admin')]);
  advance(3 * 60_000);
  await w.say(GROUP, user(MEMBER), `CA ${OTHER_TOKEN_ADDR}`);
  check('getChatMember failing → treated as "no rights" / "not an admin": no delete, no restrict, warnings and the /ca reply still go out', w.tg.of('deleteMessage').length === 0 && w.tg.of('restrictChatMember').length === 0
    && w.tg.sent().some((b) => /delete it now/.test(b.text)) && w.tg.sent().some((b) => /looks like Leeway staff/.test(b.text)) && w.tg.sent().some((b) => b.text.includes(GUARD_TEXT.trustCa)));
  finish(w);
}

/* =========================================================================================================== */
/* the gate: no DM, ever                                                                                       */
/* =========================================================================================================== */
{
  // the guard's own gate, called directly with a recording io
  const calls = [];
  const io = { api: async (method, body) => { calls.push({ method, body }); return method === 'getChatMember' ? { status: 'administrator', can_delete_messages: true, can_restrict_members: true } : { message_id: 1 }; }, botId: BOT_ID, contract: () => 'CA' };
  const g = createChatGuard({ cfg: parseGuardConfig({ PROBOT_GUARD_CHATS: GROUP }), now, log: () => {} });
  const priv = { message_id: 1, chat: { id: MEMBER, type: 'private' }, from: user(MEMBER), date: nowSec(), text: SEED12 };
  await g.onMessage(priv, io);
  await g.onChatMember({ chat: { id: MEMBER, type: 'private' }, from: user(MEMBER), date: nowSec(), old_chat_member: { status: 'left', user: user(MEMBER) }, new_chat_member: { status: 'member', user: user(MEMBER, 'Admin') } }, io);
  await g.onCallback({ from: user(ADMIN), data: `cg:ok:${MEMBER}`, message: { message_id: 1, chat: { id: MEMBER, type: 'private' } } }, io);
  await g.command({ chat: { id: MEMBER, type: 'private' }, from: user(MEMBER), message_id: 9, reply_to_message: { message_id: 3, from: user(SCAMMER) } }, '/warn', '', io);
  check('gate: a private chat (positive id) is never acted in, even when handed to the guard directly', calls.length === 0, JSON.stringify(calls));
  await g.onMessage({ message_id: 2, chat: { id: Number(GROUP), type: 'supergroup' }, from: user(SCAMMER, 'Leeway Admin'), date: nowSec(), new_chat_members: [user(SCAMMER, 'Leeway Admin')] }, io);
  check('gate: without CREW_OWNER_ID the impersonation warning goes to the group only (no private message at all)', calls.filter((c) => c.method === 'sendMessage').every((c) => c.body.chat_id === GROUP) && calls.some((c) => c.method === 'sendMessage'));
}
{
  // across every bot built in this file: each sendMessage went to a guard group, or to the owner with a guard notice
  const bad = ALL_SENDS.filter((b) => !(String(b.chat_id) === GROUP || String(b.chat_id) === OTHER || (String(b.chat_id) === OWNER && /^🛡 <b>Chat guard<\/b>: a new member with a staff-like name/.test(b.text))));
  check(`no DMs ever: all ${ALL_SENDS.length} messages sent in this file went to a group, except owner notices to CREW_OWNER_ID`, bad.length === 0, JSON.stringify(bad.slice(0, 3)));
  const toOther = ALL_CALLS.filter((c) => c.body?.chat_id !== undefined && String(c.body.chat_id) === OTHER && c.method !== 'sendMessage');
  check('no action in other groups: no deleteMessage, getChatMember, restrictChatMember there (only /guard replies to admins)', toOther.every((c) => c.method === 'getChatMember' && c.body.user_id === ADMIN), JSON.stringify(toOther.map((c) => [c.method, c.body.user_id])));
  const otherSends = ALL_SENDS.filter((b) => String(b.chat_id) === OTHER);
  check('…the only messages in the other group are answers to an admin\'s /guard commands', otherSends.every((b) => /Chat guard|can only run in chats/.test(b.text)) && otherSends.length === 2, JSON.stringify(otherSends.map((b) => b.text.slice(0, 40))));
  check('never bans or kicks', ALL_CALLS.every((c) => !['banChatMember', 'kickChatMember', 'banChatSenderChat'].includes(c.method)));
}

/* =========================================================================================================== */
/* the same guard inside the Crew Pass runner                                                                  */
/* =========================================================================================================== */
{
  const { createCrewBot } = await import('../../crew/bot.mjs');
  const { HERE: CREW_HERE, makeExclusions, normalizeCrewConfig } = await import('../../crew/lib/config.mjs');
  const { openStore } = await import('../../crew/lib/store.mjs');
  const exclFile = path.join(tmp, 'excluded.json'); fs.writeFileSync(exclFile, JSON.stringify({ addresses: [] }));
  const RAW = JSON.parse(fs.readFileSync(path.join(CREW_HERE, 'config.json'), 'utf8'));
  const cfg = normalizeCrewConfig({ ...RAW, exclusionsFile: exclFile }, CREW_HERE, {});
  const store = openStore(':memory:', { cfg, now });
  const tg = makeTg(); const logs = [];
  const chatGuard = createChatGuardFromEnv({ env: { PROBOT_GUARD_CHATS: GROUP, PROBOT_GUARD_RESTRICT: '1' }, now, log: (m) => logs.push(m) });
  const front = createPublicCommands({ sources, now, chatGuard });
  const crew = createCrewBot({ token: BOT_TOKEN, store, cfg, linker: { issueCode: () => ({ url: 'x' }) }, holding: {}, exclusions: makeExclusions(cfg), now, log: (m) => logs.push(m), fetchImpl: tg.fetch, front });
  await crew.handleUpdate({ update_id: ++uid, message: msgOf(GROUP, user(MEMBER), SEED12) });
  check('Crew Pass runner: a seed phrase in the guard group → deleted and warned (same module, through the front door)', tg.of('deleteMessage').length === 1 && tg.sent().some((b) => b.text.includes(GUARD_TEXT.secret)));
  tg.clear();
  await crew.handleUpdate({ update_id: ++uid, chat_member: { chat: { id: Number(GROUP), type: 'supergroup' }, from: user(SCAMMER), date: nowSec(), old_chat_member: { status: 'left', user: user(SCAMMER) }, new_chat_member: { status: 'member', user: user(SCAMMER, 'Leeway Mod') } } });
  check('Crew Pass runner: chat_member joins reach the guard (warning + mute)', tg.sent().some((b) => /looks like Leeway staff/.test(b.text)) && tg.of('restrictChatMember').length === 1);
  tg.clear(); advance(31_000);
  await crew.handleUpdate({ update_id: ++uid, edited_message: { ...msgOf(GROUP, user(MEMBER), KEY), edit_date: nowSec() } });
  check('Crew Pass runner: edited group messages reach the guard', tg.of('deleteMessage').length === 1);
  tg.clear();
  const ap = await crew.handleUpdate({ update_id: ++uid, callback_query: { id: 'cqx', from: user(ADMIN), data: `cg:ok:${SCAMMER}`, message: { message_id: 5, chat: { id: Number(GROUP), type: 'supergroup' } } } });
  check('Crew Pass runner: the Approve button works for admins', /Approved/.test(ap) && tg.of('restrictChatMember')[0]?.permissions?.can_send_messages === true);
  tg.clear();
  await crew.handleUpdate({ update_id: ++uid, edited_message: { message_id: 3, chat: { id: MEMBER, type: 'private' }, from: user(MEMBER), date: nowSec(), edit_date: nowSec(), text: SEED12 } });
  check('Crew Pass runner: edited private messages are ignored (the guard never looks at private chats)', tg.calls.length === 0);
  const st = await crew.handleUpdate({ update_id: ++uid, message: msgOf(GROUP, user(ADMIN), '/guard status') });
  check('Crew Pass runner: /guard status for admins', /Chat guard/.test(st || ''), st);
  await crew.pollOnce({ timeout: 0 });
  check('Crew Pass runner: getUpdates asks for edited_message and chat_member while the guard is on', JSON.stringify(tg.of('getUpdates')[0]?.allowed_updates) === '["message","callback_query","edited_message","chat_member"]');
  const tg2 = makeTg();
  const crew2 = createCrewBot({ token: BOT_TOKEN, store, cfg, linker: { issueCode: () => ({ url: 'x' }) }, holding: {}, exclusions: makeExclusions(cfg), now, log: () => {}, fetchImpl: tg2.fetch, front: createPublicCommands({ sources, now }) });
  await crew2.pollOnce({ timeout: 0 });
  await crew2.handleUpdate({ update_id: ++uid, message: msgOf(GROUP, user(MEMBER), SEED12) });
  check('Crew Pass runner without the guard: getUpdates unchanged, group seeds untouched', JSON.stringify(tg2.of('getUpdates')[0]?.allowed_updates) === '["message","callback_query"]' && tg2.of('deleteMessage').length === 0);
  ALL_LOGS.push(...logs.map(String));
}

/* ---------- logs: never the token, never message text, never raw user ids ---------- */
{
  const SECRET_PART = BOT_TOKEN.split(':')[1];
  check('logs: never the bot token', !ALL_LOGS.some((l) => l.includes(SECRET_PART)));
  check('logs: never a seed word, a key, a scam URL or a raw test user id', !ALL_LOGS.some((l) => /legal winner|sausage|4c0883a6|telegra\.ph|leeway-claim|900200|900300|900400/.test(l)), JSON.stringify(ALL_LOGS.filter((l) => /legal winner|sausage|4c0883a6|telegra\.ph|leeway-claim|900200|900300|900400/.test(l)).slice(0, 3)));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} chat guard check(s) FAILED, ${passed} passed` : `\nall ${passed} chat guard checks passed`);
process.exit(failed ? 1 : 0);
