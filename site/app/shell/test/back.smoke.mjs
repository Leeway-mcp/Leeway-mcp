// Back everywhere (review 18ba F3), in the real shell in headless Chromium at 390x844.
// Outside Telegram:
//   - every screen that is not a tab root shows a Back control on screen (its own arrow or the shell's .lw-shellback), at
//     least 44x44 px; tapped at its centre it goes back to where the screen lives;
//   - the Console's own pages (a request, Budgets, Ledger, History, This phone) in the sample show the shell's Back, and it
//     returns to the inbox;
//   - the browser's Back steps back inside the app (a child screen, then a Console page) instead of leaving it;
//   - tapping the lit tab again returns to that tab's root (a child screen, a Console page).
// Inside Telegram (a fake WebApp): Telegram's BackButton is used and no in-screen Back is drawn (no duplicate control).
// Run: LEEWAY_CHROME=<chrome> node site/app/shell/test/back.smoke.mjs [--shots <dir>] [--dist <dir>]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, launchChrome, openPage, pageErrors, fakeTelegram, sleep, HIT } from './_browser.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const distAt = process.argv.indexOf('--dist');
const dist = distAt > 0 ? path.resolve(process.argv[distAt + 1]) : null;
const siteDir = dist || path.resolve(here, '../../..');
const chrome = process.env.LEEWAY_CHROME;
const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;
if (!chrome || !fs.existsSync(chrome)) { console.error('set LEEWAY_CHROME to a Chromium/Chrome binary'); process.exit(2); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };

const srv = await startServer(siteDir, {
  api: ({ path: p }) => (p === '/app-api/auth' ? { status: 200, json: { token: 'fake-session-1', expiresIn: 3600 } }
    : p === '/app-api/home' ? { status: 200, json: { ok: true, v: 1, now: Date.now(), crew: { state: 'off' }, alerts: { state: 'off' }, console: { state: 'ok', paired: 0 }, daily: { state: 'off' } } }
    // the crew service mounts the live demo routes always; without CREW_DEMO_AGENT_* its health says on:false
    : p === '/app-api/demo/health' ? { status: 200, json: { ok: true, on: false } }
      : { status: 404, json: { error: { code: 'not_found', message: 'no route' } } }),
});
const browser = await launchChrome(chrome);
const SCREEN = 'document.body.dataset.screen';

/** The Back control on screen for the visible screen: its own arrow, else the shell's; box and hit test at its centre. */
const BACK = `(() => {
  const vis = (e) => { const r = e.getClientRects(); if (!r.length) return false; const cs = getComputedStyle(e); return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05; };
  const scr = document.querySelector('.screen:not([hidden])[data-screen="' + document.body.dataset.screen + '"]');
  const own = scr ? [...scr.querySelectorAll('[data-nav-back], .back, .xp-back:not(.is-native)')].filter(vis) : [];
  const sb = document.querySelector('.lw-shellback');
  const e = own[0] || (sb && vis(sb) ? sb : null);
  if (!e) return null;
  const r = e.getBoundingClientRect();
  // the hit area: a ::before that pads a small arrow counts (F13), so measure the larger of the box and its ::before
  const b = getComputedStyle(e, '::before');
  const bw = b.content && b.content !== 'none' && b.position === 'absolute' ? parseFloat(b.width) || 0 : 0, bh = b.content && b.content !== 'none' && b.position === 'absolute' ? parseFloat(b.height) || 0 : 0;
  const x = r.left + r.width / 2, y = r.top + r.height / 2, at = document.elementFromPoint(x, y);
  return { kind: own[0] ? 'own' : 'shell', w: Math.max(r.width, bw), h: Math.max(r.height, bh), x, y, ok: !!at && (at === e || e.contains(at)), at: at ? String(at.className?.baseVal ?? at.className) || at.tagName : 'none' };
})()`;

