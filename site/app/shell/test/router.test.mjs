// Router and registry: odd hashes, Object.prototype names, launch parameters, aliases, nav kinds.
// Run: node site/app/shell/test/router.test.mjs
import { loadShell, reporter } from './_load.mjs';

const R = await loadShell('router');
const I = await loadShell('icons');
const G = await loadShell('registry');
const { check, done } = reporter('shell router + registry');
const mount = () => ({ unmount() {} });
const mod = (meta) => ({ meta: { title: meta.id, ...meta }, mount });
const reg = G.createRegistry([
  mod({ id: 'console', tab: true, order: 10 }), mod({ id: 'check', tab: true, order: 20 }), mod({ id: 'crew', tab: true, order: 30 }),
  mod({ id: 'play', tab: true, order: 40, keep: true }), mod({ id: 'more', tab: true, order: 50 }),
  mod({ id: 'burns', parent: 'more', order: 10 }), mod({ id: 'about', parent: 'more', order: 30 }), mod({ id: 'receipts', parent: 'more', order: 20 }),
]);
const aliases = new Map([['home', 'console'], ['game', 'play']]);
const P = (h) => R.parseRoute(h, reg, aliases);

// ---- the good ones -----------------------------------------------------------------------------------------------------
check('#/console is the console tab', P('#/console')?.id === 'console' && P('#/console').sub.length === 0 && P('#/console').path === '#/console');
check('#/crew/pass/abc keeps its sub path', JSON.stringify(P('#/crew/pass/abc')?.sub) === '["pass","abc"]' && P('#/crew/pass/abc').path === '#/crew/pass/abc');
check('no leading slash (#play, old links) and no hash sign both work', P('#play')?.id === 'play' && P('/play')?.id === 'play' && P('play')?.id === 'play');
check('trailing and doubled slashes are ignored', P('#/play/')?.path === '#/play' && P('#//crew//pass')?.path === '#/crew/pass');
check('aliases: #/home opens console, #/game opens play', P('#/home')?.id === 'console' && P('#/game')?.id === 'play');
check('Telegram launch params after the path are ignored (? and &)', P('#/play?tgWebAppData=x%3D1&tgWebAppVersion=8.0')?.path === '#/play' && P('#/crew&tgWebAppPlatform=ios')?.path === '#/crew');
check('percent-encoded segments decode', P('#/%63rew')?.id === 'crew');

// ---- the odd ones: never a screen, never a throw --------------------------------------------------------------------------
const odd = ['', '#', '#/', '#/constructor', '#/__proto__', '#/toString', '#/hasOwnProperty', '#/valueOf', '#/prototype', '#/nope', '#/Console',
  '#tgWebAppData=query_id%3Dx&tgWebAppVersion=8.0', '#tgWebAppVersion=8.0', '#/play%2F..', '#/%E0%A4%A', '#/../play', '#/./play', '#/<img src=x>',
  '#/crew/<script>', '#/crew/a b', `#/${'a'.repeat(65)}`, '#/console/' + 'x/'.repeat(300), '#javascript:alert(1)', '#/%00', '#/play\u0000', null, undefined, 42, {}];
let bad = [];
for (const h of odd) {
  let r;
  try { r = P(h); } catch (e) { bad.push(`${String(h).slice(0, 30)} threw ${e.message}`); continue; }
  const longOk = typeof h === 'string' && h.startsWith('#/console/x') && r?.id === 'console' && r.sub.length <= R.MAX_SUB;
  if (r !== null && !longOk) bad.push(`${String(h).slice(0, 30)} -> ${JSON.stringify(r)}`);
}
check(`${odd.length} odd hashes resolve to no screen (or a capped sub path) and never throw`, bad.length === 0, bad.join(' | '));
check('a sub segment that is not [A-Za-z0-9_-] rejects the whole route', P('#/crew/pa.ss') === null && P('#/crew/pa%2Fss') === null);
check('an over-long hash is cut at 512 characters before parsing', R.splitHash('#/' + 'a/'.repeat(400)) === null || R.splitHash('#/' + 'a/'.repeat(400)).length <= 256);
check('sub paths are capped at 6 segments', P('#/crew/1/2/3/4/5/6/7/8')?.sub.length === 6);

