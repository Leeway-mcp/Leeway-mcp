// Deep links: startapp -> route (screens/home/deeplink.js), and agreement with the links the bot builds
// (community/crew/lib/miniapp/links.mjs). No network, no DOM. Run: node site/app/screens/home/test/deeplink.test.mjs
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dayOf, hostToSeg, parseStart, rawStartParam, resolveStart, segToHost, startParamOf } from '../deeplink.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../../..');
let failed = 0; let passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const NOW = Date.parse('2027-01-10T12:00:00Z');
const J = (x) => JSON.stringify(x);
const LC1 = 'lc1_' + 'A'.repeat(100) + '_-' + 'z9'.repeat(58);

/* forms that open something */
const good = {
  home: ['home', []], home__a__0123456789abcdef: ['home', ['a', '0123456789abcdef']], home__c__deadbeef: ['home', ['c', 'deadbeef']],
  home__d__20261224: ['home', ['d', '20261224']], home__d__20270110: ['home', ['d', '20270110']], home__m__api_merchant_dev: ['home', ['m', 'api_merchant_dev']],
  crew: ['crew', []], crew__pass: ['crew', ['pass']], crew__watch: ['crew', ['watch']], crew__alerts: ['crew', ['alerts']], crew__profiles: ['crew', ['profiles']], island__console: ['island', ['console']], island__ledger: ['island', ['ledger']],
  console: ['console', []], check: ['check', []], daily: ['daily', []], play: ['play', []], burns: ['burns', []], more: ['more', []], about: ['about', []], receipts: ['receipts', []],
};
for (const [p, [id, sub]] of Object.entries(good)) {
  const r = parseStart(p, { now: NOW });
  check(`startapp=${p} -> #/${[id, ...sub].join('/')}`, r && r.id === id && J(r.sub) === J(sub), J(r));
}
check('an Owner Console pairing string (lc1_ + 218) -> console, marked as a pairing', J(parseStart(LC1)) === J({ id: 'console', sub: [], pairing: true }) && LC1.length === 222);

/* everything else is refused */
const bad = [
  '', 'x', 'Home', 'home__', '__home', 'home__a', 'home__a__0123456789ABCDEF', 'home__a__0123456789abcde', 'home__a__0123456789abcdef0', 'home__a__0123456789abcdeg',
  'home__a__0123456789abcdef__x', 'home__c__deadbee', 'home__c__DEADBEEF', 'home__x__1', 'home__d__20261223', 'home__d__20270230', 'home__d__20270112', 'home__d__2027011',
  'home__m__localhost', 'home__m__127_0_0_1', 'home__m__10_0_0_1', 'home__m__com', 'home__m__a__b', 'home__m__a-_b_com', 'home__m__x_onion', 'home__m__printer_local', 'home__m__x_example',
  'crew__vault', 'crew__pass__x', 'island', 'island__nope', 'island__console__x', 'check__x', 'daily__20270110', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'crew__constructor', 'home__a____proto__',
  'a'.repeat(65), 'home a', 'home/a', 'home%2Fa', 'lc1_short', 'lc1_' + 'A'.repeat(219), 'lc1_' + 'A'.repeat(217) + '.',
];
for (const p of bad) check(`refused: ${J(p).slice(0, 60)}`, parseStart(p, { now: NOW }) === null);
check('non-strings are refused', [null, undefined, 1, {}, ['home']].every((x) => parseStart(x) === null));

/* dates and hosts */
check('dayOf: Daily Break #1 .. tomorrow, real calendar days only', dayOf('20261224', NOW) === '2026-12-24' && dayOf('20270111', NOW) === '2027-01-11' && dayOf('20270112', NOW) === null && dayOf('20270229', NOW) === null && dayOf('20261223', NOW) === null);
check('hostToSeg / segToHost round trip, lower-cased', hostToSeg('API.Merchant.dev') === 'api_merchant_dev' && segToHost('api_merchant_dev') === 'api.merchant.dev');
check('hostToSeg refuses IPs, single labels, internal names, ports, paths, over 55 chars', ['127.0.0.1', 'localhost', 'x.local', 'a.b:8080', 'a.b/c', 'a..b', '-a.com', 'a-.com', `${'a'.repeat(52)}.com`].every((x) => hostToSeg(x) === null));

