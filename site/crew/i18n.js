// Language of the Crew Pass pages (crew.html, crew/join.html): English, Simplified Chinese or Korean (docs/i18n.md,
// "Crew Pass pages"). The English text is the HTML itself, so a page works without JavaScript; zh and ko replace the
// elements marked data-i18n="key" from a per-language dictionary. Never used for the message a wallet signs: the server
// checks that one byte for byte, so it is always shown exactly as the server sent it.
//
// The language, first match wins:
//   1. Telegram: window.Telegram.WebApp.initDataUnsafe.user.language_code when the host injected it, or the
//      tgWebAppData Telegram puts in the address hash of a page it opens as a mini app (no Telegram script is loaded);
//   2. ?lang=en|zh|ko (the bot adds it to the links it sends);
//   3. the browser's languages (navigator.languages);
//   4. English.
// zh, zh-hans, zh-cn, zh-tw, zh-hk ... all read as Simplified Chinese; ko-* as Korean.

export const LANGS = Object.freeze(['en', 'zh', 'ko']);
export const HTML_LANG = Object.freeze({ en: 'en', zh: 'zh-CN', ko: 'ko' });

/** The anti-phishing sentence of both pages (English: server/scripts/crew-claims.mjs ANTI_PHISHING, crew/lib/link.mjs). */
export const ANTI_PHISHING = Object.freeze({
  en: 'Leeway never asks you to send tokens, approve tokens or sign a transaction to join. Only one sign-in message.',
  zh: '加入时，Leeway 绝不会要求你发送代币、授权代币或签署交易。只需签一条登录消息。',
  ko: 'Leeway는 가입을 위해 토큰 전송, 토큰 승인, 트랜잭션 서명을 절대 요구하지 않습니다. 로그인 메시지 서명 한 번뿐입니다.',
});

/** A language tag ("zh-hans", "ko-KR", "en-US") -> 'zh' | 'ko' | 'en', or null when it is none of the three. */
export function normLang(code) {
  const c = String(code ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (!c) return null;
  if (/^zh(?:-|$)/.test(c)) return 'zh';
  if (/^ko(?:-|$)/.test(c)) return 'ko';
  if (/^en(?:-|$)/.test(c)) return 'en';
  return null;
}

/** language_code of the Telegram user, from an injected WebApp object or from the tgWebAppData of the address hash. */
export function telegramLang(win = globalThis) {
  try {
    const injected = win?.Telegram?.WebApp?.initDataUnsafe?.user?.language_code;
    if (injected) return String(injected);
  } catch { /* ignore */ }
  try {
    const hash = String(win?.location?.hash || '').replace(/^#/, '');
    if (!hash.includes('tgWebAppData')) return null;
    const data = new URLSearchParams(hash).get('tgWebAppData');
    const user = data && new URLSearchParams(data).get('user');
    const code = user && JSON.parse(user)?.language_code;
    return code ? String(code) : null;
  } catch { return null; }
}

/** The page language: 'en' | 'zh' | 'ko'. A Telegram user whose app is in another language gets English. */
export function pickLang(win = globalThis) {
  const tg = telegramLang(win);
  if (tg) return normLang(tg) || 'en';
  try {
    const q = normLang(new URLSearchParams(String(win?.location?.search || '')).get('lang'));
    if (q) return q;
  } catch { /* ignore */ }
  const nav = win?.navigator;
  const list = Array.isArray(nav?.languages) && nav.languages.length ? nav.languages : [nav?.language];
  for (const l of list) {
    const n = normLang(l);
    if (n) return n;
  }
  return 'en';
}

/** "{name}" placeholders filled from vars; a missing one stays as it is (and a test catches it). */
export const fill = (s, vars = {}) => String(s).replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m));

/**
 * The data-crew slots hold the numbers community/crew/config.json sets (server/scripts/crew-claims.mjs checks the
 * English). They are translated from their English text here, so a config change needs no dictionary change.
 */
const SLOT_TEXT = {
  zh: {
    hours: (n) => `${n} 小时`,
    tier: (w, c) => `${c} 条链上的 ${w} 个钱包`,
    upTo: (w) => `最多 ${w} 个钱包`,
    launch: { 'Beta · live': '测试版 · 已上线', 'Beta · coming soon': '测试版 · 即将推出', Live: '已上线', 'Coming soon': '即将推出',
      'Crew Pass is live, in beta': 'Crew Pass 已上线（测试版）', 'Crew Pass is in beta and coming soon': 'Crew Pass 处于测试阶段，即将推出' },
  },
  ko: {
    hours: (n) => `${n}시간`,
    tier: (w, c) => `체인 ${c}개에서 지갑 ${w}개`,
    upTo: (w) => `최대 ${w}개 지갑`,
    launch: { 'Beta · live': '베타 · 라이브', 'Beta · coming soon': '베타 · 출시 예정', Live: '라이브', 'Coming soon': '출시 예정',
      'Crew Pass is live, in beta': 'Crew Pass 라이브(베타)', 'Crew Pass is in beta and coming soon': 'Crew Pass는 베타이며 출시 예정' },
  },
};

/** The translated text of one data-crew slot, or null to keep the English (numbers, handles, unknown text). */
export function slotText(lang, name, english) {
  const T = SLOT_TEXT[lang];
  const s = String(english ?? '').replace(/\s+/g, ' ').trim();
  if (!T) return null;
  let m;
  if (name === 'window' || name === 'grace') return (m = /^(\d+) hours?$/.exec(s)) ? T.hours(m[1]) : null;
  if (name === 'free-tier') return (m = /^(\d+) wallets? on (\d+) chains?$/.exec(s)) ? T.tier(m[1], m[2]) : null;
  if (name === 'crew-tier') return (m = /^up to (\d+) wallets?$/.exec(s)) ? T.upTo(m[1]) : null;
  if (name.startsWith('launch-')) return T.launch[s] ?? null;
  return null; // threshold ("500,000 $LEEWAY"), bot (@LeewayProBot): the same in every language
}

/**
 * Translates the page: <html lang>, every [data-i18n] element (innerHTML from dict[key]; "{slot-name}" stands for the
 * element's own data-crew="slot-name" child, kept as it is apart from its translated text), and every
 * [data-i18n-attr="attr:key;attr:key"] attribute. dict holds only text written for this page, never server or wallet
 * data. -> the number of keys missing from dict (left in English).
 */
export function applyLang(lang, dict, doc = globalThis.document) {
  if (!doc) return 0;
  doc.documentElement.lang = HTML_LANG[lang] || 'en';
  if (lang === 'en' || !dict) return 0;
  let missing = 0;
  for (const el of doc.querySelectorAll('[data-crew]')) {
    const t = slotText(lang, el.dataset.crew, el.textContent);
    if (t !== null) el.textContent = t;
  }
  for (const el of doc.querySelectorAll('[data-i18n]')) {
    const s = dict[el.dataset.i18n];
    if (typeof s !== 'string') { missing++; continue; }
    const kept = {};
    for (const slot of el.querySelectorAll('[data-crew]')) if (!(slot.dataset.crew in kept)) kept[slot.dataset.crew] = slot.outerHTML;
    el.innerHTML = s.replace(/\{([a-z][a-z-]*)\}/g, (m, k) => kept[k] ?? m);
  }
  for (const el of doc.querySelectorAll('[data-i18n-attr]')) {
    for (const pair of el.dataset.i18nAttr.split(';')) {
      const [attr, key] = pair.split(':').map((x) => x.trim());
      if (attr && typeof dict[key] === 'string') el.setAttribute(attr, dict[key]); else missing++;
    }
  }
  return missing;
}
