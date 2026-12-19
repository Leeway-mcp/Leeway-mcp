// Translated homepage claims (offline): the committed English and Chinese homepages pass; a Chinese page that drifts
// from the English one (a missing id, a version the English page dropped, a status label changed, a command
// translated, a missing hreflang) or that says more than the English page (audited, guaranteed, yields, partners)
// is caught; the figure patterns match both committed pages.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkI18n, readI18nFiles, HOME_PATTERNS, availableFrom, WORDING_RULES } from '../scripts/i18n-claims.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const failing = (rows) => rows.filter(([, ok]) => !ok).map(([n, , e]) => `${n}: ${e}`);
const failsWith = (rows, re) => rows.some(([n, ok]) => !ok && re.test(n));

// 1. the committed pages pass
const files = readI18nFiles(root);
const rows = checkI18n(files);
check(`committed index.html and zh/index.html pass (${rows.length} checks)`, rows.length >= 18 && failing(rows).length === 0, failing(rows).join('; '));

// 2. the figure patterns check-site-claims.mjs uses find the figures on both committed pages
for (const [name, html] of [['index.html', files.en], ['zh/index.html', files.zh]]) {
  const P = HOME_PATTERNS[name];
  check(`${name}: "latest release" badge found`, P.latest.test(html));
  check(`${name}: hero tool counter found`, [...html.matchAll(P.heroTools)].length === 1);
  check(`${name}: "MCP tools in v…" found`, [...html.matchAll(P.toolsInVersion)].length === 1);
  check(`${name}: both read-only install notes found`, P.readonlyTools.flatMap((re) => [...html.matchAll(re)]).length === 2);
}

// 3. drift from the English page is caught
const mutate = (over) => checkI18n({ ...files, ...over });
check('a Chinese page without the hreflang alternates fails', failsWith(mutate({ zh: files.zh.replace(/<link rel="alternate"[^>]*>\s*/g, '') }), /zh\/index\.html: hreflang/));
check('an English page without the hreflang alternates fails', failsWith(mutate({ en: files.en.replace(/<link rel="alternate"[^>]*>\s*/g, '') }), /^index\.html: hreflang/));
check('a Chinese page with lang="en" fails', failsWith(mutate({ zh: files.zh.replace('<html lang="zh-CN">', '<html lang="en">') }), /lang="zh-CN"/));
check('a Chinese page that redirects by browser language fails', failsWith(mutate({ zh: files.zh.replace('</head>', '<script>if (navigator.language.startsWith("en")) location.href = "../";</script></head>') }), /no redirect/));
check('a missing language switcher fails', failsWith(mutate({ en: files.en.replace(/<div class="lang-sw"[\s\S]*?<\/div>/, '') }), /switcher links the Chinese page/));
check('a new id on the English page fails until the Chinese page has it', failsWith(mutate({ en: files.en.replace('id="install"', 'id="install"><span id="new-block"></span') }), /element ids/));
check('a status that changes on the English page (planned → shipped) fails', failsWith(mutate({ en: files.en.replace('<span class="st">Planned</span>', '<span class="st st--done">Shipped</span>') }), /class attributes/));
check('a new release on the English page fails until the Chinese page names it', failsWith(mutate({ en: files.en.replace('[ What\'s new · v1.5.2 ]', '[ What\'s new · v1.5.3 ]') }), /version numbers/));
check('a translated command fails', failsWith(mutate({ zh: files.zh.replace('<code>npx -y leeway-mcp new x402-agent my-agent</code>', '<code>npx -y leeway-mcp 新建</code>') }), /<code> snippets/));
check('a changed external link fails', failsWith(mutate({ zh: files.zh.replace('https://t.me/LeewayProBot', 'https://t.me/LeewayCNBot') }), /external links/));
check('a dropped "available from" label fails', failsWith(mutate({ zh: files.zh.replace('1.4.0 起可用', '已可用') }), /available from/));
check('a sitemap without the Chinese page fails', failsWith(mutate({ sitemap: files.sitemap.replace('<loc>https://leeway.icu/zh/</loc>', '') }), /sitemap/));
check('a missing Chinese page fails', failsWith(checkI18n({ ...files, zh: null }), /exists/));

// 4. wording the English page never uses is caught, in text, meta and attributes; negated audit wording passes
const BAD = [
  '<p>Leeway 已通过审计，资金绝对安全。</p>',
  '<p>保证不会被盗。</p>',
  '<meta name="description" content="持有 $LEEWAY 获得稳定收益" />',
  '<p>零风险，百倍潜力。</p>',
  '<p>完全匿名的支付。</p>',
  '<a aria-label="我们的中国合作伙伴">x</a>',
  '<p>我们有中文客服团队。</p>',
  '<p>不可攻破的护栏。</p>',
];
for (const b of BAD) check(`caught: ${b.slice(0, 48)}`, failsWith(mutate({ zh: files.zh.replace('</main>', `${b}</main>`) }), /no audit, guarantee/));
const OK = ['<p>计划中：第一次外部安全审计（目前尚未进行）。</p>', '<p>用于会计和审计的账本导出。</p>', '<p>不构成投资建议。</p>'];
for (const g of OK) check(`passes: ${g.replace(/<[^>]+>/g, '')}`, !failsWith(mutate({ zh: files.zh.replace('</main>', `${g}</main>`) }), /no audit, guarantee/));
check('every wording rule has a label', WORDING_RULES.every(([re, what]) => re instanceof RegExp && what));

// 5. "available from" in either language
check('availableFrom: English label', availableFrom('<p>(available from 1.5.0)</p>', '1.5.0'));
check('availableFrom: Chinese label', availableFrom('<p>（1.5.0 起可用）</p>', '1.5.0'));
check('availableFrom: another version does not count', !availableFrom('<p>（1.4.0 起可用）</p>', '1.5.0'));

console.log(failed ? `\n${failed} i18n claims test(s) failed` : '\ni18n claims tests pass');
process.exitCode = failed ? 1 : 0;
