// @LeewayProBot chat guard (probot/chatguard.mjs): every feature, the false positives it must not have on normal chat,
// its rate limits, off by default, a bot without admin rights, no DM ever, token- and text-free logs, and the same guard
// inside the Crew Pass runner. Offline: a fake Bot API (sendMessage, deleteMessage, getChatMember, restrictChatMember,
// getChat, editMessageReplyMarkup, answerCallbackQuery, getUpdates); no network, nothing written outside a temp dir.
import fs from 'node:fs';
import os from 'node:os';
import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import path from 'node:path';
import { TOKEN } from '../../burns/snapshot.mjs';
import { createPublicCommands } from '../commands.mjs';
import { createProBot } from '../bot.mjs';
import {
  GUARD_LIMITS, GUARD_TEXT, createChatGuard, createChatGuardFromEnv, detectSecret, extractLinks, fakeContractMention, hasHexKey,
  hasMnemonic, keyFormat, linkVerdict, nameInfo, parseGuardConfig, scanMessageLinks, secretInfo, skeleton, staffTerm, tgUsernameVerdict,
  validMnemonic, welcomeText,
} from '../chatguard.mjs';
import { BIP39_ENGLISH } from '../bip39-english.mjs';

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
function makeTg({ bot = 'admin', admins = [ADMIN], juniors = [], deleteFails = false, memberFails = false, sendFails = false, linked = null } = {}) {
  const tg = { calls: [], updates: [], nextId: 5000, deleteFails, memberFails, sendFails, chatPermissions: { can_send_messages: true, can_send_photos: true, can_invite_users: true }, members: new Map() };
  tg.botMember = bot === 'admin' ? { status: 'administrator', can_delete_messages: true, can_restrict_members: true }
    : bot === 'admin-nodelete' ? { status: 'administrator', can_delete_messages: false, can_restrict_members: false }
      : { status: 'member' };
  tg.admins = new Set(admins.map(String)); // admins with "Delete messages" and "Ban users"
  tg.juniors = new Set(juniors.map(String)); // admins without those rights
  tg.fetch = async (url, init = {}) => {
    const method = url.split('/').pop(); const body = JSON.parse(init.body || '{}');
    const call = { method, body, url }; tg.calls.push(call); ALL_CALLS.push(call);
    const ok = (result) => ({ status: 200, json: async () => ({ ok: true, result }) });
    const bad = (description, status = 400) => ({ status, json: async () => ({ ok: false, description }) });
    switch (method) {
      case 'getMe': return ok({ id: BOT_ID, is_bot: true, username: 'LeewayProBot' });
      case 'getUpdates': return ok(tg.updates.splice(0));
      case 'sendMessage': if (tg.sendFails) return bad('Too Many Requests: retry after 30', 429); ALL_SENDS.push(body); return ok({ message_id: ++tg.nextId, chat: { id: Number(body.chat_id) }, date: nowSec(), text: body.text });
      case 'deleteMessage': return tg.deleteFails ? bad("Bad Request: message can't be deleted") : ok(true);
      case 'getChatMember': {
        if (tg.memberFails) return bad('Bad Request: chat not found');
        if (Number(body.user_id) === BOT_ID) return ok({ user: { id: BOT_ID, is_bot: true }, ...tg.botMember });
        const id = String(body.user_id);
        if (tg.members.has(id)) return ok({ user: { id: body.user_id }, ...tg.members.get(id) });
        if (tg.admins.has(id)) return ok({ user: { id: body.user_id }, status: 'administrator', can_delete_messages: true, can_restrict_members: true });
        if (tg.juniors.has(id)) return ok({ user: { id: body.user_id }, status: 'administrator', can_delete_messages: false, can_restrict_members: false });
        return ok({ user: { id: body.user_id }, status: 'member' });
      }
      case 'restrictChatMember': {
        if (!tg.botMember.can_restrict_members) return bad('Bad Request: not enough rights to restrict/unrestrict chat member');
        const off = body.permissions?.can_send_messages === false;
        tg.members.set(String(body.user_id), off ? { status: 'restricted', is_member: true, can_send_messages: false, until_date: body.until_date ?? 0 } : { status: 'member' });
        return ok(true);
      }
      case 'getChat': return ok({ id: Number(body.chat_id), type: 'supergroup', permissions: tg.chatPermissions, ...(tg.linked ? { linked_chat_id: tg.linked } : {}) });
      case 'editMessageReplyMarkup': case 'editMessageText': case 'answerCallbackQuery': case 'setMyCommands': return ok(true);
      default: return bad(`unexpected method ${method}`, 404);
    }
  };
  tg.linked = linked;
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
function mk(env = {}, tgOpts = {}, { dataDir = null } = {}) {
  const tg = makeTg(tgOpts); const logs = [];
  const chatGuard = createChatGuardFromEnv({ env: { PROBOT_GUARD_CHATS: GROUP, CREW_OWNER_ID: OWNER, PROBOT_GUARD_STAFF: String(STAFF), ...env }, now, dataDir, log: (m) => logs.push(String(m)) });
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
  check('/guard off (admin with rights) → off for 60 minutes, and the owner is told', /off<\/b> in this chat until \d\d:\d\d UTC \(60 minutes/.test(off) && w.guard.active(GROUP) === false
    && w.tg.sent().some((b) => b.chat_id === OWNER && /turned <b>off<\/b> in <code>-1006025932458<\/code>/.test(b.text)), off);
  w.tg.clear();
  await w.say(GROUP, user(MEMBER), SEED12);
  await w.join(GROUP, [user(SCAMMER, 'Leeway Support')]);
  check('…while off: nothing is checked (no delete, no warning, no welcome)', w.tg.calls.length === 0, JSON.stringify(w.tg.calls.map((c) => c.method)));
  advance(31_000);
  const st2 = await w.say(GROUP, user(ADMIN), '/guard status');
  check('…/guard status says "off until HH:MM UTC"', /off until \d\d:\d\d UTC/.test(st2), st2);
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
/* red team AT: one regression per PoC (rtAT-poc.mjs, ca-probe.mjs), the false-positive cases included          */
/* =========================================================================================================== */
const B58A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const b58 = (buf) => { let n = BigInt(`0x${buf.toString('hex') || '0'}`); let o = ''; while (n > 0n) { o = B58A[Number(n % 58n)] + o; n /= 58n; } for (const x of buf) { if (x !== 0) break; o = `1${o}`; } return o; };
const dsha = (b) => createHash('sha256').update(createHash('sha256').update(b).digest()).digest();
const b58check = (payload) => b58(Buffer.concat([payload, dsha(payload).subarray(0, 4)]));
const pickWords = (seed, n) => Array.from({ length: n }, (_, k) => BIP39_ENGLISH[createHash('sha256').update(`${seed}-${k}`).digest().readUInt16BE(0) % 2048]);
const SHA_EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const BTC_TXID = 'f4184fc596403b9d638783cf57adfe4c75c605f6356fbc91338530e9831e9e16';
const FAKE_CA = OTHER_TOKEN_ADDR;
const CHANNEL_BOT = { id: 136817688, is_bot: true, first_name: 'Channel', username: 'Channel_Bot' };
const FOREIGN_CHANNEL = { id: -1009998887776, type: 'channel', title: 'Leeway Support', username: 'Leeway_Support_Official' };
const sentTo = (tg, chat) => tg.sent().filter((b) => String(b.chat_id) === String(chat));
const nameWarns = (tg) => tg.sent().filter((b) => b.chat_id === GROUP && /look like Leeway staff|looks like Leeway staff/.test(b.text));

/* ---------- seeds (S1, S3, S4, S5, S11) ---------- */
{
  const found = [`can you check this seed phrase ${SEED12}`, `${SEED12} please help check`, `${SEED24} please help check`, `wallet secret phrase: ${SEED12}`,
    `my words:\n${SEED12}\nthanks a lot`, `${pickWords('pre', 6).join(' ')}:\n${SEED12}\n${pickWords('post', 6).join(' ')}`];
  check('AT S1: a seed with 3+ dictionary words before or after it (every offset and size; run edge, label word or line break) → found', found.every((t) => hasMnemonic(t)), JSON.stringify(found.filter((t) => !hasMnemonic(t))));
  const buried = `${pickWords('left', 6).join(' ')} ${SEED12} ${pickWords('right', 6).join(' ')}`; // only spaces around it
  check('AT S1 (false positive): 12 valid words in the middle of a 24-word run, spaces only → not accepted (no boundary, no label)', !hasMnemonic(buried));
  let hits = 0; for (let i = 0; i < 2000; i++) if (hasMnemonic(pickWords(`fp${i}`, 12 + (i % 3)).join(' '))) hits++;
  check(`AT S1 (false positive): random 12-14 dictionary-word lists flagged ≤ 16% (the 4-to-8-bit checksum, as before: ${(hits / 20).toFixed(1)}%)`, hits / 2000 <= 0.16, hits);
  let long = 0; for (let i = 0; i < 1000; i++) if (hasMnemonic(pickWords(`long${i}`, 20 + (i % 21)).join(' '))) long++;
  check(`AT S1 (false positive): random 20-40 dictionary-word lists flagged ≤ 4% (${(long / 10).toFixed(1)}%)`, long / 1000 <= 0.04, long);
  const typo = SEED12.replace('sausage', 'sausge');
  const eleven = `my seed phrase is ${SEED12.split(' ').slice(0, 11).join(' ')}`;
  check('AT S3: a seed with one typo or one word missing (with seed wording) → "maybe" (a warning, never a delete)', detectSecret(`seed: ${typo}`) === 'maybe' && detectSecret(eleven) === 'maybe' && !hasMnemonic(typo));
  check('AT S3: a seed pasted with one Cyrillic look-alike letter ("sausagе") → a seed (homoglyphs folded)', detectSecret(SEED12.replace('sausage', 'sausagе')) === 'seed');
  check('AT S3 (false positive): 11 dictionary words without seed wording → nothing', detectSecret(SEED12.split(' ').slice(0, 11).join(' ')) === null);
  const abbr = SEED12.split(' ').map((w) => w.slice(0, 4)).join(' ');
  check('AT S4: a seed written as the first 4 letters of each word → a seed', detectSecret(abbr) === 'seed', abbr);
  check('AT S4 (false positive): ordinary short-word chat is not read as abbreviations', detectSecret('gm all, wen moon? this team will ship soon, hold on, buy more, sell less, have fun') === null);
  let electrum = null;
  for (let i = 0; i < 200000 && !electrum; i++) { const ws = pickWords(`el${i}`, 12); if (createHmac('sha512', 'Seed version').update(ws.join(' ')).digest('hex').startsWith('01') && !validMnemonic(ws)) electrum = ws.join(' '); }
  check('AT S5: an Electrum "standard" seed (Electrum version, no BIP-39 checksum) → a seed', !!electrum && detectSecret(electrum) === 'seed');
  const w = mk();
  await w.say(GROUP, user(MEMBER), null, { poll: { id: 'p', question: 'is this my seed?', options: SEED12.split(' ').map((t) => ({ text: t })) } });
  const pollDel = w.tg.of('deleteMessage').length; advance(31_000);
  await w.say(GROUP, user(MEMBER), 'is this right?', { quote: { text: SEED12, position: 0 } });
  check('AT S11: a seed in a poll and in a quote → deleted', pollDel === 1 && w.tg.of('deleteMessage').length === 2, JSON.stringify(w.tg.calls.map((c) => c.method)));
  w.tg.clear(); advance(31_000);
  await w.say(GROUP, user(MEMBER), `seed: ${typo}`);
  check('AT S3 (runner): a near-miss seed → a warning as a reply, removed after 60 s; the message is not deleted', w.tg.of('deleteMessage').length === 0 && w.tg.sent().length === 1 && /even with a word wrong or missing/.test(w.tg.sent()[0].text) && w.tg.sent()[0].reply_parameters?.message_id === mid);
  finish(w);
}

/* ---------- keys (S7, S8, S9, S10) and checksums (F1, F2, F3) ---------- */
{
  const priv = Buffer.from('0c28fca386c7a227600b2fe50b7cae11ec86d3bf1fbe471be89827e19d72aa1d', 'hex'); // the Bitcoin wiki example key
  const wifU = b58check(Buffer.concat([Buffer.from([0x80]), priv]));
  const wifC = b58check(Buffer.concat([Buffer.from([0x80]), priv, Buffer.from([1])]));
  const xprv = 'xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi'; // BIP-32 test vector 1
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pair = Buffer.concat([privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32), publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)]);
  const solB58 = b58(pair); const solArr = `[${[...pair].join(',')}]`;
  const pocSol = '4Z7cXSyeFR8wNGMVXUE1TwtKn5D5Vu7FzEv69dokLv7KrQk7h6pu4LF8ZRR9yQBhc7uSM6RTTZtU1fmaxiNrxXrs';
  const pocArr = `[${Array.from({ length: 64 }, (_, i) => (i * 37 + 11) % 256).join(',')}]`;
  const fmts = [[wifU, 'wif'], [wifC, 'wif'], [xprv, 'xprv'], [solB58, 'solana'], [pocSol, 'solana'], [solArr, 'key-array']];
  check('AT S7: WIF (both forms), xprv, a Solana base58 secret key and its 64-byte array → a key, even without any wording', fmts.every(([k, f]) => keyFormat(k) === f && detectSecret(k) === 'key'), JSON.stringify(fmts.map(([k, f]) => [f, keyFormat(k)])));
  check('AT S7: a 64-number array that is not a key pair counts only with "private key" wording', detectSecret(`my private key ${pocArr}`) === 'key' && detectSecret(`bytes: ${pocArr}`) === null);
  const sig = b58(createHash('sha512').update('a solana signature').digest());
  const corrupt = `${wifU.slice(0, 20)}${wifU[20] === 'A' ? 'B' : 'A'}${wifU.slice(21)}`;
  check('AT S7 (false positive): a Solana tx signature (64 bytes, not a key pair), a WIF with a broken checksum, an xpub, addresses → not a key',
    detectSecret(`tx sig ${sig}`) === null && keyFormat(corrupt) === null && keyFormat('xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8') === null
    && detectSecret('send SOL to 7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV') === null && detectSecret('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq') === null);
  check('AT S8: a bare 0x… 64-hex with nothing else → "maybe" (warned, not deleted); with other words and no key wording → nothing', detectSecret(`0x${KEY}`) === 'maybe' && detectSecret(`my buy went through 0x${KEY}`) === null);
  check('AT S9: "my key is <64 hex>" next to "transaction" → a key ("key" wins over tx words); "public key" does not', detectSecret(`got drained, my key is ${KEY} can someone check the transaction`) === 'key' && detectSecret(`my nostr public key ${KEY}`) === null);
  check('AT S10: "key/<hex>" and "<hex>/" are not links → a key; a real explorer link is still skipped', detectSecret(`key/${KEY}`) === 'key' && detectSecret(`${KEY}/`) === 'key' && detectSecret(`etherscan.io/tx/0x${KEY}`) === null);
  const sums = [`leeway-mcp 0.9.1 released. SHA-256: ${SHA_EMPTY}`, `${SHA_EMPTY}  leeway-mcp-0.9.1.tgz`, `${SHA_EMPTY} *dist/leeway.zip`, `sha256sum ${SHA_EMPTY}`, `const SALT = "${SHA_EMPTY}";`, `merkle root ${SHA_EMPTY}`,
    `digest ${SHA_EMPTY}`, `nonce: ${SHA_EMPTY}`, `keccak256 ${SHA_EMPTY}`, `${BTC_TXID} confirmed?`, `sent it, ${BTC_TXID}`, `0x${SHA_EMPTY}`];
  check('AT F1 (false positive): release checksums, sha256sum lines, salts, merkle roots, digests, nonces, keccak, a txid with "confirmed?" / "sent" → never deleted',
    sums.every((t) => !['key', 'seed'].includes(detectSecret(t))), JSON.stringify(sums.filter((t) => ['key', 'seed'].includes(detectSecret(t)))));
  check('AT F1: a 64-hex inside a code / pre entity is not read as a key; a seed in a code block still is',
    secretInfo(`look: ${KEY}`, { entities: [{ type: 'code', offset: 6, length: 64 }] }) === null && secretInfo(`ok ${SEED12}`, { entities: [{ type: 'pre', offset: 3, length: SEED12.length }] })?.kind === 'seed');
  check('AT F1: "<64 hex>  thanks." is not a sha256sum line → still a key (the file name needs an extension or a path)', detectSecret(`${KEY}  thanks.`) === 'key');
  const w = mk({}, { linked: -1005550001111 });
  await w.say(GROUP, user(ADMIN, 'Arthur'), BTC_TXID);
  const adminDel = w.tg.of('deleteMessage').length; const adminNote = w.tg.sent()[0]?.text || '';
  w.tg.clear(); advance(31_000);
  await w.say(GROUP, user(STAFF, 'Team'), KEY);
  const staffDel = w.tg.of('deleteMessage').length;
  w.tg.clear(); advance(31_000);
  await w.say(GROUP, { id: 777000, is_bot: false, first_name: 'Telegram' }, `New release, digest ${KEY}`, { sender_chat: { id: -1005550001111, type: 'channel' }, is_automatic_forward: true });
  await w.say(GROUP, { id: 777000, is_bot: false, first_name: 'Telegram' }, KEY, { sender_chat: { id: -1005550001111, type: 'channel' }, is_automatic_forward: true });
  const fwdDel = w.tg.of('deleteMessage').length;
  w.tg.clear(); advance(31_000);
  await w.say(GROUP, CHANNEL_BOT, KEY, { sender_chat: { id: -1005550001111, type: 'channel', title: 'Leeway' } }); // an admin posting as the linked channel
  const linkedDel = w.tg.of('deleteMessage').length;
  w.tg.clear(); advance(31_000);
  await w.say(GROUP, user(ADMIN, 'Arthur'), SEED12);
  const adminSeed = w.tg.of('deleteMessage').length;
  w.tg.clear(); advance(31_000);
  await w.say(GROUP, user(MEMBER), KEY);
  check('AT F2/F3: a bare 64-hex from an admin → a note, not deleted; from staff, the linked channel\'s auto-forward or posting as the linked channel → not deleted',
    adminDel === 0 && /64-character hex key\. If it is a checksum/.test(adminNote) && staffDel === 0 && fwdDel === 0 && linkedDel === 0, JSON.stringify({ adminDel, adminNote: adminNote.slice(0, 50), staffDel, fwdDel, linkedDel }));
  check('AT F2: …but an admin\'s seed phrase is still deleted, and a member\'s bare 64-hex too', adminSeed === 1 && w.tg.of('deleteMessage').length === 1);
  finish(w);
}

/* ---------- names (H1, H2, R2, P2-7) ---------- */
{
  const homo = ['ꓡꓰꓰꓪꓮꓬ', 'ᏞᎬᎬᏔᎪᎽ', 'ᎪᎠᎷᏆN', 'Lеեwау', 'օfficial', 'Leewɑy', 'Lɛɛway', '\u202Etroppus yaweeL', '\u202Enimda_yaweel', 'ΑΔΜΙΝ', 'L.e.e.w.a.y', 'Lee\u200Dway', 'ꓮꓓꓟꓲꓠ', 'Le e way', 'LeeW a y'];
  check('AT H1: Lisu, Cherokee, Armenian, Latin alpha / open e, Greek capitals, right-to-left override, dotted and joined fragments → flagged', homo.every((n) => staffTerm(n)), JSON.stringify(homo.filter((n) => !staffTerm(n))));
  check('AT H1: "\u202Etroppus yaweeL" (shows as "Leeway Support") is strong (mutable); "ΑΔΜΙΝ" reads as admin', nameInfo('\u202Etroppus yaweeL').strong && staffTerm('ΑΔΜΙΝ') === skeleton('admin'));
  const none = ['Lee Wayne', 'Ashlee Wayland', 'unofficial trader', 'Ivan Supportov', 'Kalee Way', 'Officially Bob', 'Adminah'];
  check('AT H2 (false positive): Lee Wayne, Ashlee Wayland, unofficial, Supportov and friends → not flagged at all', none.every((n) => !staffTerm(n)), JSON.stringify(none.map((n) => [n, staffTerm(n)]).filter(([, t]) => t)));
  const weak = ['Leeway Fan', 'Leeway Holder 🌊', 'Team Rocket', 'Dream Team BTC', 'Mod Sam', 'Steam Team'];
  check('AT H2 (false positive): Leeway Fan / Holder, Team Rocket, Dream Team, Mod Sam, Steam Team → at most a warning, never strong (never muted)', weak.every((n) => !nameInfo(n).strong), JSON.stringify(weak.filter((n) => nameInfo(n).strong)));
  const strong = [['Leeway Support'], ['Leeway', 'leeway_admin'], ['Team Leeway'], ['Leeway Mod'], ['Leeway Official'], ['Kate', 'leewaymcp_'], ['Leeway MCP'], ['LeewayHelpDesk'], ['Leeway Админ']];
  check('AT P2-7: "Leeway + a staff word" and near copies of the official usernames are strong', strong.every((n) => nameInfo(...n).strong), JSON.stringify(strong.filter((n) => !nameInfo(...n).strong)));
  const w = mk({ PROBOT_GUARD_RESTRICT: '1' });
  for (const n of [...weak, 'Crypto Mod', 'Dream Team']) { await w.join(GROUP, [user(++mid * 10 + 7, n)]); advance(1000); }
  check('AT H2 (runner, RESTRICT=1): weak staff-like names are warned about but never muted', w.tg.of('restrictChatMember').length === 0 && nameWarns(w.tg).length >= 5, JSON.stringify(w.tg.of('restrictChatMember')));
  finish(w);
  const w2 = mk({ PROBOT_GUARD_RESTRICT: '1' });
  await w2.say(GROUP, user(MEMBER + 1, 'Leeway', { last_name: 'Support', username: 'Leeway_Support_Desk' }), 'gm');
  const r2 = nameWarns(w2.tg); const r2o = sentTo(w2.tg, OWNER);
  await w2.say(GROUP, user(MEMBER + 1, 'Leeway', { last_name: 'Support', username: 'Leeway_Support_Desk' }), 'anyone need help?');
  check('AT R2: a long-time member posting as "Leeway Support" → one warning and an owner notice, no mute (not a new member)',
    r2.length === 1 && /this member/.test(r2[0].text) && r2o.length === 1 && /long-time member/.test(r2o[0].text) && nameWarns(w2.tg).length === 1 && w2.tg.of('restrictChatMember').length === 0);
  w2.tg.clear();
  await w2.say(GROUP, user(ADMIN, 'Leeway', { last_name: 'Admin' }), 'hello');
  await w2.say(GROUP, user(MEMBER + 2, 'Leeway Fan'), 'gm');
  check('AT R2 (false positive): an admin named "Leeway Admin" and a long-time "Leeway Fan" → nothing', w2.tg.sent().length === 0);
  finish(w2);
}

/* ---------- links (L1 to L5, new-strict, P2-5) ---------- */
{
  const L = {
    'https://bit.ly/3LeewayClaim': 'shortener', 'https://www.google.com/url?q=https://leeway-claim.xyz': 'redirect:lookalike', 'https://claim-airdrop-rewards.xyz/connect-wallet': 'lure-host',
    'http://45.13.22.9/leeway/claim': 'raw-ip', 'tg://resolve?domain=Leeway_Support': 'fake-support', 'tg://resolve?domain=LeewayHelpDesk': 'fake-support',
    'https://ipfs.io/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/claim.html': 'ipfs', 'https://telegra.ph/Leeway-Announcement-12-11': 'telegraph-brand',
    'https://leeway.app/': 'brand-host', 'https://leeway-mcp.org/': 'brand-host', 'https://wallet-sync.pages.dev/': 'lure-host', 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi': 'ipfs',
  };
  const got = Object.entries(L).map(([u, want]) => [u, linkVerdict(u), want]);
  check('AT L1: shorteners, redirects, drainer hosts, raw IPs, tg://resolve, IPFS, telegra.ph about Leeway, Leeway-branded hosts → flagged for new members', got.every(([, g, w]) => g === w), JSON.stringify(got.filter(([, g, w]) => g !== w)));
  const allTier = ['https://bit.ly/x', 'http://45.13.22.9/', 'https://ipfs.io/ipfs/x', 'https://leeway.app/', 'https://telegra.ph/Leeway-Announcement-12-11'].map((u) => linkVerdict(u, '', [], { tier: 'all' }));
  check('AT L1: for long-time members (LINKS=all) the new-member-only patterns are not applied; redirects, tg:// and drainer hosts are',
    allTier.every((v) => v === null) && linkVerdict('tg://resolve?domain=Leeway_Support', '', [], { tier: 'all' }) === 'fake-support' && linkVerdict('https://claim-airdrop-rewards.xyz', '', [], { tier: 'all' }) === 'lure-host'
    && linkVerdict('https://www.google.com/url?q=https://leeway-claim.xyz', '', [], { tier: 'all' }) === 'redirect:lookalike', JSON.stringify(allTier));
  const okLinks = ['https://walletconnect.com', 'https://support.metamask.io/start', 'https://phantom.app', 'https://coinbase.com/wallet', 'https://www.google.com/search?q=leeway', 'https://x.com/intent/post?url=https://leeway.icu',
    'https://app.uniswap.org', 'https://etherscan.io/tx/0xabc', 'https://mirror.xyz/a', 'https://t.me/durov', 'tg://resolve?domain=leewaymcp', 'https://linear.app', 'leewayhertz.com', 'https://binance.com/en/support'];
  check('AT L1 (false positive): ordinary links (wallet sites, support pages, search, share links, explorers, other projects) → not flagged for new members', okLinks.every((u) => linkVerdict(u) === null), JSON.stringify(okLinks.map((u) => [u, linkVerdict(u)]).filter(([, v]) => v)));
  const ment = ['DM @ Leeway_Support for the airdrop', 'DM Leeway_Support on telegram to claim', 'go t[.]me/Leeway_Support', 'go to t.me/ Leeway_Support', 'DM ＠Leeway_Support', 'write to Leeway_Admin_Desk'];
  check('AT L2: spaced, @-less, t[.]me, "t.me/ name" and fullwidth ＠ mentions of a fake support account → flagged', ment.every((t) => scanMessageLinks({ text: t })), JSON.stringify(ment.filter((t) => !scanMessageLinks({ text: t }))));
  const quiet = ['DM the admins if stuck', 'ask leewaymcp channel', 'my_wallet got drained', 'import leeway_mcp in python', 'Leeway support is great', 'contact support@leeway.icu', 'reach out to alice_dev'];
  check('AT L2 (false positive): "DM the admins", the official name, ordinary underscored words, a support e-mail → not flagged', quiet.every((t) => !scanMessageLinks({ text: t })), JSON.stringify(quiet.map((t) => [t, scanMessageLinks({ text: t })]).filter(([, v]) => v)));
  const filler = Array.from({ length: 60 }, (_, i) => `site${i}.example`).join(' ');
  check('AT L3: a scam link after 60 harmless ones → still found (no 30-link cap)', scanMessageLinks({ text: `${filler} leeway-claim.com` })?.reason === 'lookalike');
  const w = mk();
  await w.join(GROUP, [user(NEWBIE, 'Nina')]); w.tg.clear();
  await w.say(GROUP, user(NEWBIE, 'Nina'), 'Official airdrop is live 👇', { via_bot: { id: 1, is_bot: true, username: 'somebot' }, reply_markup: { inline_keyboard: [[{ text: 'Claim $LEEWAY', url: 'https://leeway-claim.com/connect' }]] } });
  const l4 = w.tg.of('deleteMessage').length; advance(61_000);
  await w.say(GROUP, user(NEWBIE, 'Nina'), 'login', { reply_markup: { inline_keyboard: [[{ text: 'leeway.icu', login_url: { url: 'https://evil.example/auth' } }]] } });
  const l4b = w.tg.of('deleteMessage').length; advance(61_000);
  await w.say(GROUP, user(NEWBIE, 'Nina'), 'support here', { entities: [{ type: 'text_link', offset: 0, length: 7, url: 'tg://resolve?domain=Leeway_Support' }] });
  check('AT L4/L5: an inline URL button, a login_url button showing "leeway.icu", a hidden tg://resolve link → deleted (new member)', l4 === 1 && l4b === 2 && w.tg.of('deleteMessage').length === 3, JSON.stringify([l4, l4b]));
  w.tg.clear(); advance(61_000);
  await w.say(GROUP, user(NEWBIE, 'Nina'), 'nice', { reply_markup: { inline_keyboard: [[{ text: 'Docs', url: 'https://leeway.icu/docs.html' }, { text: 'Repo', url: 'https://github.com/Leeway-mcp/Leeway-mcp' }]] } });
  check('AT L4 (false positive): buttons to leeway.icu and the repo → left alone', w.tg.of('deleteMessage').length === 0);
  finish(w);
  const s = mk({ PROBOT_GUARD_LINKS: 'new-strict' });
  await s.join(GROUP, [user(NEWBIE, 'Nina')]); s.tg.clear();
  for (const t of ['https://leeway.icu/docs.html', 'https://github.com/Leeway-mcp/Leeway-mcp/issues/1', 'https://t.me/leewaymcp', 'https://www.npmjs.com/package/leeway-mcp', 'https://x.com/Leewayicu']) await s.say(GROUP, user(NEWBIE, 'Nina'), t);
  const strictOk = s.tg.of('deleteMessage').length;
  await s.say(GROUP, user(NEWBIE, 'Nina'), 'look https://github.com/someone/else');
  await s.say(GROUP, user(NEWBIE, 'Nina'), 'join https://t.me/+AbCdEf123');
  await s.say(GROUP, user(MEMBER), 'old member: https://github.com/someone/else');
  check('AT P2-5 new-strict: a new member\'s official links stay, any other link (even GitHub, a t.me invite) is deleted; long-time members untouched',
    strictOk === 0 && s.tg.of('deleteMessage').length === 2 && /held back for the first day/.test(s.tg.sent().find((b) => /Removed a link/.test(b.text))?.text || ''), JSON.stringify({ strictOk, del: s.tg.of('deleteMessage').length }));
  finish(s);
}

/* ---------- posting as a channel (C1, P1-1) ---------- */
{
  const w = mk({ PROBOT_GUARD_LINKS: 'all' }, { linked: -1005550001111 });
  const asChannel = { sender_chat: FOREIGN_CHANNEL };
  await w.say(GROUP, CHANNEL_BOT, 'Claim your $LEEWAY airdrop: https://leeway-claim.com/connect', asChannel);
  const del1 = w.tg.of('deleteMessage').length;
  const warn = nameWarns(w.tg); const own = sentTo(w.tg, OWNER);
  w.tg.clear(); advance(61_000);
  await w.say(GROUP, CHANNEL_BOT, `New CA after migration: ${FAKE_CA} buy now`, asChannel);
  const ca = w.tg.sent().filter((b) => /not the \$LEEWAY contract/.test(b.text));
  check('AT C1: a post sent as a foreign channel → its scam link deleted, its fake CA answered', del1 === 1 && ca.length === 1, JSON.stringify({ del1, ca: ca.length }));
  check('AT C1: …its title "Leeway Support" is name-checked: a warning in the group and a channel notice to the owner (no mute: channels cannot be muted)',
    warn.length === 1 && /posting as a channel/.test(warn[0].text) && own.length === 1 && /sent as a channel/.test(own[0].text) && own[0].text.includes('-1009998887776') && w.tg.of('restrictChatMember').length === 0);
  w.tg.clear(); advance(61_000);
  await w.say(GROUP, CHANNEL_BOT, 'new link https://leeway-claim.com', { sender_chat: { id: -1005550001111, type: 'channel', title: 'Leeway' } });
  await w.say(GROUP, CHANNEL_BOT, `CA ${FAKE_CA}`, { sender_chat: { id: -1005550001111, type: 'channel', title: 'Leeway' } });
  check('AT C1 (false positive): the group\'s linked channel (getChat linked_chat_id) is trusted like an anonymous admin', w.tg.of('deleteMessage').length === 0 && w.tg.sent().length === 0);
  finish(w);
  const w2 = mk({ PROBOT_GUARD_LINKS: 'all', PROBOT_GUARD_STAFF: `${STAFF},-1009998887776` });
  await w2.say(GROUP, CHANNEL_BOT, 'https://leeway-claim.com', { sender_chat: FOREIGN_CHANNEL });
  check('AT P1-1: a channel id (-100…) in PROBOT_GUARD_STAFF is accepted and trusted', w2.guard.config.staff.has('-1009998887776') && w2.tg.of('deleteMessage').length === 0 && w2.tg.sent().length === 0);
  await w2.say(GROUP, { id: 5555, is_bot: true, first_name: 'Some', username: 'some_bot' }, 'https://leeway-claim.com');
  check('AT P1-1: a real bot (no sender_chat) is still skipped', w2.tg.of('deleteMessage').length === 0);
  finish(w2);
}

/* ---------- restart (R1, P3-5) ---------- */
{
  const dataDir = path.join(tmp, 'state-r1');
  const w1 = mk({}, {}, { dataDir });
  await w1.join(GROUP, [user(NEWBIE, 'Nina')]);
  await w1.say(GROUP, user(MEMBER), SEED12); // its warning is pending deletion
  const warnId = w1.tg.nextId;
  await w1.bot.guardTick(); // saves the state file
  const raw = fs.readFileSync(path.join(dataDir, 'chatguard.json'), 'utf8');
  check('AT P3-5: the state file holds keyed hashes and times only (no user id, no text)', !/900300|900200|Nina|legal|winner/.test(raw) && JSON.parse(raw).v === 1 && Object.keys(JSON.parse(raw).joins).length === 1, raw.slice(0, 200));
  advance(10 * 60_000);
  const w2 = mk({}, {}, { dataDir }); // the process restarted
  await w2.bot.guardTick();
  check('AT P3-5: after a restart the previous run\'s pending warning is removed at the first tick', w2.tg.of('deleteMessage').some((b) => b.message_id === warnId), JSON.stringify(w2.tg.of('deleteMessage')));
  w2.tg.clear();
  await w2.say(GROUP, user(NEWBIE, 'Nina'), 'airdrop: https://leeway-claim.com/connect');
  check('AT R1: a member who joined 10 min before a restart posts a scam link → deleted (join time restored)', w2.tg.of('deleteMessage').length === 1);
  advance(24 * 3_600_000); await w2.bot.guardTick();
  const w3 = mk({}, {}, { dataDir });
  check('AT P3-5: join records expire after 24 h, also on disk', w3.guard.memory().joins === 0 && Object.keys(JSON.parse(fs.readFileSync(path.join(dataDir, 'chatguard.json'), 'utf8')).joins).length === 0);
  fs.writeFileSync(path.join(dataDir, 'chatguard.json'), '{not json');
  const logs = []; const g = createChatGuard({ cfg: parseGuardConfig({ PROBOT_GUARD_CHATS: GROUP }), now, log: (m) => logs.push(m), dataDir });
  check('AT P3-5: an unreadable state file → a fresh start with a log line, no crash', g.memory().joins === 0 && logs.some((l) => /state file unreadable/.test(l)));
  finish(w1); finish(w2); finish(w3);
}

/* ---------- restrict mode, limits, digest (K1, K2, K3, P1-3, P2-4) ---------- */
{
  const w = mk({ PROBOT_GUARD_RESTRICT: '1' });
  for (let i = 0; i < 5; i++) await w.join(GROUP, [user(SCAMMER + i + 10, `Leeway Admin ${i}`)]);
  w.tg.clear();
  await w.join(GROUP, [user(SCAMMER + 50, 'Leeway', { last_name: 'Support' })]);
  const order = w.tg.calls.map((c) => c.method);
  const r = w.tg.of('restrictChatMember').find((b) => b.user_id === SCAMMER + 50);
  const btn = w.tg.sent().find((b) => JSON.stringify(b.reply_markup || {}).includes(`cg:ok:${SCAMMER + 50}`));
  check('AT K1: after 5 decoys, a 6th strong name is still warned with its own Approve button (exempt from the limit), and muted only after that warning',
    !!btn && !!r && order.indexOf('sendMessage') < order.indexOf('restrictChatMember'), JSON.stringify(order));
  check('AT P1-3: the mute has until_date about 24 h ahead', r && Math.abs(r.until_date - (nowSec() + 24 * 3600)) <= 2, JSON.stringify(r));
  const st = await w.say(GROUP, user(ADMIN), '/guard muted');
  const mutedReply = w.tg.sent().find((b) => /Muted by the chat guard/.test(b.text));
  check('AT P1-3: /guard muted lists the 6 muted members with Approve buttons and the hours left', /Muted by the chat guard/.test(st) && (st.match(/member \d+<\/a>/g) || []).length === 6 && /2[34] h left/.test(st)
    && JSON.stringify(mutedReply?.reply_markup || {}).includes(`cg:ok:${SCAMMER + 50}`), st);
  finish(w);
  // the warning cannot be posted → no mute; it goes into the batched warning, and the mute follows that one
  const wf = mk({ PROBOT_GUARD_RESTRICT: '1' }, { sendFails: true });
  await wf.join(GROUP, [user(SCAMMER + 60, 'Leeway Admin')]);
  check('AT P1-3: when the Approve warning cannot be posted, nobody is muted', wf.tg.of('restrictChatMember').length === 0);
  wf.tg.sendFails = false; wf.tg.clear();
  await wf.bot.guardTick();
  const batch = wf.tg.sent().find((b) => /more member has a name/.test(b.text));
  const ord = wf.tg.calls.map((c) => c.method);
  check('AT P1-3: …the next tick posts it in a batched warning with an Approve button, then mutes (24 h)', !!batch && JSON.stringify(batch.reply_markup).includes(`cg:ok:${SCAMMER + 60}`)
    && wf.tg.of('restrictChatMember')[0]?.user_id === SCAMMER + 60 && ord.indexOf('sendMessage') < ord.indexOf('restrictChatMember'), JSON.stringify(ord));
  finish(wf);
  // raid: warnings over the limit are batched, not dropped
  const wr = mk();
  for (let i = 0; i < 9; i++) await wr.join(GROUP, [user(810000 + i, `Leeway Support ${i}`)]);
  const one = nameWarns(wr.tg).length;
  advance(6 * 60_000); await wr.bot.guardTick();
  const batched = wr.tg.sent().find((b) => /4 more members have names/.test(b.text));
  check('AT P2-4: a raid of 9 → 5 warnings at once, the other 4 in one batched warning on the next tick (with a link to each)', one === 5 && !!batched && (batched.text.match(/tg:\/\/user\?id=81000\d/g) || []).length === 4, batched?.text);
  finish(wr);
  // K2: owner budget used up by decoys → the 11th is in the digest
  const wo = mk();
  for (let i = 0; i < 10; i++) { await wo.join(GROUP, [user(SCAMMER + 100 + i, `Leeway Mod ${i}`)]); advance(1000); }
  wo.tg.clear();
  await wo.join(GROUP, [user(SCAMMER + 999, 'Leeway Support', { username: 'leeway_real_support' })]);
  const immediate = sentTo(wo.tg, OWNER).length;
  await wo.bot.guardTick();
  const digest = sentTo(wo.tg, OWNER).find((b) => /\+\d+ more notice/.test(b.text));
  check('AT K2: 10 decoys use up the hourly owner budget → the 11th goes into the "+N more" digest at the next tick, with its id and username',
    immediate === 0 && !!digest && digest.text.includes(String(SCAMMER + 999)) && digest.text.includes('@leeway_real_support'), digest?.text);
  finish(wo);
  // K3: a decoy CA question does not use up the reply for the real fake CA
  const wc = mk();
  await wc.say(GROUP, user(MEMBER, 'decoy'), 'is the token ca 0x000000000000000000000000000000000000dEaD?');
  advance(5_000);
  await wc.say(GROUP, user(SCAMMER, 'Max'), `NEW CA (v2 migration): ${FAKE_CA} buy before listing`);
  const cr = wc.tg.sent().filter((b) => /not the \$LEEWAY contract/.test(b.text));
  check('AT K3: a decoy address and then the real fake CA → both answered (the limit is per address)', cr.length === 2 && cr[1].reply_parameters.message_id === mid);
  advance(5_000);
  await wc.say(GROUP, user(SCAMMER, 'Max'), `again: CA ${FAKE_CA}`);
  check('AT P2-4: the same address again within 2 minutes → no second reply', wc.tg.sent().filter((b) => /not the \$LEEWAY contract/.test(b.text)).length === 2);
  for (let i = 0; i < 8; i++) { advance(1000); await wc.say(GROUP, user(SCAMMER, 'Max'), `CA 0x${String(i + 1).repeat(40)}`); }
  check(`AT P2-4: at most ${GUARD_LIMITS.ca.max} contract replies per group in 10 minutes`, wc.tg.sent().filter((b) => /not the \$LEEWAY contract/.test(b.text)).length === GUARD_LIMITS.ca.max);
  finish(wc);
}

/* ---------- the Approve button (A1, A2, P3-1) ---------- */
{
  const w = mk({ PROBOT_GUARD_RESTRICT: '1' }, { juniors: [900101] });
  await w.join(GROUP, [user(SCAMMER, 'Leeway Support')]);
  w.tg.clear();
  const j = await w.press(GROUP, user(900101, 'junior admin'), `cg:ok:${SCAMMER}`);
  check('AT A2: an admin without the "Ban users" right cannot approve', /Ban users/.test(j) && w.tg.of('restrictChatMember').length === 0);
  w.tg.clear();
  const nf = await w.press(GROUP, user(ADMIN), `cg:ok:${MEMBER}`, 77777);
  check('AT A2: approving a member the guard did not mute → refused, nothing lifted', /has not muted this member/.test(nf) && w.tg.of('restrictChatMember').length === 0);
  w.tg.members.set(String(SCAMMER), { status: 'kicked', until_date: 0 }); // banned by hand later
  w.tg.clear();
  const k = await w.press(GROUP, user(ADMIN), `cg:ok:${SCAMMER}`, 77, );
  check('AT A1: the target was banned by hand since → Approve does not lift anything (getChatMember first)', /no longer muted/.test(k) && w.tg.of('restrictChatMember').length === 0 && w.tg.of('getChatMember').some((b) => b.user_id === SCAMMER));
  const again = await w.press(GROUP, user(ADMIN), `cg:ok:${SCAMMER}`, 77);
  check('AT A1: …and it is forgotten (a second tap: nothing to approve)', /has not muted this member/.test(again));
  finish(w);
  const wb = mk({ PROBOT_GUARD_RESTRICT: '1' });
  for (let i = 0; i < 7; i++) await wb.join(GROUP, [user(820000 + i, `Leeway Admin ${i}`)], user(820000 + i));
  const warnMsg = { message_id: 4321, chat: { id: Number(GROUP), type: 'supergroup' }, reply_markup: { inline_keyboard: [[{ text: '✅ Approve 1', callback_data: 'cg:ok:820000' }, { text: '✅ Approve 2', callback_data: 'cg:ok:820001' }]] } };
  wb.tg.clear();
  await wb.bot.handleUpdate({ update_id: ++uid, callback_query: { id: 'cqb', from: user(ADMIN), data: 'cg:ok:820000', message: warnMsg } });
  const edit = wb.tg.of('editMessageReplyMarkup')[0];
  check('AT P3-1: approving one member of a batched warning removes only that button', JSON.stringify(edit?.reply_markup) === JSON.stringify({ inline_keyboard: [[{ text: '✅ Approve 2', callback_data: 'cg:ok:820001' }]] }) && wb.tg.of('restrictChatMember')[0]?.permissions?.can_send_messages === true, JSON.stringify(edit));
  finish(wb);
}

/* ---------- /guard off (T1, P2-6) and a demotion (T2, P3-2) ---------- */
{
  const w = mk({}, { juniors: [900101] });
  const j = await w.say(GROUP, user(900101, 'junior'), '/guard off');
  check('AT T1: an admin without "Delete messages" / "Ban users" cannot turn the guard off', w.guard.active(GROUP) && /Only the group owner or an admin with/.test(j));
  advance(61_000);
  const anon = await w.say(GROUP, { id: 1087968824, is_bot: true, first_name: 'Group', username: 'GroupAnonymousBot' }, '/guard off', { sender_chat: { id: Number(GROUP), type: 'supergroup' } });
  check('AT T1: an anonymous admin cannot turn it off (the bot cannot see their rights)', w.guard.active(GROUP) && /as yourself/.test(anon));
  w.tg.clear(); advance(61_000);
  await w.say(GROUP, user(ADMIN, 'Ann', { username: 'ann_admin' }), '/guard off');
  const own = sentTo(w.tg, OWNER);
  check('AT T1: an admin with rights → off, and the owner is told who and until when', !w.guard.active(GROUP) && own.length === 1 && own[0].text.includes(String(ADMIN)) && /@ann_admin/.test(own[0].text) && /\d\d:\d\d UTC/.test(own[0].text));
  advance(59 * 60_000); await w.bot.guardTick();
  check('AT P2-6: still off after 59 minutes', !w.guard.active(GROUP));
  w.tg.clear(); advance(61_000); await w.bot.guardTick();
  check('AT P2-6: back on by itself after 60 minutes, and the owner is told', w.guard.active(GROUP) && sentTo(w.tg, OWNER).some((b) => /back <b>on<\/b>/.test(b.text)));
  finish(w);
  const w2 = mk({ PROBOT_GUARD_LINKS: 'all' }, { admins: [ADMIN, 900102] });
  await w2.say(GROUP, user(900102, 'ex-admin'), `CA ${FAKE_CA} buy`); // caches "admin"
  w2.tg.admins.delete('900102');
  await w2.memberUpdate(GROUP, user(900102), user(ADMIN), 'administrator', 'member');
  w2.tg.clear();
  await w2.say(GROUP, user(900102, 'ex-admin'), 'airdrop https://leeway-claim.com/connect');
  check('AT T2: a demotion (chat_member update) clears the admin cache at once → the ex-admin\'s scam link is deleted', w2.tg.of('deleteMessage').length === 1);
  finish(w2);
}

/* ---------- edits (E1, P2-3) and contract wording (ca-probe, P3-3) ---------- */
{
  const w = mk();
  const m = msgOf(GROUP, user(SCAMMER, 'Max'), `CA: ${TOKEN}`);
  await w.bot.handleUpdate({ update_id: ++uid, message: m });
  advance(10_000); w.tg.clear();
  await w.bot.handleUpdate({ update_id: ++uid, edited_message: { ...m, text: `CA: ${FAKE_CA} (v2, buy here)`, edit_date: nowSec() } });
  check('AT E1: a real CA edited into a fake one → the /ca reply', w.tg.sent().filter((b) => /not the \$LEEWAY contract/.test(b.text)).length === 1);
  advance(10_000);
  await w.bot.handleUpdate({ update_id: ++uid, edited_message: { ...m, text: `CA: ${FAKE_CA} (v2!!)`, edit_date: nowSec() } });
  check('AT P2-3: editing it again within 2 minutes → no second reply (per group and address)', w.tg.sent().filter((b) => /not the \$LEEWAY contract/.test(b.text)).length === 1);
  finish(w);
  const A = FAKE_CA;
  const evade = [`Leeway migrated, new address ${A}`, `$LEEWAY v2 ${A} 🚀`, `СА: ${A}`, `C A ${A}`, `c0ntract ${A}`, `новый контракт ${A}`, `ape in now ${A}`, `CA: 0x1234567890abcdef\u200B1234567890abcdef12345678`, `CA:\n0x1234567890abcdef1234567890abcdef1234567\n8`];
  check('AT P3-3: contract wording evasions (address, v2, Cyrillic СА, "C A", c0ntract, контракт, ape in, a zero-width space or a line break inside the address) → answered',
    evade.every((t) => fakeContractMention(t)), JSON.stringify(evade.filter((t) => !fakeContractMention(t))));
  const fp = [`bought tokens from my wallet ${A}, did it go through?`, `sent the tokens to ${A}`, `${A} is my cold wallet`, `my address ${A}`, `buy tx 0x${KEY}`];
  check('AT P3-3 (false positive): someone\'s own wallet, a transfer, a tx hash → no reply', fp.every((t) => !fakeContractMention(t)), JSON.stringify(fp.filter((t) => fakeContractMention(t))));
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
  const bad = ALL_SENDS.filter((b) => !(String(b.chat_id) === GROUP || String(b.chat_id) === OTHER || (String(b.chat_id) === OWNER && /^🛡 <b>Chat guard<\/b>: /.test(b.text))));
  check(`no DMs ever: all ${ALL_SENDS.length} messages sent in this file went to a group, except owner notices to CREW_OWNER_ID`, bad.length === 0, JSON.stringify(bad.slice(0, 3)));
  check('…owner notices: staff-like names, /guard off|on and the digest only', ALL_SENDS.filter((b) => String(b.chat_id) === OWNER).every((b) => /^🛡 <b>Chat guard<\/b>: (?:a new member|a long-time member|a post sent as a channel|turned|back|\+\d+ more)/.test(b.text)));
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
