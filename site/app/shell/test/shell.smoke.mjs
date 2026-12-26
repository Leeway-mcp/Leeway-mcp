// Mini App shell in headless Chromium (Node 22+, no npm package): the tab bar, routing and odd hashes at run time, the
// screen lifecycle, Back (in-page and Telegram's), sheets, toasts, the main button (Telegram's and the in-page one),
// sign-in through a fake /app-api (initData to /app-api/auth only, Bearer after), the gate states, the styleguide,
// first paint, and no request off the page's origin outside Telegram.
// Run: LEEWAY_CHROME=<chrome or chrome-headless-shell> node site/app/shell/test/shell.smoke.mjs [--shots <dir>] [--dist <dir>]
// --dist <dir>: serve that dist copy of site/ (node scripts/site-dist.mjs --out <dir>) instead of site/: the dev pages
// are not there, so the styleguide part is skipped; it also checks that ?demo=1 is the plain app there and that a
// test file is not served.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, launchChrome, openPage, pageErrors, fakeTelegram, sleep } from './_browser.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const distAt = process.argv.indexOf('--dist');
const dist = distAt > 0 ? path.resolve(process.argv[distAt + 1]) : null;
const siteDir = dist || path.resolve(here, '../../..');
if (dist && !fs.existsSync(path.join(dist, 'app', 'index.html'))) { console.error(`--dist: no app/index.html in ${dist}`); process.exit(2); }
const chrome = process.env.LEEWAY_CHROME;
const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;
if (!chrome || !fs.existsSync(chrome)) { console.error('set LEEWAY_CHROME to a Chromium/Chrome binary'); process.exit(2); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };
const burnsDoc = JSON.parse(fs.readFileSync(path.join(siteDir, 'token', 'burns.json'), 'utf8'));

