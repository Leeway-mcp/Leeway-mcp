// The Owner Console's INLINE pads inside the real shell (review 18ba F2): the pairing step "Choose a device PIN" (and
// "Type it again") draws its PIN pad in the Console's scroller, not in a sheet, so the tab bar stays on screen. On entry
// every one of its 12 keys must be the element under its own centre, fully above the tab bar and inside the viewport,
// without the owner (or this test) scrolling. Checked at 375x667, 360x740 and 390x844; in a plain browser, in a fake
// Telegram with a 34px bottom inset and with none; for the first machine and for "Pair another Leeway" (the v3b strip
// above the pairing, with its STOP). The keys are then tapped with real pointer events: each digit adds a dot, ⌫
// removes one, and no tab is hit. The pairing state is set through the Console's test hook (_debug), the same state the
// relay walk ends in (console/index.js pairView 'pin').
// Run: LEEWAY_CHROME=<chrome> node site/app/shell/test/console-pairpin.smoke.mjs [--shots <dir>] [--dist <dir>]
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

const srv = await startServer(siteDir, {
  api: ({ path: p }) => (p === '/app-api/auth' ? { status: 200, json: { token: 'fake-session-1', expiresIn: 3600 } }
    : p === '/app-api/home' ? { status: 200, json: { ok: true, v: 1, now: Date.now(), crew: { state: 'off' }, alerts: { state: 'off' }, console: { state: 'ok', paired: 0 }, daily: { state: 'off' } } }
    // the crew service mounts the live demo routes always; without CREW_DEMO_AGENT_* its health says on:false
    : p === '/app-api/demo/health' ? { status: 200, json: { ok: true, on: false } }
      : { status: 404, json: { error: { code: 'not_found', message: 'no route' } } }),
});
const browser = await launchChrome(chrome);

/** Every PIN key: its box, and whether the element under its centre is the key, the tab bar's top, the viewport. */
const KEYS = `(() => {
  const tabs = document.querySelector('#tabs .lw-tabs__rail, #tabs');
  const tb = tabs.getBoundingClientRect();
  const hidden = getComputedStyle(document.querySelector('#tabs')).visibility === 'hidden';
  return [...document.querySelectorAll('.scr-console .cn-page > .cn-pin .cn-pin__key')].map((e) => {
    const r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    const at = document.elementFromPoint(x, y);
    return { label: e.getAttribute('aria-label'), x, y, top: r.top, bottom: r.bottom, tabsTop: hidden ? innerHeight : tb.top, vh: innerHeight,
      ok: !!at && (at === e || e.contains(at)), at: at ? (at.className && String(at.className.baseVal ?? at.className)) || at.tagName : 'none' };
  });
})()`;

/** The Console shows the pairing PIN step; strip: as "Pair another Leeway", with this phone's running console above it. */
const toPinStep = (strip) => `(() => {
  const d = window.__app.shell.live.get('console')?.inst?._debug; if (!d) return false;
  const S = d.S;
  if (${strip}) {
    S.rec = { machineId: 'm-studio', machine: { id: 'm-studio', label: 'Studio laptop' }, machineLabel: 'Studio laptop', machineFp: 'a1:b2:c3:d4:e5:f6:07:18', label: 'iPhone', device: { id: 'dev1' }, seq: 1 };
    S.recs = [S.rec]; S.state = { pending: [], pending_total: 0, generated_at: Date.now(), machine: { label: 'Studio laptop', version: '1.10.0' } };
    S.link = { stop() {}, poke() {}, pace() {}, send: async () => {}, forget: async () => {} };
  }
  S.mode = 'pair'; S.stack = [{ v: 'home' }];
  S.pair = { step: 'pin', parsed: null, fp: '9c:41:07:5e:d2:aa:13:6b', label: 'iPhone', tries: 0, adding: ${strip}, err: '' };
  d.render({ top: true });
  return true;
})()`;

async function run({ width, height, mode, strip }) {
  const label = `${width}x${height} ${mode}${strip ? ' +strip' : ''}`;
  const extra = (mode === 'browser' ? '' : fakeTelegram({ bottom: mode === 'tg34' ? 34 : 0 })) + 'try { localStorage.setItem("lw:intro-seen", "1"); } catch {}';
  const p = await openPage(browser, { width, height, mobile: true, scale: 2, reducedMotion: false, shots, extraScript: extra });
  const press = async (x, y) => {
    await p.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await p.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  await p.go(`${srv.origin}/app/#/console`);
  await p.until('document.body.dataset.screen === "console" && !!window.__app.shell.live.get("console")?.inst?._debug && !!document.querySelector(".scr-console .cn-welcome")', 10000);
  const ok = await p.ev(toPinStep(strip));
  await p.until('document.querySelectorAll(".scr-console .cn-page > .cn-pin .cn-pin__key").length === 12', 4000);
  await sleep(500); // the page's 280 ms rise
  check(`${label}: the pairing PIN step is shown${strip ? ', under the strip with its STOP' : ''}`, ok && (await p.ev('!!document.querySelector(".scr-console .cn-pin__title")?.textContent.includes("Choose a device PIN")')) && (!strip || await p.ev('!!document.querySelector(".scr-console .cn-pstrip:not([hidden]) .cn-pstrip__stop")')));
  await p.shot(`pairpin-${width}x${height}-${mode}${strip ? '-strip' : ''}`, 200);
  const keys = await p.ev(KEYS);
  const bad = keys.filter((k) => !k.ok || k.bottom > k.tabsTop + 0.5 || k.bottom > k.vh + 0.5 || k.top < 0);
  check(`${label}: all 12 keys (1-9, ⌫, 0, Next) are on screen above the tab bar and under their own centre, with no scroll`, keys.length === 12 && bad.length === 0, bad.map((k) => `${k.label}: bottom ${Math.round(k.bottom)} tabs ${Math.round(k.tabsTop)} at ${k.at}`).join(' | '));
  // tapped where they are: digits add dots, ⌫ removes one, no tab is hit
  const dots = () => p.ev('document.querySelectorAll(".scr-console .cn-page > .cn-pin .cn-pin__dots i.is-on").length');
  const tapBad = [];
  let n = 0;
  for (const k of keys.filter((x) => /^\d$/.test(x.label))) {
    await press(k.x, k.y); n++; await sleep(30);
    if ((await dots()) !== n) tapBad.push(`${k.label}: dots ${await dots()}`);
  }
  const del = keys.find((k) => k.label === 'Delete');
  if (del) { await press(del.x, del.y); await sleep(30); if ((await dots()) !== n - 1) tapBad.push(`⌫: dots ${await dots()}`); }
  check(`${label}: every digit tapped adds a dot, ⌫ removes one, still on the Console`, tapBad.length === 0 && (await p.ev('document.body.dataset.screen')) === 'console', tapBad.join(' | '));
  const errs = await pageErrors(p);
  check(`${label}: no uncaught error, no CSP violation`, errs.length === 0, errs.join(' | '));
  await p.close();
}

try {
  for (const [width, height] of [[375, 667], [360, 740], [390, 844]]) {
    for (const mode of ['browser', 'tg0', 'tg34']) {
      for (const strip of [false, true]) await run({ width, height, mode, strip });
    }
  }
} finally {
  await browser.close(); srv.close();
}
console.log(`\nconsole pairing PIN pad in the shell: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
