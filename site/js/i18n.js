// Page language for the scripts shared by the English homepage (/) and the Simplified Chinese one (/zh/).
// The page says which language it is in <html lang>; scripts pick their strings with t(en, zh).
// Strings a script writes into the page live next to the English ones, so a change to one is seen next to the other
// (see docs/i18n.md).
export const ZH = typeof document !== 'undefined' && /^zh\b/i.test(document.documentElement?.lang || '');
export const LOCALE = ZH ? 'zh-CN' : 'en-US';
export const t = (en, zh) => (ZH ? zh : en);
