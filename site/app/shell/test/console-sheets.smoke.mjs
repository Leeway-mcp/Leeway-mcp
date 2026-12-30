// The Owner Console INSIDE the real shell (site/app/index.html, the 5-tab bar) in headless Chromium at 390x844: its own
// bottom sheets must never sit under the tab bar. The offline preview is started, a held request opened, the PIN pad
// raised with Hold to approve, and every key (1-9, 0, Delete, then Sign) is tapped with real pointer events at its
// centre after checking that elementFromPoint there is the key itself; then STOP: "Hold to stop" is held the same way.
// Once a sheet closes the tab bar is back and works. Run twice: a plain browser, and a fake Telegram with a 34px bottom
// safe area (the tab bar and the sheets add it). v3b's machine STOP ("Stop <machine>?") and "Stop all N machines?" sheets are opened with the
// console's own sheet builder and checked the same way. Inside Telegram "Try it now" asks /app-api/demo/health first:
// with the live demo off the sample opens at once (no sheet, as Home does); with it on, the sheet offers the live demo
// first and the sample second.
// Run: LEEWAY_CHROME=<chrome> node site/app/shell/test/console-sheets.smoke.mjs [--shots <dir>] [--dist <dir>]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, launchChrome, openPage, pageErrors, fakeTelegram, sleep } from './_browser.mjs';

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

let demoLive = false; // what /app-api/demo/health says
const srv = await startServer(siteDir, {
  api: ({ path: p }) => (p === '/app-api/auth' ? { status: 200, json: { token: 'fake-session-1', expiresIn: 3600 } }
    : p === '/app-api/demo/health' ? { status: 200, json: demoLive ? { ok: true, on: true, off: false, active: 0, max: 4 } : { ok: true, on: false } }
    : p === '/app-api/home' ? { status: 200, json: { ok: true, v: 1, now: Date.now(), crew: { state: 'off' }, alerts: { state: 'off' }, console: { state: 'ok', paired: 0 }, daily: { state: 'off' } } }
      : { status: 404, json: { error: { code: 'not_found', message: 'no route' } } }),
});
const browser = await launchChrome(chrome);

/** Where `sel` (the n-th match) is on screen, and whether the element under its centre is it (or inside it). */
const hitTest = (sel, n = 0) => `(() => {
  const e = document.querySelectorAll(${JSON.stringify(sel)})[${n}]; if (!e) return null;
  const r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
  const at = document.elementFromPoint(x, y);
  return { x, y, top: r.top, bottom: r.bottom, ok: !!at && (at === e || e.contains(at)), at: at ? (at.className && String(at.className.baseVal ?? at.className)) || at.tagName : 'none', vh: innerHeight };
})()`;

