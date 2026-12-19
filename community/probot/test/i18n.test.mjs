// @LeewayProBot in English, Simplified Chinese and Korean (probot/i18n.mjs; docs/telegram/BOT.md "Languages"): the three
// maps have the same keys and placeholders, the Chinese and Korean texts follow the wording rules of docs/i18n.md
// (server/scripts/i18n-claims.mjs), "the team never DMs first" is in every language, the language comes from
// from.language_code, and every public and Crew Pass command answers in the sender's language. Offline: fake Bot API,
// fake RPC, fake npm and GitHub, an in-memory Crew store.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOKEN } from '../../burns/snapshot.mjs';
import { CALLBACKS } from '../lib.mjs';
import { ROOT, createSources } from '../sources.mjs';
import { PUBLIC_MENUS, createPublicCommands } from '../commands.mjs';
import { createProBot } from '../bot.mjs';
import { LANGS, LANG_NAMES, MESSAGES, errText, fill, langOf, langOfUser, menuFor, placeholders, siteLink, tr } from '../i18n.mjs';
import PRIVACY_I18N from '../i18n/privacy.mjs';
import { WORDING_RULES, WORDING_RULES_KO } from '../../../server/scripts/i18n-claims.mjs';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-i18n-'));
const E18 = 10n ** 18n;
const BOT_TOKEN = '7123456789:AAi18n-SECRET-token-never-in-logs_xyz';
const HAN = /\p{Script=Han}/u; const HANGUL = /\p{Script=Hangul}/u;
const CODES = { en: 'en', zh: 'zh-hans', ko: 'ko' }; // the language_code each language is tested with

