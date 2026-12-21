// The Crew Pass pages in Simplified Chinese and Korean (site/crew/i18n.js, site/crew/page.js, site/crew/join.js;
// docs/i18n.md "Crew Pass pages"). Offline. Checks: how the language is picked; every data-i18n key of crew.html and
// crew/join.html has a zh and a ko text, and nothing else is in the dictionaries; each translation keeps the element's
// data-crew slots, links and code spans; the join script's texts have the same keys and placeholders in en, zh and ko;
// the wording rules of the homepages (server/scripts/i18n-claims.mjs) hold for every zh and ko text; the anti-phishing
// line and "the team never DMs first" are in every language; ?lang= is never sent to the API.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WORDING_RULES, WORDING_RULES_KO } from '../scripts/i18n-claims.mjs';
import { LAUNCH_PAGES, LAUNCH_SLOTS, textOf } from '../scripts/crew-claims.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const site = (f) => path.join(root, 'site', f);
const load = (f) => import(pathToFileURL(site(f)).href);

const { ANTI_PHISHING, HTML_LANG, LANGS, applyLang, fill, normLang, pickLang, slotText } = await load('crew/i18n.js');
const { CREW_PAGE } = await load('crew/page.js');
const { API_TEXT, JOIN_PAGE, JOIN_TEXT, apiText } = await load('crew/join.js');
const crewHtml = fs.readFileSync(site('crew.html'), 'utf8');
const joinHtml = fs.readFileSync(site('crew/join.html'), 'utf8');
const joinJs = fs.readFileSync(site('crew/join.js'), 'utf8');

// 1. the language
const win = ({ tg, hash = '', search = '', langs = [] } = {}) => ({
  ...(tg !== undefined && { Telegram: { WebApp: { initDataUnsafe: { user: { language_code: tg } } } } }),
  location: { hash, search }, navigator: { languages: langs, language: langs[0] },
});
const tgHash = (code) => `#tgWebAppData=${encodeURIComponent(`user=${encodeURIComponent(JSON.stringify({ id: 1, language_code: code }))}&auth_date=1`)}&tgWebAppVersion=7.0`;
for (const [code, want] of [['zh', 'zh'], ['zh-hans', 'zh'], ['zh-CN', 'zh'], ['zh-tw', 'zh'], ['zh-HK', 'zh'], ['zh_Hant', 'zh'], ['ko', 'ko'], ['ko-KR', 'ko'], ['en', 'en'], ['en-GB', 'en'], ['ru', null], ['', null], [undefined, null], ['kok', null], ['zha', null]]) {
  check(`normLang(${JSON.stringify(code)}) is ${want}`, normLang(code) === want, String(normLang(code)));
}
check('Telegram WebApp language_code zh-hans -> zh', pickLang(win({ tg: 'zh-hans', langs: ['en-US'] })) === 'zh');
check('Telegram WebApp language_code ko -> ko, before ?lang=zh', pickLang(win({ tg: 'ko', search: '?lang=zh' })) === 'ko');
check('Telegram language_code ru -> en (not the browser\'s zh)', pickLang(win({ tg: 'ru', langs: ['zh-CN'] })) === 'en');
check('tgWebAppData in the address hash (no Telegram script) -> ko', pickLang(win({ hash: tgHash('ko'), langs: ['en'] })) === 'ko');
check('tgWebAppData zh-hant -> zh', pickLang(win({ hash: tgHash('zh-hant') })) === 'zh');
check('a broken tgWebAppData falls through to ?lang=', pickLang(win({ hash: '#tgWebAppData=%7Bbroken', search: '?lang=ko' })) === 'ko');
check('?lang=zh', pickLang(win({ search: '?c=abc&lang=zh', langs: ['ko'] })) === 'zh');
check('?lang=xx is ignored, then the browser (ko-KR)', pickLang(win({ search: '?lang=xx', langs: ['fr', 'ko-KR'] })) === 'ko');
check('browser zh-TW -> zh', pickLang(win({ langs: ['zh-TW', 'en'] })) === 'zh');
check('nothing known -> en', pickLang(win({ langs: ['fr-FR', 'de'] })) === 'en' && pickLang({}) === 'en');
check('html lang: en, zh-CN, ko', HTML_LANG.en === 'en' && HTML_LANG.zh === 'zh-CN' && HTML_LANG.ko === 'ko' && LANGS.join() === 'en,zh,ko');