// a fake Mini App API: /auth answers a token for the fake initData, /crew/me needs it
let authMode = 'ok';
const srv = await startServer(siteDir, {
  api: ({ method, path: p, headers, body }) => {
    if (p === '/app-api/auth') {
      if (method !== 'POST') return { status: 405, json: { error: { code: 'method', message: 'POST only' } } };
      if (authMode === 'refuse') return { status: 401, json: { error: { code: 'bad_init_data', message: 'hash mismatch' } } };
      const ok = JSON.parse(body || '{}').initData === 'query_id=x&user=%7B%7D&hash=y';
      return ok ? { status: 200, json: { token: 'fake-session-1', expiresIn: 3600 } } : { status: 401, json: { error: { code: 'bad_init_data', message: 'no' } } };
    }
    if (headers.authorization !== 'Bearer fake-session-1') return { status: 401, json: { error: { code: 'no_session', message: 'sign in' } } };
    if (p === '/app-api/crew/me') return { status: 200, json: { pass: null } };
    // Home, the first screen, reads its feed: every private section off
    if (p === '/app-api/home') return { status: 200, json: { ok: true, v: 1, now: Date.now(), crew: { state: 'off' }, alerts: { state: 'off' }, console: { state: 'off' }, daily: { state: 'off' } } };
    // the crew service mounts the live demo routes always; without CREW_DEMO_AGENT_* its health says on:false
    if (p === '/app-api/demo/health') return { status: 200, json: { ok: true, on: false } };
    return { status: 404, json: { error: { code: 'not_found', message: 'no route' } } };
  },
});
const { origin } = srv;
const browser = await launchChrome(chrome);
const foreign = (p) => p.requests.filter((u) => !u.startsWith(origin) && !u.startsWith('data:'));
const SCREEN = 'document.body.dataset.screen';
const TAB = 'document.body.dataset.tab';
const tap = (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.click(); return true; })()`;
// a test-only screen that needs a Telegram session, registered from the page
const GATED = `window.__app.registry.has('gated') || window.__app.registry.add({ meta: { id: 'gated', title: 'Gated', needs: ['auth'], parent: 'more', css: false },
  mount(root, ctx) { const p = document.createElement('p'); p.className = 'gated-ok'; ctx.api('crew/me').then((j) => { p.textContent = 'pass:' + JSON.stringify(j.pass); }, (e) => { p.textContent = 'err:' + e.code; }); root.append(p); return { unmount() { window.__gatedGone = true; } }; } }), true`;

// ======================================================================================================================
// 1. phone, plain browser
{
  const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: false, shots });
  await p.go(`${origin}/app/?intro=1`);
  check('browser: ?intro=1 shows the intro', await p.until('!document.querySelector("#intro").hidden && Boolean(document.querySelector(".intro__tap"))'));
  await sleep(2300); await p.shot('phone-00-intro', 0);
  await p.ev('document.querySelector("#intro").click()');
  check('browser: the intro hands over to Home (#/home)', await p.until(`document.querySelector("#intro").hidden && ${SCREEN} === "home" && location.hash === "#/home"`, 4000));
  const paint = await p.ev('(performance.getEntriesByName("first-contentful-paint")[0] || {}).startTime || 0');
  check('browser: first contentful paint under 1.5 s on a local server', paint > 0 && paint < 1500, String(paint));
  const tabs = await p.ev('[...document.querySelectorAll(".lw-tab")].map((b) => b.dataset.tab + ":" + b.textContent.trim())');
  check('tabs: Home, Console, Check, Crew, More (five, in that order)', tabs.join(',') === 'home:Home,console:Console,check:Check,crew:Crew,more:More', tabs.join(','));
  check('tabs: Home is lit', (await p.ev('document.querySelector(".lw-tab[aria-selected=true]").dataset.tab')) === 'home');
  await sleep(900); await p.shot('phone-01-home', 300);
  for (const [id, n] of [['check', '02'], ['crew', '03']]) {
    await p.ev(tap(`.lw-tab[data-tab=${id}]`));
    // a placeholder shows its "coming" badge and loads its CSS; a real screen that needs a session (the Crew Pass
    // screen once feat/miniapp-crew lands) shows the Telegram gate in a browser instead
    const gated = `Boolean(document.querySelector(".screen[data-screen=${id}] .lw-empty"))`;
    check(`tabs: ${id} opens (a "coming" state with its own CSS, or its Telegram gate), nothing else on stage`, await p.until(`${SCREEN} === "${id}" && location.hash === "#/${id}" && (Boolean(document.querySelector(".scr-${id} .lw-badge")) || ${gated}) && document.querySelectorAll(".screen:not([hidden])").length === 1`, 4000)
      && (await p.ev(`${gated} || [...document.styleSheets].some((s) => (s.href || '').endsWith('screens/${id}/${id}.css'))`)));
    await sleep(900); await p.shot(`phone-${n}-${id}`, 300);
  }
  check('lifecycle: a screen that is not kept is unmounted when left (Home, Check gone)', await p.until('!document.querySelector(".scr-home") && !document.querySelector(".scr-check")'));

  // Play (More > Play) is kept: a move survives a tab switch
  await p.ev('location.hash = "#/play"');
  await p.until('[...document.querySelectorAll(".screen[data-screen=play] .move")].some((b) => !b.disabled)');
  await p.ev('document.querySelector(".screen[data-screen=play] .move").click()');
  await p.until('document.querySelectorAll(".rcpt").length === 1 && [...document.querySelectorAll(".screen[data-screen=play] .move")].every((b) => !b.disabled)', 8000);
  await p.ev(tap('.lw-tab[data-tab=crew]')); await p.until(`${SCREEN} === "crew"`);
  await p.ev('location.hash = "#/play"'); await p.until(`${SCREEN} === "play"`);
  check('lifecycle: Play is kept, the run survives a tab switch (1 receipt, move 2 of 10)', await p.until('document.querySelectorAll(".rcpt").length === 1 && document.querySelector("[data-move]").textContent === "Move 2 of 10"'));
  check('Play lives under More: the More tab is lit', (await p.ev(TAB)) === 'more');
  await sleep(600); await p.shot('phone-04-play', 300);

  // More and its children: push, back, the tab stays lit
  await p.ev(tap('.lw-tab[data-tab=more]'));
  check('More lists Setup, Health, Burns (with the live count), What is Leeway; no "Coming" Receipts row', await p.until(`document.querySelector(".scr-more__v")?.textContent === "${burnsDoc.count} burns"`) && (await p.ev('[...document.querySelectorAll(".scr-more .lw-row__t")].map((e) => e.textContent).filter((t) => ["Setup", "Health", "Burns", "Receipts", "What is Leeway"].includes(t)).join(",")')) === 'Setup,Health,Burns,What is Leeway' && !(await p.ev('!!document.querySelector(\'.scr-more [data-nav="#/receipts"]\')')));
  await sleep(700); await p.shot('phone-05-more', 300);
  await p.ev(tap('[data-nav="#/health"]'));
  check('push: More > Health, the More tab stays lit, an in-page back arrow shows', await p.until(`${SCREEN} === "health" && ${TAB} === "more"`) && (await p.until('getComputedStyle(document.querySelector(".scr-health .lw-head__back")).display !== "none"')));
  await sleep(900); await p.shot('phone-06-health', 300);
  check('Health prints no stray "null"', !(await p.ev('/(^|\\s)null(\\s|$)/.test(document.querySelector(".scr-health").innerText)')));
  // Policy Lab's first view (no draft yet) and Insights' first view: no stray "null" either (review 18ba F4)
  for (const [id, cls] of [['lab', 'scr-lab'], ['insights', 'scr-insights']]) {
    await p.ev(`location.hash = "#/${id}"`);
    await p.until(`${SCREEN} === "${id}" && (document.querySelector(".${cls}")?.innerText || "").length > 80`, 8000);
    const txt = await p.ev(`document.querySelector(".${cls}")?.innerText || ""`);
    check(`${id === 'lab' ? 'Policy Lab' : 'Insights'} (first view) prints no stray "null"`, txt.length > 80 && !/(^|\s)null(\s|$)/.test(txt), txt.slice(0, 160));
  }
  await p.ev('location.hash = "#/health"'); await p.until(`${SCREEN} === "health"`);
  await p.ev(tap('.scr-health [data-nav-back]'));
  check('back: the in-page arrow returns to More', await p.until(`${SCREEN} === "more" && location.hash === "#/more"`));
  await p.ev(tap('[data-nav="#/burns"]'));
  await p.until(`${SCREEN} === "burns"`);
  await p.ev(tap('.lw-tab[data-tab=more]'));
  check('the lit tab again, from a child screen, goes back to the tab root', await p.until(`${SCREEN} === "more"`));
  await p.ev(tap('[data-nav="#/about"]')); await p.until(`${SCREEN} === "about"`);
  await p.ev('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
  check('Escape is Back on a child screen', await p.until(`${SCREEN} === "more"`));

  // hash changes at run time: an unknown path opens Home (review 18ba F12), launch parameters do nothing, aliases work
  const oddMiss = [];
  let oddToast = true;
  for (const [h, want] of [['#/constructor', 'home'], ['#/__proto__', 'home'], ['#/toString', 'home'], ['#/nope', 'home'], ['#/crew/<x>', 'crew']]) {
    await p.ev('location.hash = "#/more"'); await p.until(`${SCREEN} === "more"`);
    await p.ev(`location.hash = ${JSON.stringify(h)}`);
    if (!(await p.until(`${SCREEN} === ${JSON.stringify(want)} && location.hash === "#/${want}"`, 4000))) oddMiss.push(`${h} -> ${await p.ev(SCREEN)} ${await p.ev('location.hash')}`);
    if (want === 'home' && !(await p.until('/not in the app/.test([...document.querySelectorAll(".lw-toast")].map((t) => t.textContent).join(" "))', 2000))) oddToast = false;
  }
  check('run-time unknown paths open Home with a word; a known screen with an odd sub path opens that screen; nothing throws (review 18ba F12)', oddMiss.length === 0 && oddToast && (await pageErrors(p)).length === 0, [...oddMiss, oddToast ? '' : 'no toast', ...(await pageErrors(p))].join(' | '));
  await p.ev('location.hash = "#/more"'); await p.until(`${SCREEN} === "more"`);
  await p.ev('location.hash = "#tgWebAppData=x"'); await sleep(300);
  check('a launch-parameter hash (#tgWebAppData=...) is not a path: More stays', (await p.ev(SCREEN)) === 'more');
  await p.ev('location.hash = "#/home"');
  check('#/home is the Home tab (no longer an alias of Console)', await p.until(`${SCREEN} === "home" && location.hash === "#/home"`));
  check('nav(): an unregistered path returns false', (await p.ev('window.__app.nav("#/constructor")')) === false && (await p.ev('window.__app.nav("crew")')) === true && (await p.until(`${SCREEN} === "crew"`)));

  // sheet, toast, main button stand-in
  await p.ev('window.__s = window.__app.shell.sheet({ title: "A sheet", body: document.createTextNode("Body") }); true');
  check('sheet: opens over the app with a dialog role', await p.until('Boolean(document.querySelector(".lw-sheet [role=dialog]"))'));
  await sleep(700); await p.shot('phone-07-sheet', 300);
  await p.ev('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
  check('sheet: Escape closes it, the screen stays', await p.until('!document.querySelector(".lw-sheet")') && (await p.ev(SCREEN)) === 'crew');
  await p.ev('window.__m = window.__app.tg.forScreen("crew").mainButton({ text: "Link my pass", onClick: () => { window.__mainClicked = true; } }); true');
  check('main button outside Telegram: the in-page gold bar shows the label and calls back', await p.until('!document.querySelector("#mainbtn").hidden && document.querySelector(".lw-mainbtn").textContent === "Link my pass"') && (await p.ev('document.querySelector(".lw-mainbtn").click(), window.__mainClicked === true')));
  await p.ev('window.__app.shell.toast("Copied", { kind: "ok" })');
  await sleep(500); await p.shot('phone-08-mainbutton-toast', 200);
  await p.ev('window.__app.tg.forScreen("crew").mainButton({ show: false })');

  // a screen that needs a Telegram session, in a browser: the gate, and no API call
  await p.ev(GATED);
  await p.ev('window.__app.nav("#/gated")');
  check('gate: a screen with needs [auth] asks to open Telegram, and is not mounted', await p.until('document.querySelector(".scr-gated .lw-empty__t")?.textContent === "Open it in Telegram"') && !(await p.ev('Boolean(document.querySelector(".gated-ok"))')));
  check('gate: no request to /app-api from a browser', srv.log.length === 0, JSON.stringify(srv.log));
  await sleep(600); await p.shot('phone-09-gate-telegram', 300);
  check('browser: no error, no CSP violation over the session', (await pageErrors(p)).length === 0, (await pageErrors(p)).join(' | '));
  check('browser: every request stayed on the page\'s own origin', foreign(p).length === 0, foreign(p).join(', '));
  check('browser: the session cannot sign in without Telegram (no_telegram, no request)', (await p.ev('window.__app.session.api("crew/me").then(() => "ok", (e) => e.code)')) === 'no_telegram' && srv.log.length === 0);
  await p.close();
}

// 2. inside a fake Telegram 8.0: native back and main buttons, sign-in, gate states
{
  const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, extraScript: fakeTelegram(), shots });
  await p.go(`${origin}/app/#/more`);
  check('telegram: opens on the linked tab (#/more), no intro', await p.until(`${SCREEN} === "more"`) && (await p.ev('document.querySelector("#intro").hidden')));
  check('telegram: no back button on a tab root', (await p.ev('window.Telegram.WebApp.BackButton.visible')) === false);
  await p.until('Boolean(document.querySelector("[data-nav=\'#/about\']"))');
  await p.ev(tap('[data-nav="#/health"]'));
  check('telegram: a child screen shows Telegram\'s back button and hides the in-page one', await p.until('window.Telegram.WebApp.BackButton.visible === true') && (await p.until('getComputedStyle(document.querySelector(".scr-health .lw-head__back")).display === "none"')));
  await p.shot('phone-10-telegram-health', 300);
  await p.ev('window.Telegram.WebApp.BackButton.click()');
  check('telegram: Back returns to More and the back button hides', await p.until(`${SCREEN} === "more"`) && (await p.until('window.Telegram.WebApp.BackButton.visible === false')));
  await p.ev('window.__app.shell.sheet({ title: "Sheet" }); true');
  check('telegram: an open sheet takes the back button', await p.until('window.Telegram.WebApp.BackButton.visible === true'));
  await p.ev('window.Telegram.WebApp.BackButton.click()');
  check('telegram: Back closes the sheet first, the screen stays, the button hides again', await p.until('!document.querySelector(".lw-sheet")') && (await p.ev(SCREEN)) === 'more' && (await p.until('window.Telegram.WebApp.BackButton.visible === false')));
  await p.ev('window.__app.tg.forScreen("more").mainButton({ text: "Approve", onClick: () => { window.__nativeMain = true; } }); true');
  check('telegram: mainButton uses Telegram\'s MainButton (gold), not the in-page bar', (await p.ev('window.Telegram.WebApp.MainButton.visible')) === true && (await p.ev('window.Telegram.WebApp.calls.some((c) => c[0] === "main.setParams" && c[1].text === "Approve" && c[1].color === "#e7b94f")')) && (await p.ev('document.querySelector("#mainbtn").hidden')));
  await p.ev('window.Telegram.WebApp.MainButton.click()');
  check('telegram: the MainButton calls the screen back', await p.ev('window.__nativeMain === true'));
  await p.ev('window.__app.tg.forScreen("more").release()');
  check('telegram: releasing the screen hides the MainButton', (await p.ev('window.Telegram.WebApp.MainButton.visible')) === false);
  const theme = await p.ev('JSON.stringify(window.__app.tg.theme)');
  check('telegram: theme params pass only #rrggbb values (a javascript: colour is dropped)', !theme.includes('javascript') && theme.includes('#ffffff'), theme);

  // sign-in through the fake API
  srv.log.length = 0;
  await p.ev(GATED);
  await p.ev('window.__app.nav("#/gated")');
  check('telegram: a needs [auth] screen signs in, then mounts and calls the API with the token', await p.until('document.querySelector(".gated-ok")?.textContent === "pass:null"', 6000), await p.ev('document.querySelector(".scr-gated")?.textContent'));
  const auth = srv.log.filter((r) => r.path === '/app-api/auth'), other = srv.log.filter((r) => r.path !== '/app-api/auth');
  check('telegram: initData went to POST /app-api/auth only, once', auth.length === 1 && auth[0].method === 'POST' && JSON.parse(auth[0].body).initData === 'query_id=x&user=%7B%7D&hash=y' && other.every((r) => !r.body.includes('hash=y') && !r.path.includes('hash')), JSON.stringify(srv.log));
  check('telegram: the API call carried Authorization: Bearer <token>', other.length >= 1 && other.every((r) => r.auth === 'Bearer fake-session-1'), JSON.stringify(other));
  await p.ev('window.Telegram.WebApp.BackButton.click()');
  check('telegram: leaving the screen unmounts it', await p.until('window.__gatedGone === true && !document.querySelector(".scr-gated")'));
  await p.close();
}
{
  // sign-in refused by the server
  authMode = 'refuse';
  const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, extraScript: fakeTelegram(), shots });
  await p.go(`${origin}/app/#/more`);
  await p.until(`${SCREEN} === "more"`);
  await p.ev(GATED);
  await p.ev('window.__app.nav("#/gated")');
  check('telegram, sign-in refused: a clear state with Try again, the screen is not mounted', await p.until('document.querySelector(".scr-gated .lw-empty__t")?.textContent === "Sign-in did not work"', 6000) && !(await p.ev('Boolean(document.querySelector(".gated-ok"))')));
  await sleep(500); await p.shot('phone-11-gate-auth-failed', 300);
  authMode = 'ok';
  await p.ev(tap('.scr-gated .lw-btn'));
  check('telegram, sign-in back: Try again mounts the screen', await p.until('document.querySelector(".gated-ok")?.textContent === "pass:null"', 6000));
  check('telegram: no error, no CSP violation', (await pageErrors(p)).filter((e) => !/401/.test(e)).length === 0, (await pageErrors(p)).join(' | '));
  await p.close();
}