/* ---------- the maps ---------- */
const EN = MESSAGES.en;
for (const l of ['zh', 'ko']) {
  const m = MESSAGES[l];
  const missing = Object.keys(EN).filter((k) => !(k in m)); const extra = Object.keys(m).filter((k) => !(k in EN));
  check(`${l}: every English key exists, and no other (${Object.keys(EN).length} keys)`, !missing.length && !extra.length, `missing ${missing.slice(0, 8).join(' ')} · extra ${extra.slice(0, 8).join(' ')}`);
  const ph = Object.keys(EN).filter((k) => k in m && placeholders(EN[k]).join() !== placeholders(m[k]).join());
  check(`${l}: the same {placeholders} as the English text, key by key`, !ph.length, ph.slice(0, 6).map((k) => `${k}: ${placeholders(EN[k])} / ${placeholders(m[k])}`).join('; '));
  const empty = Object.keys(m).filter((k) => typeof m[k] !== 'string' || !m[k].trim());
  check(`${l}: no empty text`, !empty.length, empty.join(' '));
  // Telegram HTML: the tags of each text are the English text's tags (same count per tag), so nothing breaks parse_mode
  const tags = (s) => [...String(s).matchAll(/<\/?([a-z]+)[^>]*>/g)].map((x) => x[0].replace(/\s.*>$/, '>').replace(/^<([a-z]+)\b.*/, '<$1>')).sort().join();
  const badTags = Object.keys(EN).filter((k) => k in m && tags(EN[k]) !== tags(m[k]));
  check(`${l}: the same HTML tags as the English text (Telegram parse_mode)`, !badTags.length, badTags.slice(0, 6).join(' '));
  const raw = Object.keys(m).filter((k) => !k.startsWith('menu.') && /<(?!\/?(b|i|code|pre|a)\b)/.test(m[k])); // menu texts are plain text
  check(`${l}: no bare "<" outside Telegram's tags (written as &lt;) in the HTML texts`, !raw.length, raw.join(' '));
  // commands, product names and URLs stay as they are
  const cmds = (s) => [...String(s).matchAll(/(?<![\w/.])\/[a-z_]+\b/g)].map((x) => x[0]).sort().join();
  const badCmds = Object.keys(EN).filter((k) => k in m && !k.startsWith('menu.') && cmds(EN[k]) !== cmds(m[k]));
  check(`${l}: the same /commands as the English text, untranslated`, !badCmds.length, badCmds.slice(0, 6).map((k) => `${k}: ${cmds(EN[k])} / ${cmds(m[k])}`).join('; '));
  const urls = (s) => [...String(s).matchAll(/https?:\/\/[^\s<)"，。）]+/g)].map((x) => x[0].replace(/[.,:;]$/, '')).sort().join();
  const badUrls = Object.keys(EN).filter((k) => k in m && urls(EN[k]) !== urls(m[k]));
  check(`${l}: the same URLs as the English text`, !badUrls.length, badUrls.join(' '));
  const NAMES = ['Leeway Guard', 'Crew Pass', 'Wallet Watch', '$LEEWAY', 'Robinhood Chain', 'Leeway'];
  const badNames = Object.keys(EN).filter((k) => k in m && NAMES.some((n) => EN[k].includes(n) && !m[k].includes(n)));
  check(`${l}: product names kept in Latin letters (Leeway, Leeway Guard, Crew Pass, Wallet Watch, $LEEWAY, Robinhood Chain)`, !badNames.length, badNames.slice(0, 8).join(' '));
  // the wording rules of docs/i18n.md, over every text and the /privacy lines
  const rules = l === 'zh' ? WORDING_RULES : WORDING_RULES_KO;
  const texts = [...Object.entries(m), ...PRIVACY_I18N[l].map((x, i) => [`privacy[${i}]`, x])];
  const hits = texts.flatMap(([k, v]) => rules.filter(([re]) => re.test(v)).map(([re, why]) => `${k}: ${why} (${v.match(re)[0]})`));
  check(`${l}: wording rules (no audited, guarantee, safety promise, unhackable, rug-proof, anonymous, yield or price talk, partner claims)`, !hits.length, hits.slice(0, 6).join('; '));
  check(`${l}: script check (${l === 'zh' ? 'Han' : 'Hangul'} in the help, the start and the Crew Pass texts)`, ['pb.start', 'pb.help', 'cw.crew.title', 'cw.help.intro', 'w.lo.fix'].every((k) => (l === 'zh' ? HAN : HANGUL).test(m[k])));
}
{
  // "The team never DMs first" stays in every language, wherever the English says it
  const NEVER = { en: /never DMs? (?:you )?first/i, zh: /绝不会先私信/, ko: /절대 먼저 DM을 보내지 않/ };
  const keys = Object.keys(EN).filter((k) => NEVER.en.test(EN[k]));
  check('"never DMs first": the English says it in the safety line, the help, the paid relay and the chat guard', keys.length >= 5 && ['pb.safety', 'cw.help.anti', 'bill.next', 'bill.pay.final', 'cg.secret'].every((k) => keys.includes(k)), keys.join(' '));
  for (const l of ['zh', 'ko']) {
    const miss = keys.filter((k) => !NEVER[l].test(MESSAGES[l][k]));
    check(`${l}: "the team never DMs first" in every text where the English says it (${keys.length})`, !miss.length, miss.join(' '));
  }
  // the not-an-investment line is the same text the radar bot shows
  const { NOT_AN_INVESTMENT } = await import('../../radar-bot/lib.mjs');
  check('bill.notInvestment (English) is the radar bot\'s NOT_AN_INVESTMENT, word for word', EN['bill.notInvestment'] === NOT_AN_INVESTMENT);
}

/* ---------- /privacy, line for line ---------- */
{
  const { PRIVACY_LINES, privacyLines } = await import('../../crew/bot.mjs');
  const { RETENTION } = await import('../../crew/lib/store.mjs');
  const nums = (s) => [...String(s).replace(/\{days\}/g, String(RETENTION.alertDays)).replace(/https?:\/\/\S+/g, '').matchAll(/\d+/g)].map((x) => x[0]).sort().join();
  for (const l of ['zh', 'ko']) {
    const lines = PRIVACY_I18N[l];
    check(`${l} /privacy: as many lines as PRIVACY_LINES (${PRIVACY_LINES.length})`, lines.length === PRIVACY_LINES.length);
    const bad = PRIVACY_LINES.map((e, i) => (nums(e) === nums(lines[i]) ? null : `${i}: ${nums(e)} / ${nums(lines[i])}`)).filter(Boolean);
    check(`${l} /privacy: every line has the same numbers as the English line`, !bad.length, bad.join('; '));
    const out = privacyLines(l);
    check(`${l} /privacy: {days} filled, the policy link kept`, out.every((x) => !/\{days\}/.test(x)) && out[0].includes('https://leeway.icu/privacy.html#crew') && out.join(' ').includes(`${RETENTION.alertDays}`));
  }
  check('English /privacy names the stored language (and privacy.html#crew does: crew-claims)', /Your language/.test(PRIVACY_LINES.join(' ')) && privacyLines('en') === PRIVACY_LINES);
}

/* ---------- picking the language ---------- */
{
  const cases = [['zh', 'zh'], ['zh-hans', 'zh'], ['zh-CN', 'zh'], ['zh-tw', 'zh'], ['zh-HK', 'zh'], ['zh_Hant', 'zh'], ['ZH-HANS', 'zh'], ['ko', 'ko'], ['ko-KR', 'ko'],
    ['en', 'en'], ['en-US', 'en'], ['ru', 'en'], ['ja', 'en'], ['', 'en'], [undefined, 'en'], [null, 'en'], ['zhx', 'en'], ['kor', 'en'], [42, 'en']];
  const bad = cases.filter(([c, w]) => langOf(c) !== w);
  check('langOf: zh / zh-hans / zh-cn / zh-tw / zh-hk -> zh, ko* -> ko, anything else -> en', !bad.length, bad.map(([c]) => String(c)).join(' '));
  check('langOfUser: from.language_code; no user or no code -> en', langOfUser({ language_code: 'zh-hans' }) === 'zh' && langOfUser({}) === 'en' && langOfUser(null) === 'en');
  check('tr: an unknown language is English; a key missing in a language falls back to English; an unknown key throws', tr('fr') === tr('en') && (() => { try { tr('zh')('no.such.key'); return false; } catch { return true; } })());
  check('fill: values in, a missing value leaves the placeholder (the parity check catches it)', fill('a {x} {y}', { x: '$1' }) === 'a $1 {y}');
  check('t.n / t.list per language', tr('en').n(1, 'wallet') === '1 wallet' && tr('en').n(2, 'wallet') === '2 wallets' && tr('zh').n(2, 'wallet') === '2 个钱包' && tr('ko').n(2, 'wallet') === '지갑 2개'
    && tr('en').list(['A', 'B', 'C']) === 'A, B and C' && tr('zh').list(['A', 'B', 'C']) === 'A、B和C' && tr('ko').list(['A', 'B']) === 'A 및 B');
  check('siteLink: the homepage (and #anchors) -> /zh/ and /ko/; crew.html and the join page get ?lang=; other pages and English unchanged',
    siteLink('https://leeway.icu', 'zh') === 'https://leeway.icu/zh/' && siteLink('https://leeway.icu/#crew', 'ko') === 'https://leeway.icu/ko/#crew'
    && siteLink('https://leeway.icu/crew.html', 'zh') === 'https://leeway.icu/crew.html?lang=zh' && siteLink('https://leeway.icu/crew/join.html?c=AB12', 'ko') === 'https://leeway.icu/crew/join.html?c=AB12&lang=ko'
    && siteLink('https://leeway.icu/privacy.html', 'zh') === 'https://leeway.icu/privacy.html' && siteLink('https://leeway.icu/', 'en') === 'https://leeway.icu/' && siteLink('https://github.com/x', 'ko') === 'https://github.com/x');
  const e = Object.assign(new Error('Unsupported chain "<x>".'), { i18n: { key: 'err.watchChain', params: { chain: '<x>', chains: (t) => t.list(['base', 'robinhood']) } } });
  check('errText: the member\'s language, string params escaped, function params in that language; other errors: the escaped English message',
    errText(e, tr('zh')) === '不支持的链 "&lt;x&gt;"。目前支持：base和robinhood。' && errText(new Error('a <b>'), tr('ko')) === 'a &lt;b&gt;');
  check('menus: every command has a description in every language, under 256 characters, with the same commands', LANGS.every((l) => PUBLIC_MENUS[l].length === PUBLIC_MENUS.en.length && PUBLIC_MENUS[l].every(([c, d], i) => c === PUBLIC_MENUS.en[i][0] && d.length > 2 && d.length <= 256))
    && ['crew', 'status', 'watch', 'watches', 'unwatch', 'threshold', 'alerts', 'profile', 'wallets', 'unlink', 'keep', 'privacy', 'delete', 'lang'].every((c) => LANGS.every((l) => menuFor(l, [c])[0][1].length <= 256)));
  check('/lang buttons: each language named in itself', LANG_NAMES.en === 'English' && LANG_NAMES.zh === '中文' && LANG_NAMES.ko === '한국어');
}

/* ---------- fakes: Robinhood Chain RPC, npm + GitHub, Telegram (as probot.test.mjs) ---------- */
const pad = (h) => '0x' + h.replace(/^0x/, '').padStart(64, '0');
const DEAD_T = pad('000000000000000000000000000000000000dead');
const LOGS = [{ blockNumber: '0x10', logIndex: '0x1', data: pad((1000n * E18).toString(16)), transactionHash: '0x' + 'a'.repeat(64), topics: ['0xddf2', pad('11'), DEAD_T] }];
const rpcFetch = async (url, init) => {
  const { method, params } = JSON.parse(init.body);
  const ok = (result) => ({ status: 200, json: async () => ({ result }) });
  if (method === 'eth_blockNumber') return ok('0x7a1200');
  if (method === 'eth_getLogs') { const f = params[0]; return ok(f.address === TOKEN && f.topics[2] === DEAD_T ? LOGS : []); }
  if (method === 'eth_getBlockByNumber') return ok({ timestamp: '0x69300000' });
  if (method === 'eth_call') return ok(pad((1_000_000_000n * E18).toString(16)));
  return { status: 200, json: async () => ({ error: { message: 'not allowed' } }) };
};
const GH_BODY = '# Leeway 1.0.3\n\n## Highlights\n\n- **One fix.** Text.\n- **Two fix.** Text.\n';
const netFetch = async (u, init = {}) => {
  const json = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
  const text = (status, body) => ({ ok: status < 300, status, text: async () => body, json: async () => JSON.parse(body) });
  if (u.startsWith('https://raw.githubusercontent.com/')) return u.endsWith('docs/releases/v1.0.3.md') ? text(200, GH_BODY) : text(404, '404: Not Found');
  if (u === 'https://registry.npmjs.org/leeway-mcp/latest') return json(200, { name: 'leeway-mcp', version: '1.0.3' });
  if (u.startsWith('https://api.github.com/repos/Leeway-mcp/Leeway-mcp/releases/tags/v')) {
    if (!/leeway-probot/.test(init.headers?.['user-agent'] || '')) return json(403, {});
    return json(200, { name: 'Leeway 1.0.3 · Fixes', published_at: '2026-12-08T18:00:00Z', html_url: 'https://github.com/Leeway-mcp/Leeway-mcp/releases/tag/v1.0.3', body: GH_BODY });
  }
  return json(404, {});
};
function makeTg() {
  const tg = { calls: [] };
  tg.fetch = async (url, init = {}) => {
    const method = url.split('/').pop(); const body = JSON.parse(init.body || '{}');
    tg.calls.push({ method, body });
    const result = method === 'getMe' ? { id: 7123456789, is_bot: true, username: 'LeewayProBot' } : method === 'getUpdates' ? [] : true;
    return { status: 200, json: async () => ({ ok: true, result }) };
  };
  tg.sent = () => tg.calls.filter((c) => c.method === 'sendMessage').map((c) => c.body);
  tg.clear = () => { tg.calls.length = 0; };
  return tg;
}
const crewCfgFile = path.join(tmp, 'crew-config.json');
const setLaunched = (v) => { const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'community', 'crew', 'config.json'), 'utf8')); c.launched = v; fs.writeFileSync(crewCfgFile, JSON.stringify(c)); };
setLaunched(false);
const roundCfg = (() => {
  const d = path.join(tmp, 'round1'); fs.mkdirSync(path.join(d, 'rounds'), { recursive: true });
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'community', 'bounty', 'config.json'), 'utf8'));
  fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ ...cfg, roundsDir: 'rounds' }));
  for (const f of ['round-1-program.json', 'round-1-program.json.sig']) fs.copyFileSync(path.join(ROOT, 'community', 'bounty', 'rounds', f), path.join(d, 'rounds', f));
  return path.join(d, 'config.json');
})();
const metricsFile = path.join(tmp, 'metrics.json');
fs.writeFileSync(metricsFile, JSON.stringify({ schema: 1, metrics: [{ id: 'cws.version', value: '0.1.3', fetchedAt: '2026-12-07T07:48:49.203Z' }, { id: 'amo.version', value: '0.1.3', fetchedAt: '2026-12-07T07:48:49.253Z' }] }));
const manifestFile = path.join(tmp, 'manifest.json');
fs.writeFileSync(manifestFile, JSON.stringify({ manifest_version: 3, version: '0.4.1' }));
let clock = Date.parse('2026-12-09T16:12:00Z');
const now = () => clock;
const sources = createSources({ now, log: () => {}, rpcFetch, fetchImpl: netFetch, rpcUrl: 'https://rpc.test', files: { crewConfig: crewCfgFile, burnsSnapshot: path.join(tmp, 'burns.json'), bountyConfig: roundCfg, metrics: metricsFile, guardManifest: manifestFile } });
const front = createPublicCommands({ sources, now });
const textOf = (out) => (out && typeof out === 'object' ? out.text : out);

