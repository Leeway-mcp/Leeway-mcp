// Page language for the scripts shared by the English homepage (/), the Simplified Chinese one (/zh/) and the Korean
// one (/ko/). The page says which language it is in <html lang>; scripts pick their strings with t(en, zh, ko).
// Strings a script writes into the page live next to the English ones, so a change to one is seen next to the others
// (see docs/i18n.md). A Korean string that is missing (undefined) falls back to the English one; '' is a real value.
const htmlLang = typeof document !== 'undefined' ? document.documentElement?.lang || '' : '';
export const LANG = /^zh\b/i.test(htmlLang) ? 'zh' : /^ko\b/i.test(htmlLang) ? 'ko' : 'en';
export const ZH = LANG === 'zh';
export const KO = LANG === 'ko';
export const LOCALE = { en: 'en-US', zh: 'zh-CN', ko: 'ko-KR' }[LANG];
export const t = (en, zh, ko) => (LANG === 'zh' ? zh : LANG === 'ko' ? (ko === undefined ? en : ko) : en);
