// Translated homepage claims for check-site-claims.mjs (offline, no network). site/zh/index.html (Simplified Chinese)
// and site/ko/index.html (Korean) are the English page's markup with the reader-facing text translated
// (docs/i18n.md). These checks keep each of them from drifting away from site/index.html and from saying more than
// the English page says:
//   - <html lang>, canonical and the hreflang alternates (en, zh-CN, ko, x-default) on every homepage, the language
//     switcher on every homepage linking every other one, and no automatic redirect by browser language;
//   - the same element ids, the same class attributes (the scripts and the CSS hook into both), the same version
//     numbers, the same external links, the same copy-to-clipboard commands and the same <code> snippets (the few
//     pseudo-code labels that are translated are listed in CODE_TRANSLATED);
//   - the "available from <version>" labels are kept, in the page's language ("<version> 起可用", "<version>부터 사용
//     가능"), as often as the English page has them;
//   - no wording the English page would never use: audited, guaranteed, absolutely safe, unhackable, rug-proof,
//     anonymous, yields, returns, pumps, partners (WORDING_RULES for Chinese, WORDING_RULES_KO for Korean);
//   - the sitemap lists every translated page.
// The live figures (burns, tool counts, the "latest release" badge, the Claude Desktop bundle button) are checked
// for every homepage by check-site-claims.mjs itself, with the patterns in HOME_PATTERNS.
// checkI18n() returns [name, ok, extra] rows so it can be tested without touching the real files.
import fs from 'node:fs';
import path from 'node:path';

export const EN_URL = 'https://leeway.icu/';
export const ZH_URL = 'https://leeway.icu/zh/';
export const KO_URL = 'https://leeway.icu/ko/';

/** How each homepage words the figures check-site-claims.mjs compares with npm, src/profiles.js and the chain. */
export const HOME_PATTERNS = {
  'index.html': {
    latest: /<b>v(\d+\.\d+\.\d+)<\/b>\s*<span>[^<]*<a[^>]*>\s*latest release/i,
    heroTools: /data-count="(\d+)">0<\/b><span>Live MCP tools/g,
    toolsInVersion: /<b>(\d+)<\/b><span>MCP tools in v/g,
    readonlyTools: [/only the (\d+) read-only tools/g, /profile lists (\d+) tools/g],
  },
  'zh/index.html': {
    latest: /<b>v(\d+\.\d+\.\d+)<\/b>\s*<span>[^<]*<a[^>]*>\s*最新版本/,
    heroTools: /data-count="(\d+)">0<\/b><span>已上线 MCP 工具/g,
    toolsInVersion: /<b>(\d+)<\/b><span>v\d+\.\d+\.\d+ 中的 MCP 工具/g,
    readonlyTools: [/只列出 (\d+) 个只读工具/g, /配置只列出 (\d+) 个工具/g],
  },
  'ko/index.html': {
    latest: /<b>v(\d+\.\d+\.\d+)<\/b>\s*<span>[^<]*<a[^>]*>\s*최신 릴리스/,
    heroTools: /data-count="(\d+)">0<\/b><span>라이브 MCP 도구/g,
    toolsInVersion: /<b>(\d+)<\/b><span>v\d+\.\d+\.\d+의 MCP 도구/g,
    readonlyTools: [/읽기 전용 도구 (\d+)개만 표시/g, /프로필은 (\d+)개 도구만 표시/g],
  },
};

/** "available from 1.5.0" in any homepage language (the labels check-site-claims.mjs requires until npm has the version). */
export const availableFrom = (html, version) => html.includes(`available from ${version}`) || html.includes(`${version} 起可用`) || html.includes(`${version}부터 사용 가능`);

/** <code> snippets each translated page translates (they are labels styled as code, not commands). */
export const CODE_TRANSLATED = {
  'zh/index.html': {
    'Install extension': '安装扩展',
    'approval 4E9496A1C07B23D5 · ✅ approved': 'approval 4E9496A1C07B23D5 · ✅ 已批准',
  },
  'ko/index.html': {
    'Install extension': '확장 프로그램 설치',
    'approval 4E9496A1C07B23D5 · ✅ approved': 'approval 4E9496A1C07B23D5 · ✅ 승인됨',
  },
};

/** Class attributes that may differ: the hero title is split into words in English and into phrases elsewhere. */
const CLASS_EXEMPT = new Set(['w']);

/**
 * Chinese wording the English page never uses (its own rules: no audit or safety guarantee, no price, yield or
 * investment language, no "anonymous", no partner claims). Negations of an audit ("尚未进行" next to 审计) are fine:
 * these patterns only match the claims.
 */
export const WORDING_RULES = [
  [/已审计|已通过审计|经过审计|审计通过|通过了审计/, 'audited'],
  [/保证|担保|确保安全/, 'guarantee'],
  [/绝对安全|百分之百安全|100%\s*安全|万无一失|零风险|无风险/, 'safety guarantee'],
  [/不可攻破|无法攻破|无法被黑|不会被黑|防黑客/, 'unhackable'],
  [/防跑路|不会跑路|防\s*rug/i, 'rug-proof'],
  [/匿名/, 'anonymous'],
  [/收益|回报|暴涨|百倍|千倍|稳赚|躺赚|财富自由|升值|涨幅/, 'price, yield or investment language'],
  [/合作伙伴|战略合作|官方合作|中国团队|中文客服|中文支持|中国公司|中国实体/, 'partner, local team or local entity claim'],
];

