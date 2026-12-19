// Translated homepage claims for check-site-claims.mjs (offline, no network). site/zh/index.html is the Simplified
// Chinese homepage: the English page's markup with the reader-facing text translated (docs/i18n.md). These checks keep
// it from drifting away from site/index.html and from saying more than the English page says:
//   - <html lang>, canonical and the hreflang alternates (en, zh-CN, x-default) on both pages, the EN / 中文 switcher
//     on both, and no automatic redirect by browser language;
//   - the same element ids, the same class attributes (the scripts and the CSS hook into both), the same version
//     numbers, the same external links, the same copy-to-clipboard commands and the same <code> snippets (the few
//     pseudo-code labels that are translated are listed in CODE_TRANSLATED);
//   - the "available from <version>" labels are kept, in Chinese ("<version> 起可用"), as often as the English page has them;
//   - no Chinese wording the English page would never use: audited, guaranteed, absolutely safe, unhackable, rug-proof,
//     anonymous, yields, returns, pumps (WORDING_RULES);
//   - the sitemap lists the Chinese page.
// The live figures (burns, tool counts, the "latest release" badge, the Claude Desktop bundle button) are checked
// for both pages by check-site-claims.mjs itself, with the patterns in HOME_PATTERNS.
// checkI18n() returns [name, ok, extra] rows so it can be tested without touching the real files.
import fs from 'node:fs';
import path from 'node:path';

export const EN_URL = 'https://leeway.icu/';
export const ZH_URL = 'https://leeway.icu/zh/';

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
};

/** "available from 1.5.0" in either language (the labels check-site-claims.mjs requires until npm has the version). */
export const availableFrom = (html, version) => html.includes(`available from ${version}`) || html.includes(`${version} 起可用`);

/** <code> snippets the Chinese page translates (they are labels styled as code, not commands). */
export const CODE_TRANSLATED = {
  'Install extension': '安装扩展',
  'approval 4E9496A1C07B23D5 · ✅ approved': 'approval 4E9496A1C07B23D5 · ✅ 已批准',
};

/** Class attributes that may differ: the hero title is split into words in English and into phrases in Chinese. */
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

const textOf = (html) => html
  .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ');
const metaText = (html) => [...html.matchAll(/<meta\b[^>]*\bcontent="([^"]*)"/gi)].map((m) => m[1]).join(' ');
const attrText = (html) => [...html.matchAll(/\b(?:aria-label|title|alt)="([^"]*)"/gi)].map((m) => m[1]).join(' ');

const count = (list) => { const m = new Map(); for (const x of list) m.set(x, (m.get(x) || 0) + 1); return m; };
/** Items whose count differs between two lists, as "item (en N, zh M)". */
function diff(a, b, max = 6) {
  const ca = count(a), cb = count(b), out = [];
  for (const k of new Set([...ca.keys(), ...cb.keys()])) if ((ca.get(k) || 0) !== (cb.get(k) || 0)) out.push(`${k.length > 60 ? k.slice(0, 57) + '…' : k} (en ${ca.get(k) || 0}, zh ${cb.get(k) || 0})`);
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

export function checkI18n({ en, zh, sitemap }) {
  const rows = [];
  const add = (name, ok, extra = '') => rows.push([name, Boolean(ok), extra]);
  if (zh == null) { add('zh/index.html exists (the Chinese homepage)', false, 'site/zh/index.html missing'); return rows; }

  add('index.html: <html lang="en">', htmlLang(en) === 'en', String(htmlLang(en)));
  add('zh/index.html: <html lang="zh-CN">', htmlLang(zh) === 'zh-CN', String(htmlLang(zh)));
  const want = { en: EN_URL, 'zh-CN': ZH_URL, 'x-default': EN_URL };
  for (const [name, html, self] of [['index.html', en, EN_URL], ['zh/index.html', zh, ZH_URL]]) {
    const alt = alternates(html);
    const bad = Object.entries(want).filter(([k, v]) => alt[k] !== v).map(([k]) => `${k}: ${alt[k] ?? 'missing'}`);
    add(`${name}: hreflang alternates en, zh-CN and x-default`, bad.length === 0, bad.join('; '));
    add(`${name}: canonical is the page itself`, canonical(html) === self, String(canonical(html)));
    // no redirect by browser language: the switcher is the only way between the two
    add(`${name}: no redirect by browser language`, !/navigator\.languages?\b|http-equiv="refresh"/i.test(html));
  }
  add('index.html: language switcher links the Chinese page', /class="lang-sw"[\s\S]{0,400}?href="zh\/"[^>]*lang="zh-CN"/.test(en));
  add('zh/index.html: language switcher links the English page', /class="lang-sw"[\s\S]{0,400}?href="\.\.\/"[^>]*lang="en"/.test(zh));

  const d = (label, a, b) => { const r = diff(a, b); add(`zh/index.html keeps the ${label} of index.html`, r.same, r.list); };
  d('element ids', ids(en), ids(zh));
  d('class attributes (statuses, milestones, hooks)', classes(en), classes(zh));
  d('external links', externalLinks(en), externalLinks(zh));
  d('copy-to-clipboard commands', copies(en), copies(zh));
  d('<code> snippets', codes(en).map((c) => CODE_TRANSLATED[c] ?? c), codes(zh));
  const ve = versions(en), vz = versions(zh);
  add('zh/index.html names the same version numbers as index.html', ve.join() === vz.join(), `only en: ${ve.filter((v) => !vz.includes(v)).join(', ') || '-'} · only zh: ${vz.filter((v) => !ve.includes(v)).join(', ') || '-'}`);
  const labels = (html, re) => [...html.matchAll(re)].map((m) => m[1]);
  d('"available from" labels', labels(en, /available from (\d+\.\d+\.\d+)/g), labels(zh, /(\d+\.\d+\.\d+) 起可用/g));

  const reader = `${textOf(zh)} ${metaText(zh)} ${attrText(zh)}`;
  const hits = WORDING_RULES.map(([re, what]) => { const m = reader.match(re); return m ? `${what}: "${reader.slice(Math.max(0, m.index - 12), m.index + m[0].length + 12).trim()}"` : null; }).filter(Boolean);
  add('zh/index.html: no audit, guarantee, safety, anonymity, yield, price or partner wording', hits.length === 0, hits.join(' | '));

  add('sitemap.xml lists the Chinese homepage', sitemap.includes(`<loc>${ZH_URL}</loc>`));
  return rows;
}

export function readI18nFiles(root) {
  const site = path.join(root, 'site');
  const read = (p) => (fs.existsSync(path.join(site, p)) ? fs.readFileSync(path.join(site, p), 'utf8') : null);
  return { en: read('index.html'), zh: read('zh/index.html'), sitemap: read('sitemap.xml') || '' };
}
