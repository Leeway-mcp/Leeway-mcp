// @LeewayProBot in English, Simplified Chinese and Korean (docs/i18n.md "Telegram bot"; docs/telegram/BOT.md "Languages").
// One flat map of texts per language (probot/i18n/en.mjs, zh.mjs, ko.mjs), shared by the public front door (probot/) and
// Crew Pass (crew/). A text is a template: "{name}" is replaced by a value the caller passes (already HTML-escaped where
// the text is HTML). English is the source; the Chinese and Korean maps have exactly the same keys and placeholders
// (probot/test/i18n.test.mjs checks it, and the wording rules of docs/i18n.md over every Chinese and Korean text).
//
// The language of a reply is the language of the person it answers: Telegram's `from.language_code` on that update
// (zh, zh-hans, zh-cn, zh-tw, zh-hk … -> Simplified Chinese; ko … -> Korean; anything else -> English). The public bot
// stores nothing about users: it reads the code from each update. Crew Pass keeps the member's language on the member
// record (only for members), so pass notices and Wallet Watch alerts, which answer no update, arrive in it.
// Never translated: commands (/crew), addresses, URLs, numbers and product names (Leeway, Leeway Guard, Crew Pass, Wallet
// Watch, $LEEWAY, Robinhood Chain, Pons, x402, MCP).
import EN from './i18n/en.mjs';
import ZH from './i18n/zh.mjs';
import KO from './i18n/ko.mjs';

export const LANGS = Object.freeze(['en', 'zh', 'ko']);
export const MESSAGES = Object.freeze({ en: EN, zh: ZH, ko: KO });
/** The language names shown on the /lang buttons, each in its own language. */
export const LANG_NAMES = Object.freeze({ en: 'English', zh: '中文', ko: '한국어' });

/** Telegram's language_code (an IETF tag) -> 'en' | 'zh' | 'ko'. Every Chinese variant gets Simplified Chinese. */
export function langOf(code) {
  const c = String(code ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (c === 'zh' || c.startsWith('zh-')) return 'zh';
  if (c === 'ko' || c.startsWith('ko-')) return 'ko';
  return 'en';
}
/** The language of a Telegram user object (msg.from, cq.from); English when there is none. */
export const langOfUser = (user) => langOf(user?.language_code);
/** A stored or passed language, checked: anything but zh and ko is English. */
export const normLang = (l) => (l === 'zh' || l === 'ko' ? l : 'en');

const PH = /\{([A-Za-z0-9_]+)\}/g;
/** The placeholder names of a template, sorted and without repeats. */
export const placeholders = (s) => [...new Set([...String(s).matchAll(PH)].map((m) => m[1]))].sort();
/** Fills a template; a placeholder without a value stays as it is (a test catches it). */
export const fill = (tpl, params = {}) => String(tpl).replace(PH, (m, k) => (Object.prototype.hasOwnProperty.call(params, k) && params[k] !== undefined && params[k] !== null ? String(params[k]) : m));

function makeT(lang) {
  const map = MESSAGES[lang];
  /** t('key', { name: value }) -> the text in this language (English when a key is missing; an unknown key throws). */
  const t = (key, params) => {
    const tpl = map[key] ?? EN[key];
    if (tpl === undefined) throw new Error(`i18n: no text for "${key}"`);
    return fill(tpl, params);
  };
  t.lang = lang;
  /** "1 wallet", "2 wallets"; "1 个钱包"; "지갑 1개" (keys unit.<name>.one / unit.<name>.other). */
  t.n = (n, unit) => t(`unit.${unit}.${n === 1 ? 'one' : 'other'}`, { n });
  /** A list joined the way the language does: "a, b and c"; "a、b 和 c"; "a, b 및 c". */
  t.list = (xs) => (xs.length > 1 ? t('fmt.list', { head: xs.slice(0, -1).join(t('fmt.listSep')), last: xs.at(-1) }) : xs[0] ?? '');
  return Object.freeze(t);
}
const TS = Object.freeze({ en: makeT('en'), zh: makeT('zh'), ko: makeT('ko') });
/** The translator of a language: tr('zh')('pb.tooMany'). */
export const tr = (lang) => TS[normLang(lang)];

/**
 * The leeway.icu pages the bot links, in the reader's language where a translated page exists: the homepage (and its
 * #anchors) is /zh/ and /ko/; crew.html and the join page pick their language from ?lang= (site/crew/i18n.js). Every
 * other page is English only and is linked as it is.
 */
export function siteLink(url, lang) {
  const l = normLang(lang);
  if (l === 'en' || typeof url !== 'string') return url;
  const home = /^https:\/\/leeway\.icu\/?(#[\w-]*)?$/.exec(url);
  if (home) return `https://leeway.icu/${l}/${home[1] || ''}`;
  if (/^https:\/\/leeway\.icu\/crew(\.html|\/join\.html)(\?[^#]*)?$/.test(url)) return `${url}${url.includes('?') ? '&' : '?'}lang=${l}`;
  return url;
}

/** The command menu in a language: [[command, description]] for setMyCommands (keys menu.<command>). */
export const menuFor = (lang, commands) => commands.map((c) => [c, tr(lang)(`menu.${c}`)]);

const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/**
 * The text of an error for a member, in their language (HTML). Errors that a member can see carry e.i18n = { key,
 * params }; a param is a string (escaped here) or a function (t) => text in that language (already HTML). Any other
 * error shows its English message, escaped.
 */
export function errText(e, t) {
  if (!e?.i18n?.key) return escHtml(e?.message ?? e);
  const params = {};
  for (const [k, v] of Object.entries(e.i18n.params || {})) params[k] = typeof v === 'function' ? v(t) : escHtml(v);
  return t(e.i18n.key, params);
}