// 2b. Crew scrolls inside the app like every screen (the shell's .screen is the scroll container; a screen root with its
// own position took that away): the Crew Pass segment's last block (Free vs Crew) is reachable above the tab bar
for (const [w, hh] of [[390, 844], [360, 740]]) {
  const p = await openPage(browser, { width: w, height: hh, mobile: true, scale: 2, extraScript: fakeTelegram() });
  await p.go(`${origin}/app/#/crew`);
  await p.until('Boolean(document.querySelector(".scr-crew .cw-seg__btn[data-sub=pass]"))', 8000);
  await p.ev(tap('.scr-crew .cw-seg__btn[data-sub=pass]'));
  await p.until('Boolean(document.querySelector(".scr-crew .cw-body")?.lastElementChild) && /Free vs Crew/.test(document.querySelector(".scr-crew .cw-body").textContent)', 6000);
  await sleep(500);
  const r = JSON.parse(await p.ev(`(async () => {
    const scr = document.querySelector('.screen.scr-crew'); const tabs = document.querySelector('.lw-tabs');
    const before = scr.scrollTop; scr.scrollTop = scr.scrollHeight; await new Promise((ok) => setTimeout(ok, 300));
    const last = document.querySelector('.scr-crew .cw-body').lastElementChild;
    return JSON.stringify({ pos: getComputedStyle(scr).position, overflow: scr.scrollHeight > scr.clientHeight, scrolled: scr.scrollTop > before, bottom: Math.round(last.getBoundingClientRect().bottom), tabsTop: Math.round(tabs.getBoundingClientRect().top), vh: innerHeight });
  })()`));
  check(`crew scrolls at ${w}x${hh}: the screen is the scroll container and the Pass segment's last block ends above the tab bar`, r.pos === 'absolute' && r.overflow && r.scrolled && r.bottom <= r.tabsTop, JSON.stringify(r));
  await p.close();
}