// 2. data-crew slots, translated from their English text (the numbers come from community/crew/config.json)
check('slot "72 hours" -> 72 小时 / 72시간', slotText('zh', 'window', '72 hours') === '72 小时' && slotText('ko', 'grace', '48 hours') === '48시간');
check('slot "1 wallet on 1 chain"', slotText('zh', 'free-tier', '1 wallet on 1 chain') === '1 条链上的 1 个钱包' && slotText('ko', 'free-tier', '2 wallets on 3 chains') === '체인 3개에서 지갑 2개');
check('slot "up to 10 wallets"', slotText('zh', 'crew-tier', 'up to 10 wallets') === '最多 10 个钱包' && slotText('ko', 'crew-tier', 'up to 10 wallets') === '최대 10개 지갑');
check('slots threshold and bot stay as they are', slotText('zh', 'threshold', '500,000 $LEEWAY') === null && slotText('ko', 'bot', '@LeewayProBot') === null && slotText('en', 'window', '72 hours') === null);
const launchTexts = LAUNCH_PAGES['site/crew.html'].flatMap((n) => LAUNCH_SLOTS[n].map((html) => [n, textOf(html)]));
for (const l of ['zh', 'ko']) {
  const missing = launchTexts.filter(([n, t]) => !slotText(l, n, t));
  check(`${l}: every launch label of crew.html (live and coming soon) has a translation`, missing.length === 0, missing.map((x) => x[1]).join(' | '));
}

// 3. dictionaries against the pages
/** Every element with data-i18n="key": its key and inner HTML (nesting-aware). */
function marked(html) {
  const out = [];
  const re = /<([a-z0-9]+)\b[^>]*\sdata-i18n="([^"]+)"[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[1].toLowerCase();
    const tagRe = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
    tagRe.lastIndex = m.index + m[0].length;
    let depth = 1; let t; let inner = null;
    while ((t = tagRe.exec(html))) { depth += t[1] ? -1 : 1; if (depth === 0) { inner = html.slice(m.index + m[0].length, t.index); break; } }
    out.push({ key: m[2], inner: inner ?? '' });
  }
  return out;
}
const attrKeys = (html) => [...html.matchAll(/data-i18n-attr="([^"]+)"/g)].flatMap((m) => m[1].split(';').map((p) => p.split(':')[1].trim()));
const slotNames = (html) => [...String(html).matchAll(/data-crew="([a-z-]+)"/g)].map((m) => m[1]);
const placeholders = (s) => [...String(s).matchAll(/\{([a-z][\w-]*)\}/gi)].map((m) => m[1]).sort();
const count = (s, re) => (String(s).match(re) || []).length;
const sameSet = (a, b) => JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());