// ---- link arguments: a tail for a screen that asks for one, and ?key=value pairs ------------------------------------------
{
  const regT = G.createRegistry([...['console', 'crew', 'check'].map((id) => ({ meta: { id, title: id, tab: true }, mount() {} })),
    { meta: { id: 'policy', title: 'Policy', parent: 'console', tail: true }, mount() {} }]);
  const T = (h) => R.parseRoute(h, regT);
  const tok = 'p1.' + 'Ab9_-'.repeat(8);
  check('a tail opens a screen whose meta asks for it, outside the path', T(`#/policy/${tok}`)?.id === 'policy' && T(`#/policy/${tok}`).tail === tok && T(`#/policy/${tok}`).path === '#/policy');
  check('a tail survives Telegram launch params after it', T(`#/policy/${tok}&tgWebAppVersion=8.0`)?.tail === tok);
  check('a tail on a screen without meta.tail rejects the route', T(`#/crew/${tok}`) === null);
  check('an odd dotted segment is never a tail', T('#/policy/P1.abc') === null && T('#/policy/p1.abc.x') === null && T('#/policy/p1.') === null && T('#/policy/.abc') === null && T('#/policy/p1.e30')?.tail === 'p1.e30');
  const q = T('#/check?url=https%3A%2F%2Fshop.example%2Fpay&tgWebAppData=x%3D1&__proto__=1&a+b=2');
  check('a query reaches the route; Telegram params, odd keys and __proto__ are dropped', q?.id === 'check' && q.path === '#/check' && q.query.url === 'https://shop.example/pay' && Object.keys(q.query).join(',') === 'url' && Object.getPrototypeOf(q.query) === null && Object.isFrozen(q.query));
  check('a route without args has an empty tail and query', T('#/crew')?.tail === '' && Object.keys(T('#/crew').query).length === 0);
  check('the query keeps at most 8 keys and drops long values', Object.keys(T('#/check?' + Array.from({ length: 12 }, (_, i) => `k${i}=v`).join('&')).query).length === 8 && T('#/check?url=' + 'x'.repeat(2049)).query.url === undefined);
}

// ---- formatting and normalising ------------------------------------------------------------------------------------------
check('formatRoute builds #/id/sub', R.formatRoute('crew', ['pass']) === '#/crew/pass');
let threw = false; try { R.formatRoute('crew', ['../x']); } catch { threw = true; }
check('formatRoute refuses a segment the router would reject', threw);
check('normalizePath accepts #/, /, bare and array forms', R.normalizePath('#/a') === '#/a' && R.normalizePath('/a/b') === '#/a/b' && R.normalizePath('a') === '#/a' && R.normalizePath(['a', 'b']) === '#/a/b' && R.normalizePath('') === null && R.normalizePath(7) === null);

// ---- nav kinds -------------------------------------------------------------------------------------------------------------
const K = (a, b) => R.navKind(a && P(a), P(b), { tabOf: reg.tabOf, depth: reg.depth });
check('tab to tab is "tab"', K('#/console', '#/crew') === 'tab');
check('more to burns (deeper in the same tab) is "push", back up is "pop"', K('#/more', '#/burns') === 'push' && K('#/burns', '#/more') === 'pop');
check('burns to about (siblings) is "tab"', K('#/burns', '#/about') === 'tab');
check('crew to crew/pass is "push", and back is "pop"', K('#/crew', '#/crew/pass') === 'push' && K('#/crew/pass', '#/crew') === 'pop');
check('burns to console (another tab) is "tab"', K('#/burns', '#/console') === 'tab');
check('first screen is "tab", the same route is "none"', K(null, '#/play') === 'tab' && K('#/play', '#/play') === 'none');

// ---- registry -------------------------------------------------------------------------------------------------------------
check('tabs() is the five tabs in order', reg.tabs().map((s) => s.meta.id).join(',') === 'console,check,crew,play,more');
check('children(more) lists burns, receipts, about in order', reg.children('more').map((s) => s.meta.id).join(',') === 'burns,receipts,about');
check('tabOf: a tab is its own, a child is its parent\'s, unknown is null', reg.tabOf('play') === 'play' && reg.tabOf('burns') === 'more' && reg.tabOf('constructor') === null && reg.tabOf('nope') === null);
check('has/get never see Object.prototype', !reg.has('constructor') && !reg.has('__proto__') && !reg.has('toString') && reg.get('constructor') === null && reg.get(undefined) === null);
const refuse = (m) => { try { G.createRegistry([m]); return false; } catch { return true; } };
check('registry refuses ids Object.prototype has', refuse(mod({ id: 'constructor' })) && refuse(mod({ id: 'toString' })) && refuse(mod({ id: '__proto__' })) && refuse(mod({ id: 'valueOf' })));
check('registry refuses bad ids (case, length, characters)', refuse(mod({ id: 'Crew' })) && refuse(mod({ id: 'a'.repeat(33) })) && refuse(mod({ id: 'cr ew' })) && refuse(mod({ id: '1crew' })) && refuse(mod({ id: '' })));
check('registry refuses a module without mount() or meta', refuse({ meta: { id: 'x', title: 'X' } }) && refuse({ mount }) && refuse(null));
check('registry refuses unknown needs, a tab with a parent, a bad title', refuse(mod({ id: 'x', needs: ['root'] })) && refuse(mod({ id: 'x', tab: true, parent: 'more' })) && refuse({ meta: { id: 'x', title: '' }, mount }));
let dup = false; try { G.createRegistry([mod({ id: 'x' }), mod({ id: 'x' })]); } catch { dup = true; }
check('registry refuses a duplicate id', dup);
const m = reg.get('play').meta;
check('meta is frozen and normalised (keep, css default true, needs [])', Object.isFrozen(m) && m.keep === true && m.css === true && m.needs.length === 0 && reg.get('burns').meta.parent === 'more');