// 3. deep links: startapp parameters and full loads of odd hashes
{
  const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 2, extraScript: fakeTelegram().replace("start_param: ''", "start_param: 'crew'") });
  await p.go(`${origin}/app/`);
  check('startapp=crew opens Crew', await p.until(`${SCREEN} === "crew"`));
  await p.close();
  const q = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 2, extraScript: fakeTelegram().replace("start_param: ''", "start_param: 'game'") });
  await q.go(`${origin}/app/`);
  check('startapp=game (the old link) opens Play', await q.until(`${SCREEN} === "play"`));
  await q.close();
  const r = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 2, extraScript: fakeTelegram().replace("start_param: ''", "start_param: 'constructor'") });
  await r.go(`${origin}/app/`);
  check('startapp=constructor opens the default screen (Home), nothing throws', await r.until(`${SCREEN} === "home" || !document.querySelector("#intro").hidden`) && (await pageErrors(r)).length === 0);
  await r.close();
}

// 4. desktop and the styleguide
{
  const p = await openPage(browser, { width: 1280, height: 800, mobile: false, scale: 1, reducedMotion: false, shots });
  await p.go(`${origin}/app/#/console`);
  check('desktop: Console in the centred 460px column', await p.until(`${SCREEN} === "console"`) && (await p.ev('document.querySelector(".app").getBoundingClientRect().width')) <= 460);
  await sleep(1300); await p.shot('desktop-01-console', 0);
  await p.ev('location.hash = "#/crew"'); await sleep(1300); await p.shot('desktop-02-crew', 0);
  await p.ev('location.hash = "#/more"'); await sleep(1300); await p.shot('desktop-03-more', 0);
  check('desktop: no error, no CSP violation', (await pageErrors(p)).length === 0, (await pageErrors(p)).join(' | '));
  // ds amount(): whole amounts (decimals 0) have no cents part and no stray "null"; the rest keep their cents
  const amt = await p.ev(`import('/app/ds/ui.js').then((m) => [m.amount(1234.4, { decimals: 0 }).textContent, m.amount(12.5).textContent, m.amount(-3, { decimals: 0 }).textContent, m.amount(NaN).textContent].join('|'))`);
  check('ds amount: "$1,234" with decimals 0 (no "null"), "$12.50", "−$3", "—"', amt === '$1,234|$12.50|−$3|—', amt);
  if (dist) { await p.close(); } else {
  await p.go(`${origin}/app/dev/styleguide.html`);
  check('styleguide: renders every section', await p.until('document.querySelectorAll(".sg-sec").length >= 11'), String(await p.ev('document.querySelectorAll(".sg-sec").length')));
  await p.ev(tap('.sg-sec#feedback .lw-btn.is-primary'));
  check('styleguide: the sheet opens', await p.until('Boolean(document.querySelector(".lw-sheet"))'));
  await sleep(700); await p.shot('desktop-04-styleguide-sheet', 0);
  await p.ev('document.querySelector(".lw-sheet__scrim").click()');
  await p.until('!document.querySelector(".lw-sheet")');
  await p.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 4600, deviceScaleFactor: 1, mobile: false });
  await sleep(600); await p.shot('desktop-05-styleguide-full', 0);
  check('styleguide: no error, no CSP violation, own origin only', (await pageErrors(p)).length === 0 && foreign(p).length === 0, [...(await pageErrors(p)), ...foreign(p)].join(' | '));
  await p.close();
  const m = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, shots });
  await m.go(`${origin}/app/dev/styleguide.html`);
  await m.until('document.querySelectorAll(".sg-sec").length >= 11');
  await m.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 2400, deviceScaleFactor: 2, mobile: true });
  await sleep(500); await m.shot('phone-12-styleguide', 0);
  await m.close();
  }
}