async function browserRun() {
  const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 2, shots, extraScript: 'try { localStorage.setItem("lw:intro-seen", "1"); } catch {}' });
  const press = async (x, y) => { await p.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }); await p.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }); };
  await p.go(`${srv.origin}/app/#/more`);
  await p.until(`${SCREEN} === "more"`, 8000);
  const kids = await p.ev('window.__app.registry.list().filter((s) => !s.meta.tab).map((s) => [s.meta.id, window.__app.registry.tabOf(s.meta.id)])');
  const missing = [], small = [], wrong = [];
  for (const [id, tab] of kids) {
    await p.ev(`window.__app.nav("#/${tab}")`); await p.until(`${SCREEN} === "${tab}"`, 6000); await sleep(250);
    await p.ev(`window.__app.nav("#/${id}")`);
    if (!(await p.until(`${SCREEN} === "${id}"`, 6000))) { missing.push(`${id}: did not open`); continue; }
    await p.until(`(${BACK}) !== null`, 6000); await sleep(450);
    const b = await p.ev(BACK);
    if (!b) { missing.push(id); await p.shot(`back-missing-${id}`); continue; }
    if (b.w < 44 || b.h < 44) small.push(`${id} ${b.kind} ${Math.round(b.w)}x${Math.round(b.h)}`);
    if (!b.ok) { wrong.push(`${id}: ${b.at} over it`); continue; }
    await press(b.x, b.y);
    if (!(await p.until(`${SCREEN} === "${tab}"`, 4000))) wrong.push(`${id}: Back went to ${await p.ev(SCREEN)}, not ${tab}`);
  }
  check(`browser: every screen that is not a tab (${kids.length}) shows a Back on screen`, missing.length === 0, missing.join(', '));
  check('browser: every Back takes taps over at least 44x44 px (review 18ba F13)', small.length === 0, small.join(', '));
  check('browser: each Back, tapped at its centre, returns to the screen\'s tab', wrong.length === 0, wrong.join(' | '));

  // review 18ba F13: the small controls the review measured take taps over 44 x 44 px, and nothing (the tab bar) covers them
  const small13 = [];
  for (const [label, route, sel] of [['island lighthouse label', '#/home', '.scr-home .isl-pin'], ['Settings "Set up Leeway"', '#/settings', '.scr-settings__setup'],
    ['Policy Builder "Back to Leeway\u2019s defaults"', '#/policy', '.scr-policy .pb-link[data-act=defaults]'], ['Daily Break "next in"', '#/daily', '.scr-daily .dy-next'],
    ['Console sample "Exit"', '#/console/demo', '.scr-console .cn-demo .cn-link']]) {
    await p.ev(`window.__app.nav(${JSON.stringify(route)})`);
    await p.until(`!!document.querySelector(${JSON.stringify(sel)})?.getClientRects().length`, 8000); await sleep(500);
    const r = await p.ev(HIT(sel));
    if (!r?.ok) small13.push(`${label}: ${JSON.stringify(r)}`);
  }
  check('F13: island label, "Set up Leeway", "Back to Leeway\u2019s defaults", "next in", Console sample Exit: 44x44 px tap areas, not covered', small13.length === 0, small13.join(' | '));
  if (await p.ev('!!document.querySelector(".scr-console .cn-demo")')) await p.ev('document.querySelector(".scr-console .cn-demo .cn-link").click()');
  await sleep(600);

  // the browser's Back stays in the app: More > Health, then Back
  await p.ev('window.__app.nav("#/more")'); await p.until(`${SCREEN} === "more"`);
  await sleep(300);
  await p.ev('window.__app.nav("#/health")'); await p.until(`${SCREEN} === "health"`);
  await sleep(300);
  await p.ev('history.back()');
  check('browser Back: from Health it returns to More, inside the app', await p.until(`${SCREEN} === "more" && location.pathname.endsWith("/app/") && location.hash === "#/more"`, 4000), await p.ev('location.href + " " + document.body.dataset.screen'));
  // the lit tab again from a child screen: its root
  await p.ev('window.__app.nav("#/settings")'); await p.until(`${SCREEN} === "settings"`); await sleep(300);
  await p.ev('document.querySelector("#tabs .lw-tab[data-tab=more]").click()');
  check('the lit More tab tapped again from Settings returns to More', await p.until(`${SCREEN} === "more"`, 4000));

  // the Console's own pages in the sample
  await p.ev('window.__app.nav("#/console/demo")');
  check('Console sample: the inbox fills', await p.until(`${SCREEN} === "console" && document.querySelectorAll(".cn-appr").length >= 2`, 10000));
  await sleep(500);
  check('Console sample home: no Back (it is the tab root)', (await p.ev(BACK)) === null, JSON.stringify(await p.ev(BACK)));
  const pages = [['a request', '.cn-appr', 'approval'], ['Budgets', '.cn-tile:nth-child(1)', 'budgets'], ['Ledger', '.cn-tile:nth-child(2)', 'ledger'], ['History', '.cn-tile:nth-child(3)', 'history'], ['This phone', '.cn-tile:nth-child(4)', 'devices']];
  const view = 'document.querySelector(".scr-console .cn-scroll")?.dataset.view';
  for (const [name, sel, v] of pages) {
    await p.ev(`document.querySelector(".scr-console ${sel}").click()`);
    await p.until(`${view} === "${v}"`, 4000); await sleep(450);
    const b = await p.ev(BACK);
    await p.shot(`back-console-${v}`);
    check(`Console sample, ${name}: a Back is on screen (${b?.kind || 'none'}), not covered, at least 44x44 px (F13)`, b && b.ok && b.w >= 44 && b.h >= 44, JSON.stringify(b));
    if (b?.ok) await press(b.x, b.y);
    check(`Console sample, ${name}: Back returns to the inbox`, await p.until(`${view} === "home" && !!document.querySelector(".cn-appr")`, 4000));
    await sleep(350);
  }
  // the browser's Back from a Console page; the lit Console tab again
  await p.ev('document.querySelector(".scr-console .cn-tile:nth-child(1)").click()'); await p.until(`${view} === "budgets"`); await sleep(350);
  await p.ev('history.back()');
  check('browser Back from Budgets returns to the inbox (not out of the app)', await p.until(`${view} === "home" && ${SCREEN} === "console" && location.pathname.endsWith("/app/")`, 4000), await p.ev('location.href'));
  await sleep(350);
  await p.ev('document.querySelector(".scr-console .cn-tile:nth-child(2)").click()'); await p.until(`${view} === "ledger"`); await sleep(350);
  await p.ev('document.querySelector("#tabs .lw-tab[data-tab=console]").click()');
  check('the lit Console tab tapped again on Ledger returns to the inbox', await p.until(`${view} === "home"`, 4000));
  // review 18ba F12: Insights opened from the Console tile lives under More, but Back returns to the Console
  await sleep(350);
  await p.ev('[...document.querySelectorAll(".scr-console .cn-tile--wide")].find((x) => /Insights/.test(x.textContent)).click()');
  check('Console tile -> Insights: it opens Insights', await p.until(`${SCREEN} === "insights"`, 6000));
  await sleep(500);
  const insBack = await p.ev(BACK);
  check('Insights from the Console: a Back is on screen', Boolean(insBack && insBack.ok), JSON.stringify(insBack));
  await p.ev(`document.elementFromPoint(${insBack?.x || 0}, ${insBack?.y || 0})?.closest('button, a')?.click()`);
  check('Insights from the Console: Back returns to the Console inbox, not to More', await p.until(`${SCREEN} === "console" && ${view} === "home"`, 4000), await p.ev(SCREEN));
  await sleep(350);
  check('after all that: no Back on the inbox, still in the app', (await p.ev(BACK)) === null && (await p.ev('location.pathname')).endsWith('/app/'));
  const errs = await pageErrors(p);
  check('browser: no uncaught error, no CSP violation', errs.length === 0, errs.join(' | '));
  await p.close();
}