// ---- icons: a name, or path data ---------------------------------------------------------------------------------------
const withPaths = G.createRegistry([mod({ id: 'crew', tab: true, icon: 'shield', iconPaths: ['M12 3 5 6v5.5c0 4.3 3 7.9 7 9.5 4-1.6 7-5.2 7-9.5V6Z', 'm9 12 2 2 4-4'] })]);
check('meta.iconPaths (path data) is kept, frozen, next to the icon name', withPaths.get('crew').meta.iconPaths.length === 2 && Object.isFrozen(withPaths.get('crew').meta.iconPaths) && withPaths.get('crew').meta.icon === 'shield');
check('meta.iconPaths refuses markup, URLs and too many paths', refuse(mod({ id: 'x', iconPaths: ['M0 0"/><script>'] })) && refuse(mod({ id: 'x', iconPaths: ['url(#a)'] })) && refuse(mod({ id: 'x', iconPaths: Array(9).fill('M0 0') })) && refuse(mod({ id: 'x', iconPaths: 'M0 0' })) && refuse(mod({ id: 'x', iconPaths: [] })));
check('icon names: shield is known, an unknown name falls back to the dot', I.hasIcon('shield') && I.icon('nope') === I.ICONS.dot && I.icon('constructor') === I.ICONS.dot);

// ---- access gate --------------------------------------------------------------------------------------------------------
check('access: no needs is ok anywhere', G.access({ needs: [] }) === 'ok');
check('access: auth outside Telegram asks to open Telegram', G.access({ needs: ['auth'] }, { inTelegram: false }) === 'telegram');
check('access: auth inside Telegram without a session signs in first', G.access({ needs: ['auth'] }, { inTelegram: true, signedIn: false }) === 'auth');
check('access: auth inside Telegram with a session is ok', G.access({ needs: ['auth'] }, { inTelegram: true, signedIn: true }) === 'ok');
check('access: telegram-only needs no session', G.access({ needs: ['telegram'] }, { inTelegram: true }) === 'ok');