for (const [file, html, dicts] of [['crew.html', crewHtml, CREW_PAGE], ['crew/join.html', joinHtml, JOIN_PAGE]]) {
  const els = marked(html);
  const keys = new Set([...els.map((e) => e.key), ...attrKeys(html), 'title']);
  check(`${file}: has data-i18n markers (${els.length})`, els.length > 10);
  for (const l of ['zh', 'ko']) {
    const d = dicts[l];
    const missing = [...keys].filter((k) => typeof d[k] !== 'string' || !d[k].trim());
    const extra = Object.keys(d).filter((k) => !keys.has(k) && !(file === 'crew/join.html' && k === 'sign.note'));
    check(`${file} ${l}: every marked element has a text`, missing.length === 0, missing.join(', '));
    check(`${file} ${l}: no text without an element`, extra.length === 0, extra.join(', '));
    const bad = [];
    for (const e of els) {
      const s = d[e.key];
      if (typeof s !== 'string') continue;
      const en = e.inner.replace(/<([a-z]+)\b[^>]*data-crew="[^"]*"[^>]*>[\s\S]*?<\/\1>/gi, '');
      if (!sameSet(slotNames(e.inner), placeholders(s))) bad.push(`${e.key}: slots ${slotNames(e.inner).join('/') || '-'} vs {${placeholders(s).join('/')}}`);
      if (count(en, /<a\b/gi) !== count(s, /<a\b/gi)) bad.push(`${e.key}: links ${count(en, /<a\b/gi)} vs ${count(s, /<a\b/gi)}`);
      if (count(en, /<code\b/gi) !== count(s, /<code\b/gi)) bad.push(`${e.key}: code ${count(en, /<code\b/gi)} vs ${count(s, /<code\b/gi)}`);
      for (const id of [...e.inner.matchAll(/\sid="([^"]+)"/g)].map((x) => x[1])) if (!s.includes(`id="${id}"`)) bad.push(`${e.key}: lost #${id}`);
      for (const href of [...en.matchAll(/href="([^"]+)"/g)].map((x) => x[1])) if (!s.includes(`href="${href}"`)) bad.push(`${e.key}: lost link ${href}`);
    }
    check(`${file} ${l}: each text keeps its element's slots, links, code spans and ids`, bad.length === 0, bad.join('; '));
  }
}

// 4. the join script's own texts
const enKeys = Object.keys(JOIN_TEXT.en);
for (const l of ['zh', 'ko']) {
  const d = JOIN_TEXT[l];
  const missing = enKeys.filter((k) => typeof d[k] !== 'string');
  const extra = Object.keys(d).filter((k) => !(k in JOIN_TEXT.en));
  check(`join.js ${l}: the same ${enKeys.length} keys as English`, missing.length === 0 && extra.length === 0, `missing ${missing.join(', ')} · extra ${extra.join(', ')}`);
  const ph = enKeys.filter((k) => typeof d[k] === 'string' && placeholders(d[k]).join() !== placeholders(JOIN_TEXT.en[k]).join());
  check(`join.js ${l}: the same {placeholders} as English`, ph.length === 0, ph.join(', '));
  const keysUsed = [...joinJs.matchAll(/\btr\('([^']+)'/g)].map((m) => m[1]);
  const unknown = keysUsed.filter((k) => !(k in JOIN_TEXT.en));
  check(`join.js: every tr() key exists (${new Set(keysUsed).size} used)`, unknown.length === 0, unknown.join(', '));
}
check('API errors: zh and ko translate the same codes', sameSet(Object.keys(API_TEXT.zh), Object.keys(API_TEXT.ko)));
const linkCodes = [...fs.readFileSync(path.join(root, 'community/crew/lib/link.mjs'), 'utf8').matchAll(/fail\(\d{3}, '([a-z_]+)'/g)].map((m) => m[1]);
const untranslated = [...new Set(linkCodes)].filter((c) => !API_TEXT.zh[c] || !API_TEXT.ko[c]);
check(`API errors: every error code of crew/lib/link.mjs is translated (${new Set(linkCodes).size})`, linkCodes.length > 10 && untranslated.length === 0, untranslated.join(', '));
check('API errors: the wallet limit keeps its number', apiText('zh', 'limit', 'You already linked 5 wallets, the most one member can link.').includes('5') && apiText('ko', 'limit', 'You already linked 5 wallets').includes('5개'));
check('API errors: an unknown code shows the server\'s English', apiText('zh', 'something_new', 'Server text.') === 'Server text.' && apiText('en', 'bad_code', 'X') === 'X');
check('fill() fills placeholders and leaves unknown ones', fill('{a} {b}', { a: 1 }) === '1 {b}');

// 5. wording rules (the homepages' WORDING_RULES / WORDING_RULES_KO) and the safety lines, in every zh and ko text
const plain = (s) => String(s).replace(/<[^>]+>/g, ' ');
for (const [l, rules] of [['zh', WORDING_RULES], ['ko', WORDING_RULES_KO]]) {
  const all = [
    ...Object.entries(CREW_PAGE[l]), ...Object.entries(JOIN_PAGE[l]), ...Object.entries(JOIN_TEXT[l]), ...Object.entries(API_TEXT[l]),
    ...['72 hours', '1 wallet on 1 chain', 'up to 10 wallets'].map((t, i) => [`slot ${i}`, slotText(l, ['window', 'free-tier', 'crew-tier'][i], t)]),
    ...launchTexts.map(([n, t]) => [`slot ${n}`, slotText(l, n, t)]),
  ];
  const hits = [];
  for (const [k, s] of all) for (const [re, what] of rules) { const m = re.exec(plain(s)); if (m) hits.push(`${k}: "${m[0]}" (${what})`); }
  check(`${l}: no audited / guarantee / safety / unhackable / rug-proof / anonymous / yield / partner wording (${all.length} texts)`, hits.length === 0, hits.join('; '));
  const english = all.filter(([, s]) => /\b(yield|earn(s|ed|ing)?|APY|APR|passive income|airdrop|guaranteed?|audited)\b/i.test(plain(s)));
  check(`${l}: no English yield / audit words slipped in`, english.length === 0, english.map((x) => x[0]).join(', '));
  check(`${l}: the anti-phishing line on both pages`, CREW_PAGE[l]['anti.lead'].includes(ANTI_PHISHING[l]) && JOIN_PAGE[l]['anti.lead'].includes(ANTI_PHISHING[l]));
  const dm = l === 'zh' ? /团队绝不会先私信/ : /팀은 절대 먼저 DM을 보내지 않/;
  check(`${l}: "the team never DMs first" is on the crew page`, dm.test(CREW_PAGE[l]['anti.text']));
  check(`${l}: the full $LEEWAY contract address with its explorer link`, /href="https:\/\/robinhoodchain\.blockscout\.com\/token\/0x5Be29Ba60B02e87E50c50b7A75b28Cba204AB986"/.test(CREW_PAGE[l]['anti.text']));
  check(`${l}: the sign-in note says the message stays as it is and cannot move funds`, l === 'zh' ? /原样签名/.test(JOIN_PAGE.zh['sign.note']) && /无法转移资金/.test(JOIN_PAGE.zh['sign.note']) : /그대로 서명/.test(JOIN_PAGE.ko['sign.note']) && /자금을 옮길 수 없/.test(JOIN_PAGE.ko['sign.note']));
}
check('English anti-phishing line equals crew-claims ANTI_PHISHING', ANTI_PHISHING.en === 'Leeway never asks you to send tokens, approve tokens or sign a transaction to join. Only one sign-in message.');

// 6. the signed message and ?lang= never change what goes to the server
const apiCalls = [...joinJs.matchAll(/api\(([^;]*)\)/g)].map((m) => m[1]);
check('join.js: no API call carries the language', apiCalls.length >= 3 && apiCalls.every((c) => !/lang/i.test(c)), apiCalls.filter((c) => /lang/i.test(c)).join(' | '));
check('join.js: the message shown and signed is the server\'s, untouched', /\$\('msg'\)\.textContent = p\.message;/.test(joinJs) && /personal_sign', params: \[toHex\(state\.message\)/.test(joinJs) && /message: state\.message, signature/.test(joinJs));
check('join.js: readCode removes only ?c= (and keeps ?lang=)', /u\.searchParams\.delete\('c'\);/.test(joinJs) && !/searchParams\.delete\('lang'\)/.test(joinJs));
check('join.html: the sign-in message box is marked lang="en"', /<pre id="msg" class="cw-msg" lang="en">/.test(joinHtml));
check('crew.html loads crew/page.js; join.html still loads only join.js (same origin)', crewHtml.includes('<script type="module" src="crew/page.js"></script>') && [...joinHtml.matchAll(/<script\b/g)].length === 1);

// 7. applyLang on a tiny fake DOM: slots kept, texts replaced, missing keys counted
{
  const mk = (attrs, inner = '') => ({ dataset: { ...attrs }, textContent: inner, innerHTML: inner, outerHTML: `<span data-crew="${attrs.crew}">${inner}</span>`, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, querySelectorAll: () => [] });
  const slot = mk({ crew: 'window' }, '72 hours');
  Object.defineProperty(slot, 'outerHTML', { get() { return `<span data-crew="window">${this.textContent}</span>`; } });
  const el = { dataset: { i18n: 'k' }, innerHTML: 'x', querySelectorAll: () => [slot] };
  const gone = { dataset: { i18n: 'nope' }, innerHTML: 'y', querySelectorAll: () => [] };
  const attr = { dataset: { i18nAttr: 'aria-label:a' }, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const doc = { documentElement: { lang: 'en' }, querySelectorAll: (q) => (q === '[data-crew]' ? [slot] : q === '[data-i18n]' ? [el, gone] : q === '[data-i18n-attr]' ? [attr] : []) };
  const missing = applyLang('ko', { k: '최근 {window} 동안', a: '라벨' }, doc);
  check('applyLang: html lang, slot translated and kept, text and attribute set, one missing key', doc.documentElement.lang === 'ko' && el.innerHTML === '최근 <span data-crew="window">72시간</span> 동안' && attr.attrs['aria-label'] === '라벨' && gone.innerHTML === 'y' && missing === 1, `${doc.documentElement.lang} | ${el.innerHTML} | ${missing}`);
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall crew page translation checks passed');
process.exit(failed ? 1 : 0);