async function telegramRun() {
  const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 2, shots, extraScript: fakeTelegram() + 'try { localStorage.setItem("lw:intro-seen", "1"); } catch {}' });
  await p.go(`${srv.origin}/app/#/more`);
  await p.until(`${SCREEN} === "more"`, 8000);
  await p.ev('window.__app.nav("#/health")'); await p.until(`${SCREEN} === "health"`); await sleep(500);
  check('telegram: Health uses Telegram\'s BackButton and draws no Back of its own', (await p.ev('window.Telegram.WebApp.BackButton.visible')) === true && (await p.ev(BACK)) === null, JSON.stringify(await p.ev(BACK)));
  await p.ev('window.__app.nav("#/merchants")'); await p.until(`${SCREEN} === "merchants"`); await sleep(500);
  check('telegram: x402 Market has no in-screen Back either', (await p.ev(BACK)) === null);
  await p.ev('window.__app.nav("#/console/demo")');
  await p.until('document.querySelectorAll(".cn-appr").length >= 2', 10000);
  await p.ev('document.querySelector(".scr-console .cn-appr").click()');
  await p.until('document.querySelector(".scr-console .cn-scroll")?.dataset.view === "approval"', 4000); await sleep(450);
  check('telegram: a Console request shows Telegram\'s BackButton, no in-screen Back', (await p.ev('window.Telegram.WebApp.BackButton.visible')) === true && (await p.ev(BACK)) === null && (await p.ev('document.querySelector(".lw-shellback").hidden')) === true);
  await p.ev('window.Telegram.WebApp.BackButton.click()');
  check('telegram: its BackButton returns to the inbox', await p.until('document.querySelector(".scr-console .cn-scroll")?.dataset.view === "home"', 4000));
  check('telegram: the app made no history entries of its own', (await p.ev('history.length')) <= 2, String(await p.ev('history.length')));
  // the fake API answers only auth and home: its 404s for other /app-api routes are not the app's errors
  const errs = (await pageErrors(p)).filter((e) => !/status of 404 .*\/app-api\//.test(e));
  check('telegram: no uncaught error, no CSP violation', errs.length === 0, errs.join(' | '));
  await p.close();
}

try {
  // a step that throws (the page left the app, so the page is gone) is a failure, not a crash
  for (const [name, fn] of [['browser', browserRun], ['telegram', telegramRun]]) {
    try { await fn(); } catch (e) { check(`${name}: the run finished inside the app`, false, String(e?.message || e).slice(0, 200)); }
  }
} finally {
  await browser.close(); srv.close();
}
console.log(`\nback: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