// 5. the dist copy: ?demo=1 is the plain app (its fixtures are not served), tests and dev pages are not there
if (dist) {
  const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 2, shots });
  await p.go(`${origin}/app/?demo=1#/home`);
  check('dist: ?demo=1 on loopback opens the plain app (no Demo tag), Home or the intro', await p.until(`!document.querySelector('.lw-demo-tag') && (${SCREEN} === "home" || !document.querySelector("#intro").hidden)`, 6000));
  await p.ev('document.querySelector("#intro") && !document.querySelector("#intro").hidden && document.querySelector("#intro").click()');
  check('dist: ?demo=1 Home shows its normal signed-out cards', await p.until(`${SCREEN} === "home" && /Open in Telegram/.test(document.querySelector('.scr-home')?.textContent || '')`, 6000));
  await p.ev('location.hash = "#/crew"'); await sleep(900);
  await p.ev('location.hash = "#/check"'); await sleep(900);
  check('dist: ?demo=1 asks for no test fixture and logs no error', !p.requests.some((u) => /\/(?:test|dev)\//.test(u)) && (await pageErrors(p)).length === 0, [...p.requests.filter((u) => /\/(?:test|dev)\//.test(u)), ...(await pageErrors(p))].join(' | '));
  await p.shot('dist-01-demo-is-plain', 0);
  await p.close();
  const st = async (u) => (await fetch(`${origin}${u}`)).status;
  check('dist: test files, dev pages and build inputs are not served', (await st('/app/core/test/sound.test.mjs')) === 404 && (await st('/app/dev/styleguide.html')) === 404 && (await st('/app/core/sound/dev/index.html')) === 404 && (await st('/app/engine/build.mjs')) === 404 && (await st('/app/index.html')) === 200);
}

await browser.close(); srv.close();
console.log(`\nshell smoke: ${passed} passed, ${failed} failed${shots ? ` · screenshots in ${shots}` : ''}`);
process.exitCode = failed ? 1 : 0;
setTimeout(() => process.exit(process.exitCode), 200);