/* where a launch opens */
const reg = (ids) => ({ has: (id) => ids.includes(id) });
const all = reg(['home', 'console', 'check', 'crew', 'daily', 'play', 'more', 'burns', 'receipts', 'about']);
check('resolveStart: nothing named -> null (the shell keeps the hash or its default)', resolveStart({ registry: all }) === null && resolveStart({ startParam: '', initData: 'auth_date=1' }) === null);
check('resolveStart: a known form -> { id, sub, path }', J(resolveStart({ startParam: 'crew__alerts', registry: all })) === J({ id: 'crew', sub: ['alerts'], path: '#/crew/alerts' }));
check('resolveStart: an unknown or hostile param -> home', resolveStart({ startParam: '__proto__', registry: all }).path === '#/home' && resolveStart({ startParam: 'evil__x', registry: all }).path === '#/home');
check('resolveStart: a screen this build lacks -> home; no home either -> null', resolveStart({ startParam: 'daily', registry: reg(['home']) }).path === '#/home' && resolveStart({ startParam: 'daily', registry: reg(['crew']) }) === null);
const initData = new URLSearchParams({ query_id: 'x', start_param: LC1, auth_date: '1', hash: 'f'.repeat(64) }).toString();
check('resolveStart: the pairing string from raw initData (the shell\'s startParam is cut at 64) -> console', rawStartParam(initData) === LC1 && resolveStart({ startParam: '', initData, registry: all }).path === '#/console');
check('rawStartParam: no start_param, garbage, or over 512 characters -> ""', rawStartParam('auth_date=1') === '' && rawStartParam('%%%') === '' && rawStartParam(`start_param=${'a'.repeat(513)}`) === '');
check('startParamOf: the link form of a route, or null', startParamOf('home', ['a', '0123456789abcdef']) === 'home__a__0123456789abcdef' && startParamOf('crew', ['pass']) === 'crew__pass' && startParamOf('crew', ['x']) === null);

/* the bot's links (community/crew/lib/miniapp/links.mjs) land where they should */
{
  const L = await import(pathToFileURL(path.join(repo, 'community/crew/lib/miniapp/links.mjs')).href);
  const links = L.createAppLinks({ enabled: true, botUsername: 'LeewayProBot', sessionSecret: 'test-session-secret-0123456789abcdef-0123456789' });
  const wa = L.createAppLinks({ enabled: true, botUsername: 'LeewayProBot', mode: 'web_app' });
  const params = [...Object.values(L.PARAMS), links.alertParam({ watchId: 123456, chain: 'base', txHash: '0x' + 'ab'.repeat(32), logIndex: 1 })];
  for (const p of params) {
    const r = resolveStart({ startParam: p, registry: all, now: NOW });
    const webRoute = new URL(wa.webAppUrl(p)).hash;
    check(`bot param ${p}: valid on both ends, and the web_app URL opens the same route (${r?.path})`, L.validParam(p) && r && r.path !== '#/home' || p === 'home', `${J(r)} ${webRoute}`);
    check(`bot param ${p}: startapp and web_app agree`, r && webRoute === r.path, `${r?.path} vs ${webRoute}`);
  }
  check('every link the bot can build parses here; every home__a__ the app accepts, the bot may build', params.every((p) => parseStart(p)) && L.validParam('home__a__0123456789abcdef') && parseStart('home__a__0123456789abcdef'));
  check('the bot refuses forms only the app uses (local check refs, days, merchants): it never builds them', !L.validParam('home__c__deadbeef') && !L.validParam('home__d__20270110') && !L.validParam('home__m__api_merchant_dev'));
}

check('an Owner Console v2 pairing (lc2_ + 196) -> console, marked as a pairing', JSON.stringify(parseStart('lc2_' + 'A'.repeat(196))) === JSON.stringify({ id: 'console', sub: [], pairing: true }) && parseStart('lc2_' + 'A'.repeat(195)) === null);
check('console__pair opens the pairing (#/console/pair, Setup\'s last step); console__live-demo the live demo; console__pair__x the Console', J(parseStart('console__pair')) === J({ id: 'console', sub: ['pair'] }) && J(parseStart('console__live-demo')) === J({ id: 'console', sub: ['live-demo'] }) && J(parseStart('console__pair__x')) === J({ id: 'console', sub: [] }));
check('older links still open: console__approvals -> Console, game -> Break the Limit (#/play)', J(parseStart('console__approvals')) === J({ id: 'console', sub: [] }) && J(parseStart('game')) === J({ id: 'play', sub: [] }) && parseStart('game__x') === null);
check('the More tools open by startapp (policy, merchants, verify)', ['policy', 'merchants', 'verify'].every((id) => J(parseStart(id)) === J({ id, sub: [] })));
check('startapp=insights (the owner digest\'s "Open in app") opens #/insights', J(parseStart('insights')) === J({ id: 'insights', sub: [] }) && resolveStart({ startParam: 'insights' }).path === '#/insights' && parseStart('insights__x') === null);

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