/* ---------- the public bot (probot/bot.mjs): every command in en, zh-hans and ko ---------- */
{
  const tg = makeTg(); const logs = [];
  const bot = createProBot({ token: BOT_TOKEN, front, fetchImpl: tg.fetch, now, log: (m) => logs.push(m), stateFile: path.join(tmp, 'state.json'), heartbeatFile: path.join(tmp, 'alive'), animations: false });
  await bot.start();
  const menus = tg.calls.filter((c) => c.method === 'setMyCommands');
  check('setMyCommands: the English menu (no language_code), then the Chinese (zh) and the Korean (ko) one', menus.length === 3 && menus[0].body.language_code === undefined && menus[1].body.language_code === 'zh' && menus[2].body.language_code === 'ko'
    && LANGS.every((l, i) => JSON.stringify(menus[i].body.commands) === JSON.stringify(PUBLIC_MENUS[l].map(([command, description]) => ({ command, description })))), JSON.stringify(menus.map((m) => m.body.language_code)));
  check('setMyCommands: the zh and ko descriptions are in Chinese and Korean, the commands in Latin letters', menus[1].body.commands.some((c) => HAN.test(c.description)) && menus[2].body.commands.some((c) => HANGUL.test(c.description)) && menus.every((m) => m.body.commands.every((c) => /^[a-z]+$/.test(c.command))));
  let uid = 1000; let mid = 0;
  const dm = (from, text, lang) => bot.handleUpdate({ update_id: ++uid, message: { message_id: ++mid, date: Math.floor(clock / 1000), chat: { id: from, type: 'private' }, from: { id: from, is_bot: false, first_name: 'A', ...(lang && { language_code: lang }) }, text } });
  const group = (from, text, lang) => bot.handleUpdate({ update_id: ++uid, message: { message_id: ++mid, date: Math.floor(clock / 1000), chat: { id: -100777, type: 'supergroup' }, from: { id: from, is_bot: false, language_code: lang }, text } });
  let user = 2000;
  for (const l of LANGS) {
    const code = CODES[l];
    for (const c of ['/start', '/help', '/burns', '/bounty', '/release', '/guard', '/faq', '/ca', '/contract', '/lang']) {
      clock += 11_000;
      tg.clear();
      const out = await dm(++user, c, code);
      const want = textOf(await front.commands[c](l));
      const sent = tg.sent()[0];
      check(`${code} ${c}: answered in ${l}`, out === want && sent?.text === want && (l === 'en' || (l === 'zh' ? HAN : HANGUL).test(out)), out?.slice(0, 160));
      if (c === '/start') check(`${code} /start: the keyboard in ${l}, the website button to ${l === 'en' ? 'leeway.icu' : `leeway.icu/${l}/`}`, JSON.stringify(sent.reply_markup.inline_keyboard) === JSON.stringify(front.start(l).buttons) && sent.reply_markup.inline_keyboard.flat().some((b) => b.url === siteLink('https://leeway.icu', l)));
    }
    clock += 11_000;
    check(`${code}: an unknown command gets "I don't know" in ${l}`, (await dm(++user, '/nonsense', code)) === tr(l)('pb.unknown'));
    clock += 11_000;
    check(`${code}: a plain message gets the "I answer commands" note in ${l}`, (await dm(++user, 'hello there', code)) === tr(l)('pb.notCommand'));
    clock += 11_000;
    check(`${code}: a seed phrase gets the warning in ${l}`, (await dm(++user, 'abandon ability able about above absent absorb abstract absurd abuse access accident', code)) === tr(l)('pb.secret'));
    clock += 11_000;
    const g = await group(++user, '/faq', code);
    check(`${code}: in a group, the answer is in the sender's language`, g === textOf(front.faq(l)));
    clock += 11_000;
    tg.clear();
    const pressed = await bot.handleUpdate({ update_id: ++uid, callback_query: { id: `q${uid}`, from: { id: ++user, language_code: code }, data: CALLBACKS.faq, message: { message_id: ++mid, chat: { id: user, type: 'private' } } } });
    check(`${code}: a button answers in the presser's language`, textOf(pressed) === textOf(front.faq(l)) || tg.sent()[0]?.text === textOf(front.faq(l)), String(textOf(pressed)).slice(0, 80));
    clock += 11_000;
    tg.clear();
    await bot.handleUpdate({ update_id: ++uid, callback_query: { id: `q${uid}`, from: { id: ++user, language_code: 'en' }, data: `pb:lang:${l}`, message: { message_id: ++mid, chat: { id: user, type: 'private' } } } });
    check(`/lang button ${l}: the welcome in ${l}, whatever the app language (nothing stored)`, tg.sent()[0]?.text === front.start(l).text);
  }
  {
    // rate limit: the warning in the sender's language
    clock += 120_000; tg.clear(); const u = ++user;
    for (let i = 0; i < 20; i++) await dm(u, '/faq', 'ko');
    check('rate limit: the "too many messages" warning in the sender\'s language (ko)', tg.sent().some((s) => s.text === tr('ko')('pb.tooMany')));
  }
  const stateText = fs.existsSync(path.join(tmp, 'state.json')) ? fs.readFileSync(path.join(tmp, 'state.json'), 'utf8') : '';
  check('the public bot stores nothing about a user\'s language (no state file entry, no log line with a language code)', !logs.some((m) => /zh-hans|language_code/.test(m)) && !/\b(zh|ko|zh-hans)\b/.test(stateText), stateText.slice(0, 200));
}