/**
 * The same rules in Korean. A planned audit ("첫 외부 보안 감사, 0.8 이후", "아직 진행된 감사 없음") and an export for
 * audits ("회계 및 감사용") are fine: these patterns only match the claims. "안전" is not used on the page at all (the
 * English "safe" is not carried over as a product claim), and "수익" not even negated (revenue share is "매출 공유").
 */
export const WORDING_RULES_KO = [
  [/감사\s*(?:를|을)?\s*(?:완료|통과|마친|마쳤|받은|받았|거친|거쳤)|감사\s*필|감사된|검증된\s*보안|보안\s*인증\s*완료/, 'audited'],
  [/보장|보증|약속드립니다/, 'guarantee'],
  [/안전(?!장치)|무위험|위험\s*(?:없음|제로|0%)|리스크\s*(?:없음|제로)|100%\s*보호/, 'safety guarantee'],
  [/해킹\s*(?:불가|불가능)|해킹할\s*수\s*없|해킹당하지\s*않|뚫을\s*수\s*없|뚫리지\s*않/, 'unhackable'],
  [/러그\s*(?:풀)?\s*(?:방지|불가|걱정\s*없)|먹튀\s*(?:방지|없|불가)/, 'rug-proof'],
  [/익명/, 'anonymous'],
  [/수익|이자|APY|APR|시세\s*차익|급등|폭등|떡상|백\s*배|천\s*배|대박|가격\s*상승|상승\s*여력|불로\s*소득|패시브\s*인컴/i, 'price, yield or investment language'],
  [/파트너|제휴|공식\s*협력|전략적\s*협력|한국\s*팀|한국\s*법인|국내\s*법인|한국\s*지사|한국어\s*(?:고객\s*센터|상담|지원팀)/, 'partner, local team or local entity claim'],
];

/** The translated homepages, each checked against index.html. */
export const TRANSLATIONS = [
  { key: 'zh', file: 'zh/index.html', lang: 'zh-CN', hreflang: 'zh-CN', url: ZH_URL, href: 'zh/', name: 'Chinese', available: /(\d+\.\d+\.\d+) 起可用/g, wording: WORDING_RULES },
  { key: 'ko', file: 'ko/index.html', lang: 'ko', hreflang: 'ko', url: KO_URL, href: 'ko/', name: 'Korean', available: /(\d+\.\d+\.\d+)부터 사용 가능/g, wording: WORDING_RULES_KO },
];

const textOf = (html) => html
  .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ');
const metaText = (html) => [...html.matchAll(/<meta\b[^>]*\bcontent="([^"]*)"/gi)].map((m) => m[1]).join(' ');
const attrText = (html) => [...html.matchAll(/\b(?:aria-label|title|alt)="([^"]*)"/gi)].map((m) => m[1]).join(' ');

const count = (list) => { const m = new Map(); for (const x of list) m.set(x, (m.get(x) || 0) + 1); return m; };
/** Items whose count differs between two lists, as "item (en N, <lang> M)". */
function diff(a, b, other, max = 6) {
  const ca = count(a), cb = count(b), out = [];
  for (const k of new Set([...ca.keys(), ...cb.keys()])) if ((ca.get(k) || 0) !== (cb.get(k) || 0)) out.push(`${k.length > 60 ? k.slice(0, 57) + '…' : k} (en ${ca.get(k) || 0}, ${other} ${cb.get(k) || 0})`);
  return { same: out.length === 0, list: out.slice(0, max).join('; ') + (out.length > max ? `; +${out.length - max} more` : '') };
}

const all = (html, re) => [...html.matchAll(re)].map((m) => m[1]);
const ids = (html) => all(html, /\bid="([^"]+)"/g);
const classes = (html) => all(html, /\bclass="([^"]+)"/g).filter((c) => !CLASS_EXEMPT.has(c));
const versions = (html) => [...new Set(all(html, /(?<![\d.])(\d+\.\d+\.\d+)(?![\d.])/g))].sort();
const externalLinks = (html) => all(html, /<a\b[^>]*\bhref="(https?:[^"]+)"/g);
const copies = (html) => all(html, /\bdata-(?:copy|ib-copy)="([^"]*)"/g);
const codes = (html) => all(html, /<code\b[^>]*>([\s\S]*?)<\/code>/g);
const alternates = (html) => Object.fromEntries([...html.matchAll(/<link\b[^>]*rel="alternate"[^>]*hreflang="([^"]+)"[^>]*href="([^"]+)"/g)].map((m) => [m[1], m[2]]));
const canonical = (html) => html.match(/<link\b[^>]*rel="canonical"[^>]*href="([^"]+)"/)?.[1];
const htmlLang = (html) => html.match(/<html\b[^>]*\blang="([^"]+)"/)?.[1];
const switcher = (html) => html.match(/<div class="lang-sw"[\s\S]*?<\/div>/)?.[0] || '';
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
/** The page's language switcher has a link to `href` in language `lang`. */
const switches = (html, href, lang) => new RegExp(`<a\\b[^>]*href="${esc(href)}"[^>]*lang="${esc(lang)}"`).test(switcher(html));