async function run(label, { tg }) {
  const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 2, reducedMotion: false, shots, extraScript: (tg ? fakeTelegram() : '') + 'try { localStorage.setItem("lw:intro-seen", "1"); } catch {}' });
  const press = async (x, y, holdMs = 0) => {
    await p.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    if (holdMs) await sleep(holdMs);
    await p.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  /** Taps `sel` at its centre only after the hit test passes; returns the hit test. */
  const tapChecked = async (sel, n = 0, holdMs = 0) => {
    await p.ev(`document.querySelectorAll(${JSON.stringify(sel)})[${n}]?.scrollIntoView({ block: 'center' })`);
    await sleep(60);
    const h = await p.ev(hitTest(sel, n));
    if (h && h.ok) await press(h.x, h.y, holdMs);
    return h;
  };
  const dots = () => p.ev('document.querySelectorAll(".cn-sheet .cn-pin__dots i.is-on").length');
  const tabsHidden = () => p.ev('(() => { const t = document.querySelector("#tabs"); const cs = getComputedStyle(t); return document.body.classList.contains("has-sheet") && (cs.visibility === "hidden" || cs.opacity === "0"); })()');

  await p.go(`${srv.origin}/app/#/console`);
  check(`${label}: Console is mounted in the shell, with the 5-tab bar`, await p.until('document.body.dataset.screen === "console" && document.querySelectorAll("#tabs .lw-tab").length === 5 && !!document.querySelector(".scr-console")'));
  check(`${label}: the welcome has one way in to try it ("Try it now") and no opt-in footnote`, await p.until('[...document.querySelectorAll(".scr-console .cn-welcome button")].filter((b) => /Try it now|Offline preview|demo agent/.test(b.textContent)).length === 1 && !document.querySelector(".scr-console").textContent.includes("unless you turn it on")', 8000));
  await p.ev('[...document.querySelectorAll(".scr-console button")].find((x) => /Try it now/.test(x.textContent)).click()');
  if (tg) {
    // live demo off: no sheet, the offline preview opens at once
    check(`${label}: live demo off: Try it now opens the sample at once, no sheet and no live demo`, await p.until('document.querySelectorAll(".scr-console .cn-appr").length >= 1', 10000) && !(await p.ev('!!document.querySelector(".cn-trysheet")')) && !(await p.ev('document.querySelector(".scr-console").textContent.includes("switched off")')));
    await sleep(400);
    await p.shot(`console-in-shell-${label}-try`);
  } else {
    check(`${label}: Try it now offers "Open in Telegram" first and the sample second`, await p.until('(() => { const b = [...document.querySelectorAll(".cn-trysheet button")]; return b.length === 2 && b[0].textContent.includes("Open in Telegram") && b[1].textContent.includes("look at a sample"); })()', 3000));
    await sleep(400);
    await p.shot(`console-in-shell-${label}-try`);
    await p.ev('[...document.querySelectorAll(".cn-trysheet button")].find((x) => /look at a sample/.test(x.textContent)).click()');
  }
  check(`${label}: the offline preview fills the inbox`, await p.until('document.querySelectorAll(".cn-appr").length >= 2', 10000));
  // the Console is a kept tab: the preview is still there after a trip to another tab
  await p.ev('document.querySelector("#tabs .lw-tab[data-tab=home]").click()');
  await p.until('document.body.dataset.screen === "home"', 4000);
  await sleep(400);
  await p.ev('document.querySelector("#tabs .lw-tab[data-tab=console]").click()');
  check(`${label}: the offline preview survives a tab switch`, await p.until('document.body.dataset.screen === "console" && document.querySelectorAll(".scr-console .cn-appr").length >= 2 && !document.querySelector(".cn-welcome")', 4000));
  await p.until('!document.querySelector(".scr-home")', 3000); // Home (not kept) is unmounted once the switch is done
  check(`${label}: no sheet open, the tab bar is shown`, !(await p.ev('document.body.classList.contains("has-sheet")')) && (await p.ev('getComputedStyle(document.querySelector("#tabs")).visibility')) === 'visible');

  // the first held request -> detail -> Hold to approve -> PIN pad
  await p.ev('document.querySelector(".cn-appr").click()');
  check(`${label}: the request's detail opens`, await p.until('!!document.querySelector(".cn-hold:not(.cn-hold--stop)")'));
  const hold = await tapChecked('.cn-hold:not(.cn-hold--stop)', 0, 1100);
  check(`${label}: Hold to approve is the element under its centre`, hold?.ok, JSON.stringify(hold));
  check(`${label}: the PIN pad opens in a sheet`, await p.until('!!document.querySelector(".cn-sheet .cn-pin")'));
  await sleep(450); // the sheet's rise
  check(`${label}: with the sheet open the tab bar steps aside`, await tabsHidden());
  await p.shot?.(`console-in-shell-${label}-pin`);

  // every digit key, then Delete, each checked under its centre and tapped
  const keyIndex = { 1: 0, 2: 1, 3: 2, 4: 3, 5: 4, 6: 5, 7: 6, 8: 7, 9: 8, del: 9, 0: 10, ok: 11 };
  const bad = [];
  let count = 0;
  for (const d of ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']) {
    const h = await tapChecked('.cn-sheet .cn-pin__key', keyIndex[d]);
    count++;
    await sleep(40);
    if (!h?.ok || (await dots()) !== count) bad.push(`${d}: ${JSON.stringify(h)} dots=${await dots()}`);
    if (h && h.bottom > h.vh) bad.push(`${d}: below the viewport`);
  }
  check(`${label}: keys 1-9 and 0 are each under their own centre and each adds a digit`, bad.length === 0, bad.join(' | '));
  const badDel = [];
  for (let i = count; i > 0; i--) {
    const h = await tapChecked('.cn-sheet .cn-pin__key', keyIndex.del);
    await sleep(40);
    if (!h?.ok || (await dots()) !== i - 1) { badDel.push(`${i}: ${JSON.stringify(h)} dots=${await dots()}`); break; }
  }
  check(`${label}: Delete (⌫) is reachable and removes digits one by one`, badDel.length === 0, badDel.join(' | '));
  // the demo PIN by taps, then Sign
  for (const d of '246810') await tapChecked('.cn-sheet .cn-pin__key', keyIndex[d]);
  check(`${label}: the demo PIN typed by taps`, (await dots()) === 6);
  check(`${label}: the Sign key appears`, await p.until('document.querySelector(".cn-sheet .cn-pin__ok")?.classList.contains("is-ready")', 2000));
  const sign = await tapChecked('.cn-sheet .cn-pin__key', keyIndex.ok);
  check(`${label}: Sign is the element under its centre (not a tab)`, sign?.ok, JSON.stringify(sign));
  check(`${label}: approved and confirmed by the simulated Leeway`, await p.until('document.querySelector(".cn-toast")?.textContent.includes("Approved. Confirmed")', 9000));
  check(`${label}: still on the Console (no tab was hit)`, (await p.ev('document.body.dataset.screen')) === 'console');
  check(`${label}: the sheet closed, the tab bar is back`, await p.until('!document.body.classList.contains("has-sheet") && getComputedStyle(document.querySelector("#tabs")).visibility === "visible"', 3000));

  // back to the inbox, then STOP -> Hold to stop
  await p.ev('(() => { const b = document.querySelector(".scr-console [data-back], .scr-console .cn-back"); if (b) b.click(); })()');
  await sleep(300);
  await p.ev('window.__app.nav.back && document.querySelector(".cn-hold:not(.cn-hold--stop)") && window.__app.nav.back()');
  check(`${label}: back at the inbox with STOP`, await p.until('!!document.querySelector(".cn-stop")', 6000));
  await sleep(700); // the inbox re-renders after the approval lands
  const stop = await tapChecked('.cn-stop');
  check(`${label}: STOP is the element under its centre`, stop?.ok, JSON.stringify(stop));
  check(`${label}: the STOP sheet opens`, await p.until('!!document.querySelector(".cn-sheet--stop .cn-hold--stop")'));
  await sleep(450);
  check(`${label}: with the STOP sheet open the tab bar steps aside`, await tabsHidden());
  await p.shot?.(`console-in-shell-${label}-stop`);
  const hs = await p.ev(hitTest('.cn-sheet--stop .cn-hold--stop'));
  check(`${label}: Hold to stop is fully on screen and the element under its centre`, hs?.ok && hs.bottom <= hs.vh, JSON.stringify(hs));
  if (hs?.ok) await press(hs.x, hs.y, 1600);
  check(`${label}: holding it stops spending (confirmed)`, await p.until('!!document.querySelector(".cn-stopped")', 9000));
  check(`${label}: the tab bar is back and works after the sheet`, await p.until('!document.body.classList.contains("has-sheet")', 3000));

  // v3b's sheets (one machine's STOP, "Stop all N machines?") come from the same builder (console/ui.js sheet()) into the
  // same layer; the offline preview has one machine, so they are opened here with that builder and v3b's shapes
  const v3b = async (name, tone, title) => {
    const ok = await p.ev(`(async () => {
      const ui = await import(new URL('screens/console/ui.js', document.baseURI).href);
      const layer = document.querySelector('.scr-console .cn-layer'); if (!layer) return false;
      const body = document.createElement('div'); body.className = 'cn-confirm cn-confirm--stop';
      const h3 = document.createElement('h3'); h3.textContent = ${JSON.stringify(title)};
      const b = document.createElement('button'); b.type = 'button'; b.className = 'cn-hold cn-hold--stop cn-v3b-probe'; b.textContent = 'Hold to stop';
      body.append(h3, b);
      window.__v3bSheet = ui.sheet(layer, body, { tone: ${JSON.stringify(tone)}, label: ${JSON.stringify(name)} });
      return true;
    })()`);
    await sleep(450);
    const hidden = ok && await tabsHidden();
    const hit = await p.ev(hitTest('.cn-v3b-probe'));
    await p.ev('window.__v3bSheet && window.__v3bSheet.close()');
    const back = await p.until('!document.body.classList.contains("has-sheet")', 3000);
    return { ok, hidden, hit, back };
  };
  for (const [name, title] of [['Stop Office mini', 'Stop Office mini?'], ['Stop all 2 machines', 'Stop all 2 machines?']]) {
    const r = await v3b(name, 'stop', title);
    check(`${label}: v3b sheet "${title}": the tab bar steps aside, its hold button is on screen and hit, the bar comes back`, r.ok && r.hidden && r.hit?.ok && r.hit.bottom <= r.hit.vh && r.back, JSON.stringify(r));
  }
  await p.until('document.querySelector("#tabs").getBoundingClientRect().bottom <= innerHeight + 0.5', 3000); // its slide back in
  const tab = await p.ev(hitTest('#tabs .lw-tab[data-tab="check"]'));
  if (tab?.ok) await press(tab.x, tab.y);
  check(`${label}: a tab is tappable again`, tab?.ok && await p.until('document.body.dataset.tab === "check"', 4000), JSON.stringify(tab));
  const errs = await pageErrors(p);
  check(`${label}: no uncaught error, no CSP violation`, errs.length === 0, errs.join(' | '));
  await p.close();
}