// ---- the real registry of the app --------------------------------------------------------------------------------------
import fs from 'node:fs';
import path from 'node:path';
import { appDir, loadApp } from './_load.mjs';
// the real modules, as main.js registers them (adapters included), not a parse of their source
const S = await loadApp('screens/index.js');
const metas = S.SCREENS.map((mod) => ({ id: mod.meta.id, meta: mod.meta, mod }));
const folders = fs.readdirSync(path.join(appDir, 'screens'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
check('app: every screen in screens/index.js lives in screens/<its id>/', metas.every((x) => folders.includes(x.id) && fs.existsSync(path.join(appDir, 'screens', x.id, 'index.js'))), metas.map((x) => x.id).join(','));
let appReg = null;
try { appReg = G.createRegistry(S.SCREENS); } catch (e) { appReg = null; console.log(String(e)); }
check('app: the real registry accepts every screen', Boolean(appReg));
appReg ||= G.createRegistry([]);
check('app: the default screen and every alias target are registered', appReg.has(S.DEFAULT_SCREEN) && [...S.ALIASES.values()].every((id) => appReg.has(id)));
{
  // the lazy tabs declare their meta up front: it must equal what the module itself registers (through asShellTab)
  const S2 = await import(new URL('../../screens/index.js', import.meta.url).href);
  const same = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
  for (const e of S2.LAZY) {
    const m = await e.load();
    const own = (e.adapt ? e.adapt(m) : m).meta;
    check(`app: the lazy ${e.meta.id} screen repeats ${e.meta.id}/index.js meta (adapted)`, same(e.meta, own), JSON.stringify(e.meta) + ' vs ' + JSON.stringify(own));
  }
  check('app: the lazy screens are the registered ones', S2.LAZY.every((e) => S2.SCREENS.find((x) => x.meta.id === e.meta.id)?.meta === e.meta));
}
check('app: the tab bar is Home, Console, Check, Crew, More (five tabs)', appReg.tabs().map((s) => s.meta.id).join(',') === 'home,console,check,crew,more', appReg.tabs().map((s) => s.meta.id).join(','));
check('app: Allowance Guard is not a tab: under Check, #/guard opens it', appReg.has('allowances') && !appReg.get('allowances').meta.tab && appReg.get('allowances').meta.parent === 'check' && S.ALIASES.get('guard') === 'allowances' && R.parseRoute('#/guard', appReg, S.ALIASES)?.id === 'allowances');
check('app: the island is Home\'s hero, not a tab: #/island/<lighthouse> opens under Home', appReg.has('island') && !appReg.get('island').meta.tab && appReg.get('island').meta.parent === 'home' && appReg.children('home').map((x) => x.meta.id).join() === 'island');
check('app: Home is the first screen; #/home is no longer an alias', S.DEFAULT_SCREEN === 'home' && !S.ALIASES.has('home') && S.ALIASES.get('game') === 'play');
check('app: More holds the tools (Insights, Policy, Policy Lab, x402 Market, Verify, Agent Passport, Setup, Health), Play (Daily Break, Break the Limit), Burns, Receipts, About, Settings', appReg.children('more').map((s) => s.meta.id).sort().join(',') === 'about,burns,daily,health,insights,lab,merchants,passport,play,policy,receipts,settings,setup,verify', appReg.children('more').map((s) => s.meta.id).join(','));
check('app: every screen with css !== false ships screens/<id>/<id>.css', metas.every((x) => x.meta.css === false || fs.existsSync(path.join(appDir, 'screens', x.id, `${x.id}.css`))));
check('app: every screen css is scoped under .scr-<id>', metas.filter((x) => x.meta.css !== false).every((x) => {
  const css = fs.readFileSync(path.join(appDir, 'screens', x.id, `${x.id}.css`), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/@keyframes[^{]+\{(?:[^{}]*\{[^}]*\})*[^}]*\}/g, '');
  const sels = [...css.matchAll(/(^|\})\s*([^{}@]+)\{/g)].map((s) => s[2].trim()).filter(Boolean);
  // split a selector list on top-level commas only (not inside :where(a, b) or :is(...))
  const parts = (sel) => { const out = []; let depth = 0, cur = ''; for (const c of sel) { if (c === '(') depth++; if (c === ')') depth--; if (c === ',' && !depth) { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out; };
  return sels.every((s) => parts(s).every((one) => one.trim().startsWith(`.scr-${x.id}`)));
}));
// screens/index.js asShellTab: a CONTRACT.md-only module (no tab, show(sub)) mapped onto the shell's lifecycle
{
  const seen = [];
  const plain = { meta: Object.freeze({ id: 'crew', title: 'Crew Pass', icon: 'shield', order: 40, needs: Object.freeze(['auth']) }),
    mount: (root, ctx) => { seen.push(['mount', ctx.sub]); return { show: (sub) => seen.push(['show', sub]), unmount: () => seen.push(['unmount']) }; } };
  check('asShellTab: keeps the title when none is given', S.asShellTab(plain).meta.title === 'Crew Pass');
  const t = S.asShellTab(plain, { order: 30, title: 'Crew' });
  check('asShellTab: makes it a tab, keeps its meta, sets the order and the short title', t.meta.tab === true && t.meta.title === 'Crew' && t.meta.icon === 'shield' && t.meta.order === 30 && t.meta.needs[0] === 'auth' && Object.isFrozen(t.meta));
  check('asShellTab: the adapted module registers', (() => { try { return G.createRegistry([t]).tabs().length === 1; } catch { return false; } })());
  const inst = t.mount({}, { sub: 'watch' });
  check('asShellTab: no bare show() (it would reset the first page), onRoute passes the sub', inst.show === undefined && typeof inst.onRoute === 'function');
  inst.onRoute({ id: 'crew', sub: ['alerts'], path: '#/crew/alerts' }); inst.onRoute({ id: 'crew', sub: [], path: '#/crew' }); inst.unmount();
  check('asShellTab: mount sees ctx.sub, onRoute calls show(sub), unmount passes through', JSON.stringify(seen) === JSON.stringify([['mount', 'watch'], ['show', 'alerts'], ['show', null], ['unmount']]), JSON.stringify(seen));
  const already = mod({ id: 'x', tab: true });
  check('asShellTab: a module that is already a tab or a child is used as it is', S.asShellTab(already) === already && S.asShellTab(mod({ id: 'y', parent: 'more' })).meta.parent === 'more');
  const fnStyle = S.asShellTab({ meta: { id: 'z', title: 'Z' }, mount: () => () => seen.push(['fn-unmount']) });
  fnStyle.mount({}, {}).unmount();
  check('asShellTab: a mount that returns a function still unmounts', seen[seen.length - 1][0] === 'fn-unmount');
}
done();
