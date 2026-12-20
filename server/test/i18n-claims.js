// Translated homepage claims (offline): the committed English, Chinese and Korean homepages pass; a translated page
// that drifts from the English one (a missing id, a version the English page dropped, a status label changed, a
// command translated, a missing hreflang or switcher link) or that says more than the English page (audited,
// guaranteed, yields, partners) is caught; the figure patterns match every committed homepage.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkI18n, readI18nFiles, HOME_PATTERNS, availableFrom, WORDING_RULES, WORDING_RULES_KO, TRANSLATIONS } from '../scripts/i18n-claims.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const failing = (rows) => rows.filter(([, ok]) => !ok).map(([n, , e]) => `${n}: ${e}`);
const failsWith = (rows, re) => rows.some(([n, ok]) => !ok && re.test(n));

// 1. the committed pages pass
const files = readI18nFiles(root);
const rows = checkI18n(files);
check(`committed index.html, zh/index.html and ko/index.html pass (${rows.length} checks)`, rows.length >= 36 && failing(rows).length === 0, failing(rows).join('; '));
check('every translated homepage has figure patterns', TRANSLATIONS.every((T) => HOME_PATTERNS[T.file]));

// 2. the figure patterns check-site-claims.mjs uses find the figures on every committed page
for (const [name, html] of [['index.html', files.en], ['zh/index.html', files.zh], ['ko/index.html', files.ko]]) {
  const P = HOME_PATTERNS[name];
  check(`${name}: "latest release" badge found`, P.latest.test(html));
  check(`${name}: hero tool counter found`, [...html.matchAll(P.heroTools)].length === 1);
  check(`${name}: "MCP tools in v…" found`, [...html.matchAll(P.toolsInVersion)].length === 1);
  check(`${name}: both read-only install notes found`, P.readonlyTools.flatMap((re) => [...html.matchAll(re)]).length === 2);
}