/** Inside Telegram with the live demo on: the sheet is as before (the live demo first, the sample second). */
async function liveOn() {
  demoLive = true;
  const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 2, reducedMotion: false, shots, extraScript: fakeTelegram() + 'try { localStorage.setItem("lw:intro-seen", "1"); } catch {}' });
  await p.go(`${srv.origin}/app/#/console`);
  await p.until('[...document.querySelectorAll(".scr-console .cn-welcome button")].some((b) => /Try it now/.test(b.textContent))', 8000);
  await p.ev('[...document.querySelectorAll(".scr-console button")].find((x) => /Try it now/.test(x.textContent)).click()');
  check('telegram, live demo on: Try it now offers "Run a real Leeway for 20 min" first and the sample second', await p.until('(() => { const b = [...document.querySelectorAll(".cn-trysheet button")]; return b.length === 2 && b[0].textContent.includes("Run a real Leeway for 20 min") && b[1].textContent.includes("or look at a sample"); })()', 3000));
  await sleep(400);
  await p.shot(`console-in-shell-telegram-demo-on-try`);
  const errs = await pageErrors(p);
  check('telegram, live demo on: no uncaught error, no CSP violation', errs.length === 0, errs.join(' | '));
  await p.close();
  demoLive = false;
}

try {
  await run('browser', { tg: false });
  await run('telegram', { tg: true });
  await liveOn();
} finally {
  await browser.close(); srv.close();
}
console.log(`\nconsole in the shell: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