/* ---------- Crew Pass (crew/bot.mjs): every command in en, zh-hans and ko, and the member's stored language ---------- */
{
  setLaunched(true);
  const { COMMANDS, createCrewBot } = await import('../../crew/bot.mjs');
  const { HERE: CREW_HERE, makeExclusions, normalizeCrewConfig } = await import('../../crew/lib/config.mjs');
  const { openStore } = await import('../../crew/lib/store.mjs');
  const { eventMessage, moveMessage, fmtDuration } = await import('../../crew/lib/recheck.mjs');
  const exclFile = path.join(tmp, 'excluded.json'); fs.writeFileSync(exclFile, JSON.stringify({ addresses: [] }));
  const RAW = JSON.parse(fs.readFileSync(path.join(CREW_HERE, 'config.json'), 'utf8'));
  const cfg = normalizeCrewConfig({ ...RAW, exclusionsFile: exclFile }, CREW_HERE, {});
  const store = openStore(':memory:', { cfg, now });
  const ctg = makeTg();
  const issued = [];
  const linker = { issueCode: (tgId, chatId, label, lang) => { issued.push(lang); return { url: 'https://leeway.icu/crew/join.html?c=TEST' }; } };
  const crew = createCrewBot({ token: BOT_TOKEN, store, cfg, linker, holding: {}, exclusions: makeExclusions(cfg), now, log: () => {}, fetchImpl: ctg.fetch, front });
  let uid = 5000; let mid = 0;
  // 10 s apart: a member's 8 commands a minute are never the reason a check fails
  const say = (from, text, lang) => { clock += 10_000; return crew.handleUpdate({ update_id: ++uid, message: { message_id: ++mid, chat: { id: from, type: 'private' }, from: { id: from, first_name: 'Ann', ...(lang && { language_code: lang }) }, text } }); };
  const addr = (n) => `0x${n.toString(16).padStart(40, '0')}`;
  let user = 9000;
  // one member per language, linked through a join code made in that language
  const members = {};
  for (const l of LANGS) {
    const tgId = ++user;
    store.createCode(tgId, tgId, `hash-${l}`, 'Ann', l);
    const r = store.linkWallet({ codeHash: `hash-${l}`, tgUserId: tgId, chatId: tgId, address: addr(0xa000 + tgId), kind: 'eoa' });
    store.setPass(r.member.id, { state: 'pending', checkedAt: now(), windowMin: 0n, current: 0n });
    members[l] = { tgId, id: r.member.id };
    check(`join link in ${l}: the new member's language is ${l} from the first notice on`, r.member.lang === l && store.getMember(r.member.id).lang === l);
  }
  const before = store.stats().members;
  for (const l of LANGS) {
    const code = CODES[l]; const t = tr(l); const m = members[l];
    const script = l === 'zh' ? HAN : l === 'ko' ? HANGUL : null;
    const ok = (s) => typeof s === 'string' && s.length > 10 && (!script || script.test(s));
    const help = await say(m.tgId, '/help', code);
    check(`${code} /help: the Crew Pass help in ${l}, with "never DMs first"`, ok(help) && help.includes(t('cw.help.intro')) && help.includes(t('cw.help.anti', { anti: t('cw.anti') })), help.slice(0, 200));
    ctg.clear();
    const cr = await say(m.tgId, '/crew', code);
    const btn = ctg.sent()[0]?.reply_markup?.inline_keyboard;
    const join = l === 'en' ? 'https://leeway.icu/crew/join.html?c=TEST' : `https://leeway.icu/crew/join.html?c=TEST&lang=${l}`;
    check(`${code} /crew: in ${l}; the join link (text and buttons) opens the join page in ${l}; the code keeps the language`, ok(cr) && cr.includes(t('cw.crew.b1')) && cr.includes(`<code>${join.replace(/&/g, '&amp;')}</code>`) && btn?.[0]?.[0]?.url === join && btn?.[1]?.[0]?.copy_text?.text === join && btn[0][0].text === t('cw.crew.btnOpen') && issued.at(-1) === l, cr.slice(0, 200));
    const status = await say(m.tgId, '/status', code);
    check(`${code} /status: in ${l}`, ok(status) && status.startsWith(t('cw.status.title')) && status.includes(MESSAGES[l]['cw.status.needs'].split('{')[0]) && status.includes(MESSAGES[l]['cw.status.wallets'].split('{')[0]), status.slice(0, 300));
    const wallets = await say(m.tgId, '/wallets', code);
    check(`${code} /wallets: in ${l}, the full address untranslated`, ok(wallets) && wallets.startsWith(t('cw.wallets.title')) && wallets.toLowerCase().includes(addr(0xa000 + m.tgId).slice(2)));
    check(`${code} /unlink (no address) and /unlink (not linked): in ${l}`, (await say(m.tgId, '/unlink', code)) === t('cw.unlink.usage') && (await say(m.tgId, `/unlink ${addr(0xdead1)}`, code)) === t('cw.unlink.notLinked'));
    check(`${code} /keep: in ${l}`, (await say(m.tgId, '/keep', code)) === t('cw.keep.none'));
    check(`${code} /watch (usage, bad address, unsupported chain): in ${l}`, (await say(m.tgId, '/watch', code)) === t('cw.watch.usage', { chains: cfg.launchChains.join(', ') })
      && (await say(m.tgId, '/watch 0x12', code)) === t('cw.watch.badAddr') && (await say(m.tgId, `/watch ${addr(0xbeef)} solana`, code)) === t('cw.watch.badChain', { chain: 'solana', chains: cfg.launchChains.join(', ') }));
    const w = await say(m.tgId, `/watch ${addr(0xbeef)} base`, code);
    check(`${code} /watch 0x… base: added, the coverage line and the footer in ${l}`, ok(w) && w.includes(t('cw.watch.foot')) && /id <b>\d+<\/b>/.test(w), w.slice(0, 300));
    const dup = await say(m.tgId, `/watch ${addr(0xbeef)} base`, code);
    check(`${code} a second /watch of the same wallet: the store's error in ${l}`, dup === t('cw.watch.dup', { chain: 'Base' }) || dup.startsWith(MESSAGES[l]['err.watchFreeLimit'].split('{')[0]), dup);
    const ws = await say(m.tgId, '/watches', code);
    check(`${code} /watches: in ${l}`, ok(ws) && ws.startsWith(t('cw.watches.title')) && ws.includes(t('cw.watches.foot')));
    const id = Number(/id <b>(\d+)<\/b>/.exec(ws)?.[1]);
    check(`${code} /threshold: usage, range, done in ${l}`, (await say(m.tgId, '/threshold', code)) === t('cw.threshold.usage') && (await say(m.tgId, '/threshold 0', code)) === t('cw.threshold.range')
      && (await say(m.tgId, `/threshold ${id} 5000`, code)) === t('cw.threshold.done', { usd: '5,000', what: t('cw.threshold.one', { id }) }));
    check(`${code} /unwatch: usage, unknown id (the store's error), done in ${l}`, (await say(m.tgId, '/unwatch', code)) === t('cw.unwatch.usage') && (await say(m.tgId, '/unwatch 999999', code)) === t('err.noWatchId') && (await say(m.tgId, `/unwatch ${id}`, code)) === t('cw.unwatch.done', { id }));
    check(`${code} /alerts and /profile (not switched on here): in ${l}`, (await say(m.tgId, '/alerts', code)) === t('cw.alerts.off') && (await say(m.tgId, '/profile', code)) === t('cw.profile.off'));
    const pv = await say(m.tgId, '/privacy', code);
    check(`${code} /privacy: in ${l}, the stored language named`, ok(pv) && (l === 'en' ? /Your language/ : l === 'zh' ? /你的语言/ : /언어\(English/).test(pv));
    check(`${code} /myid: in ${l}`, (await say(m.tgId, '/myid', code)) === t('cw.myid', { id: String(m.tgId) }));
    check(`${code} /lang: the language note with a button per language`, (await say(m.tgId, '/lang', code)) === t('pb.lang'));
    check(`${code} an unknown command: the command list in ${l}`, (await say(m.tgId, '/nonsense', code)) === t('cw.unknown', { list: [...COMMANDS, '/burns', '/bounty', '/release', '/guard', '/faq', '/ca', '/contract', '/lang'].join(' ') }));
    const del = await say(m.tgId, '/delete', code);
    check(`${code} /delete: asks first, in ${l}`, del === [t('cw.delete.ask'), t('cw.delete.confirm')].join('\n'));
    check(`${code} /delete confirm too late: in ${l}`, (await say(++user, '/delete confirm', code)) === t('cw.delete.expired'));
  }
  // the stored language follows the member's app; a stranger's message stores nothing
  await say(members.en.tgId, '/help', 'ko');
  check('a member who switches the app to Korean: the record follows (pass notices and alerts in Korean)', store.getMember(members.en.id).lang === 'ko');
  await say(members.en.tgId, '/help', 'en');
  check('…and back to English (kept as NULL: nothing extra stored for English)', store.getMember(members.en.id).lang === 'en');
  const strangers = store.stats().members;
  await say(++user, '/help', 'zh-hans'); await say(++user, '/status', 'ko');
  check('a stranger\'s message (no member record) stores nothing: no member row, no language', store.stats().members === strangers && strangers === before);
  // the confirmed delete removes the record with its language
  await say(members.ko.tgId, '/delete', 'ko');
  const gone = await say(members.ko.tgId, '/delete confirm', 'ko');
  check('ko /delete confirm: done in Korean, the record (and its language) gone', gone === tr('ko')('cw.delete.done') && !store.getMember(members.ko.id));
  // notices that answer no message: in the member's stored language
  const zhm = store.getMember(members.zh.id);
  const act = eventMessage('activated', { ...zhm, state: 'active' }, cfg, { now: now() });
  check('a pass notice (activated) uses the member\'s stored language (zh)', typeof act === 'string' && HAN.test(act) && act.includes('Wallet Watch'), String(act).slice(0, 120));
  const mv = moveMessage('notice', { address: addr(0xfeed), effectiveAt: now() + 3 * 86400e3, label: '@ann', lang: 'ko' });
  check('a wallet-move notice in Korean keeps the address, the command and the time', HANGUL.test(mv) && mv.includes('/keep') && mv.includes('0x0000'), mv.slice(0, 160));
  check('durations per language', fmtDuration(3 * 3600e3 + 5 * 60e3, 'zh') === '3 小时 05 分钟' && fmtDuration(3 * 3600e3 + 5 * 60e3, 'ko') === '3시간 05분' && fmtDuration(3 * 3600e3 + 5 * 60e3, 'en') === '3 h 05 min' && fmtDuration(40 * 60e3, 'zh') === '40 分钟', fmtDuration(3 * 3600e3 + 5 * 60e3, 'en'));
  const active = store.listActiveWatches('base');
  check('Wallet Watch: each active watch carries its member\'s language for the alert', active.every((x) => ['en', 'zh', 'ko'].includes(x.lang)));
  setLaunched(false);
}

console.log(`\n${failed ? `${failed} i18n check(s) failed, ${passed} passed` : `all ${passed} i18n checks passed`}`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