// 3. drift from the English page is caught
const mutate = (over) => checkI18n({ ...files, ...over });
check('a Chinese page without the hreflang alternates fails', failsWith(mutate({ zh: files.zh.replace(/<link rel="alternate"[^>]*>\s*/g, '') }), /zh\/index\.html: hreflang/));
check('a Korean page without the hreflang alternates fails', failsWith(mutate({ ko: files.ko.replace(/<link rel="alternate"[^>]*>\s*/g, '') }), /ko\/index\.html: hreflang/));
check('an English page without the hreflang alternates fails', failsWith(mutate({ en: files.en.replace(/<link rel="alternate"[^>]*>\s*/g, '') }), /^index\.html: hreflang/));
check('a Chinese page without the Korean alternate fails', failsWith(mutate({ zh: files.zh.replace(/<link rel="alternate" hreflang="ko"[^>]*>/, '') }), /zh\/index\.html: hreflang/));
check('a Chinese page with lang="en" fails', failsWith(mutate({ zh: files.zh.replace('<html lang="zh-CN">', '<html lang="en">') }), /lang="zh-CN"/));
check('a Korean page with lang="en" fails', failsWith(mutate({ ko: files.ko.replace('<html lang="ko">', '<html lang="en">') }), /lang="ko"/));
check('a Korean page with the Chinese canonical fails', failsWith(mutate({ ko: files.ko.replace('<link rel="canonical" href="https://leeway.icu/ko/" />', '<link rel="canonical" href="https://leeway.icu/zh/" />') }), /ko\/index\.html: canonical/));
check('a Chinese page that redirects by browser language fails', failsWith(mutate({ zh: files.zh.replace('</head>', '<script>if (navigator.language.startsWith("en")) location.href = "../";</script></head>') }), /no redirect/));
check('a Korean page that redirects by browser language fails', failsWith(mutate({ ko: files.ko.replace('</head>', '<meta http-equiv="refresh" content="0; url=../" /></head>') }), /no redirect/));
check('a missing language switcher fails', failsWith(mutate({ en: files.en.replace(/<div class="lang-sw"[\s\S]*?<\/div>/, '') }), /switcher links the Chinese page/));
check('an English switcher without the Korean link fails', failsWith(mutate({ en: files.en.replace(/<a href="ko\/"[^>]*>[\s\S]*?<\/a>/, '') }), /^index\.html: language switcher links the Korean page/));
check('a Chinese switcher without the Korean link fails', failsWith(mutate({ zh: files.zh.replace(/(<div class="lang-sw"[\s\S]*?)<a href="\.\.\/ko\/"[^>]*>[\s\S]*?<\/a>/, '$1') }), /zh\/index\.html: language switcher links the Korean page/));
check('a Korean switcher without the Chinese link fails', failsWith(mutate({ ko: files.ko.replace(/(<div class="lang-sw"[\s\S]*?)<a href="\.\.\/zh\/"[^>]*>[\s\S]*?<\/a>/, '$1') }), /ko\/index\.html: language switcher links the Chinese page/));
check('a Korean switcher that does not mark the Korean page current fails', failsWith(mutate({ ko: files.ko.replace(/(<div class="lang-sw"[\s\S]*?) aria-current="page"/, '$1') }), /ko\/index\.html: language switcher marks this page as current/));
check('a new id on the English page fails until the Chinese page has it', failsWith(mutate({ en: files.en.replace('id="install"', 'id="install"><span id="new-block"></span') }), /zh\/index\.html keeps the element ids/));
check('a new id on the English page fails until the Korean page has it', failsWith(mutate({ en: files.en.replace('id="install"', 'id="install"><span id="new-block"></span') }), /ko\/index\.html keeps the element ids/));
check('a status that changes on the English page (planned → shipped) fails', failsWith(mutate({ en: files.en.replace('<span class="st">Planned</span>', '<span class="st st--done">Shipped</span>') }), /class attributes/));
check('a status changed only on the Korean page fails', failsWith(mutate({ ko: files.ko.replace('<span class="st">예정</span>', '<span class="st st--done">출시됨</span>') }), /ko\/index\.html keeps the class attributes/));
check('a new release on the English page fails until the Chinese page names it', failsWith(mutate({ en: files.en.replace(/\[ What's new · v[0-9.]+ \]/, '[ What\'s new · v9.9.9 ]') }), /zh\/index\.html names the same version numbers/));
check('a new release on the English page fails until the Korean page names it', failsWith(mutate({ en: files.en.replace(/\[ What's new · v[0-9.]+ \]/, '[ What\'s new · v9.9.9 ]') }), /ko\/index\.html names the same version numbers/));
check('a translated command fails', failsWith(mutate({ zh: files.zh.replace('<code>npx -y leeway-mcp new x402-agent my-agent</code>', '<code>npx -y leeway-mcp 新建</code>') }), /<code> snippets/));
check('a translated command on the Korean page fails', failsWith(mutate({ ko: files.ko.replace('<code>npx -y leeway-mcp new x402-agent my-agent</code>', '<code>npx -y leeway-mcp 새로 만들기</code>') }), /ko\/index\.html keeps the <code> snippets/));
check('a changed external link fails', failsWith(mutate({ zh: files.zh.replace('https://t.me/LeewayProBot', 'https://t.me/LeewayCNBot') }), /external links/));
check('a changed external link on the Korean page fails', failsWith(mutate({ ko: files.ko.replace('https://t.me/LeewayProBot', 'https://t.me/LeewayKRBot') }), /ko\/index\.html keeps the external links/));
check('a changed copy command on the Korean page fails', failsWith(mutate({ ko: files.ko.replace('data-copy="npx -y leeway-mcp new x402-agent my-agent"', 'data-copy="npx -y leeway-mcp new"') }), /ko\/index\.html keeps the copy-to-clipboard/));
check('a dropped "available from" label fails', failsWith(mutate({ zh: files.zh.replace('1.4.0 起可用', '已可用') }), /available from/));
check('a dropped Korean "available from" label fails', failsWith(mutate({ ko: files.ko.replace('1.4.0부터 사용 가능', '사용 가능') }), /ko\/index\.html keeps the "available from"/));
check('a sitemap without the Chinese page fails', failsWith(mutate({ sitemap: files.sitemap.replace('<loc>https://leeway.icu/zh/</loc>', '') }), /sitemap.*Chinese/));
check('a sitemap without the Korean page fails', failsWith(mutate({ sitemap: files.sitemap.replace('<loc>https://leeway.icu/ko/</loc>', '') }), /sitemap.*Korean/));
check('a missing Chinese page fails', failsWith(checkI18n({ ...files, zh: null }), /zh\/index\.html exists/));
check('a missing Korean page fails', failsWith(checkI18n({ ...files, ko: null }), /ko\/index\.html exists/));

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
for (const b of BAD) check(`caught: ${b.slice(0, 48)}`, failsWith(mutate({ zh: files.zh.replace('</main>', `${b}</main>`) }), /zh\/index\.html: no audit, guarantee/));
const OK = ['<p>计划中：第一次外部安全审计（目前尚未进行）。</p>', '<p>用于会计和审计的账本导出。</p>', '<p>不构成投资建议。</p>'];
for (const g of OK) check(`passes: ${g.replace(/<[^>]+>/g, '')}`, !failsWith(mutate({ zh: files.zh.replace('</main>', `${g}</main>`) }), /zh\/index\.html: no audit, guarantee/));
check('every wording rule has a label', [...WORDING_RULES, ...WORDING_RULES_KO].every(([re, what]) => re instanceof RegExp && what));

const BAD_KO = [
  '<p>Leeway는 외부 보안 감사를 완료했습니다.</p>',
  '<p>감사를 통과한 코드.</p>',
  '<p>자금을 100% 지켜 드립니다. 손실 없음을 보장합니다.</p>',
  '<p>가장 안전한 에이전트 지갑.</p>',
  '<p>해킹 불가능한 가드레일.</p>',
  '<p>러그풀 방지 토큰.</p>',
  '<p>완전한 익명 결제.</p>',
  '<meta name="description" content="$LEEWAY를 보유하고 안정적인 수익을 받으세요" />',
  '<p>스테이킹 APY 12%.</p>',
  '<p>상장 후 가격 상승이 기대됩니다.</p>',
  '<a aria-label="한국 공식 파트너">x</a>',
  '<p>한국 법인이 운영합니다.</p>',
  '<p>한국어 고객 센터 운영 중.</p>',
];
for (const b of BAD_KO) check(`caught (ko): ${b.slice(0, 48)}`, failsWith(mutate({ ko: files.ko.replace('</main>', `${b}</main>`) }), /ko\/index\.html: no audit, guarantee/));
const OK_KO = ['<p>예정: 첫 외부 보안 감사, 0.8 이후(아직 진행된 감사 없음).</p>', '<p>회계 및 감사용 원장 내보내기.</p>', '<p>투자 조언이 아닙니다.</p>', '<p>매출 공유, 스테이킹, 보유자 보상은 없습니다.</p>'];
for (const g of OK_KO) check(`passes (ko): ${g.replace(/<[^>]+>/g, '')}`, !failsWith(mutate({ ko: files.ko.replace('</main>', `${g}</main>`) }), /ko\/index\.html: no audit, guarantee/));

// 5. "available from" in every language
check('availableFrom: English label', availableFrom('<p>(available from 1.5.0)</p>', '1.5.0'));
check('availableFrom: Chinese label', availableFrom('<p>（1.5.0 起可用）</p>', '1.5.0'));
check('availableFrom: Korean label', availableFrom('<p>(1.5.0부터 사용 가능)</p>', '1.5.0'));
check('availableFrom: another version does not count', !availableFrom('<p>（1.4.0 起可用）</p>', '1.5.0') && !availableFrom('<p>(1.4.0부터 사용 가능)</p>', '1.5.0'));

console.log(failed ? `\n${failed} i18n claims test(s) failed` : '\ni18n claims tests pass');
process.exitCode = failed ? 1 : 0;