export function checkI18n(files) {
  const { en, sitemap } = files;
  const rows = [];
  const add = (name, ok, extra = '') => rows.push([name, Boolean(ok), extra]);
  const missing = TRANSLATIONS.filter((T) => files[T.key] == null);
  for (const T of missing) add(`${T.file} exists (the ${T.name} homepage)`, false, `site/${T.file} missing`);
  if (missing.length) return rows;

  add('index.html: <html lang="en">', htmlLang(en) === 'en', String(htmlLang(en)));
  for (const T of TRANSLATIONS) add(`${T.file}: <html lang="${T.lang}">`, htmlLang(files[T.key]) === T.lang, String(htmlLang(files[T.key])));
  const want = { en: EN_URL, ...Object.fromEntries(TRANSLATIONS.map((T) => [T.hreflang, T.url])), 'x-default': EN_URL };
  const wantNames = Object.keys(want).join(', ');
  for (const [name, html, self] of [['index.html', en, EN_URL], ...TRANSLATIONS.map((T) => [T.file, files[T.key], T.url])]) {
    const alt = alternates(html);
    const bad = Object.entries(want).filter(([k, v]) => alt[k] !== v).map(([k]) => `${k}: ${alt[k] ?? 'missing'}`);
    add(`${name}: hreflang alternates ${wantNames}`, bad.length === 0, bad.join('; '));
    add(`${name}: canonical is the page itself`, canonical(html) === self, String(canonical(html)));
    // no redirect by browser language: the switcher is the only way between the pages
    add(`${name}: no redirect by browser language`, !/navigator\.languages?\b|http-equiv="refresh"/i.test(html));
  }
  // switchers: the English page links every translation; each translation links English and the other translations
  for (const T of TRANSLATIONS) add(`index.html: language switcher links the ${T.name} page`, switches(en, T.href, T.lang));
  for (const T of TRANSLATIONS) {
    const html = files[T.key];
    add(`${T.file}: language switcher links the English page`, switches(html, '../', 'en'));
    for (const O of TRANSLATIONS.filter((o) => o !== T)) add(`${T.file}: language switcher links the ${O.name} page`, switches(html, `../${O.href}`, O.lang));
    add(`${T.file}: language switcher marks this page as current`, new RegExp(`<a\\b[^>]*href="\\./"[^>]*lang="${esc(T.lang)}"[^>]*aria-current="page"`).test(switcher(html)));
  }

  for (const T of TRANSLATIONS) {
    const html = files[T.key];
    const d = (label, a, b) => { const r = diff(a, b, T.key); add(`${T.file} keeps the ${label} of index.html`, r.same, r.list); };
    d('element ids', ids(en), ids(html));
    d('class attributes (statuses, milestones, hooks)', classes(en), classes(html));
    d('external links', externalLinks(en), externalLinks(html));
    d('copy-to-clipboard commands', copies(en), copies(html));
    d('<code> snippets', codes(en).map((c) => CODE_TRANSLATED[T.file]?.[c] ?? c), codes(html));
    const ve = versions(en), vt = versions(html);
    add(`${T.file} names the same version numbers as index.html`, ve.join() === vt.join(), `only en: ${ve.filter((v) => !vt.includes(v)).join(', ') || '-'} · only ${T.key}: ${vt.filter((v) => !ve.includes(v)).join(', ') || '-'}`);
    const labels = (h, re) => [...h.matchAll(re)].map((m) => m[1]);
    d('"available from" labels', labels(en, /available from (\d+\.\d+\.\d+)/g), labels(html, T.available));

    const reader = `${textOf(html)} ${metaText(html)} ${attrText(html)}`;
    const hits = T.wording.map(([re, what]) => { const m = reader.match(re); return m ? `${what}: "${reader.slice(Math.max(0, m.index - 12), m.index + m[0].length + 12).trim()}"` : null; }).filter(Boolean);
    add(`${T.file}: no audit, guarantee, safety, anonymity, yield, price or partner wording`, hits.length === 0, hits.join(' | '));

    add(`sitemap.xml lists the ${T.name} homepage`, sitemap.includes(`<loc>${T.url}</loc>`));
  }
  return rows;
}

export function readI18nFiles(root) {
  const site = path.join(root, 'site');
  const read = (p) => (fs.existsSync(path.join(site, p)) ? fs.readFileSync(path.join(site, p), 'utf8') : null);
  return { en: read('index.html'), ...Object.fromEntries(TRANSLATIONS.map((T) => [T.key, read(T.file)])), sitemap: read('sitemap.xml') || '' };
}
