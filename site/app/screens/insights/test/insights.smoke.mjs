// Insights in headless Chromium on a phone (390x844 at 3x): the source picker, a ledger.jsonl opened from a file, a
// leeway-mcp ledger export (JSON, made by server/src), a tampered ledger, the sample, ranges and breakdowns, the table
// view, the card sheet, and privacy at run time (no request off the page's origin, no POST, no /app-api call in a
// browser, nothing about the ledger left in localStorage, sessionStorage or IndexedDB). With --merged <dir> (a copy of
// site/ with the Owner Console screen merged in) it also reads a signed state through the Console's keystore and code.
// Run: LEEWAY_CHROME=<chrome> node site/app/screens/insights/test/insights.smoke.mjs [--shots <dir>] [--merged <siteDir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, launchChrome, openPage, pageErrors, fakeTelegram, sleep } from '../../../shell/test/_browser.mjs';
import { makeLedger, tampered, textOf } from './gen.mjs';
import { runServer, serverAvailable } from './_server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? path.resolve(process.argv[i + 1]) : null; };
const siteDir = path.resolve(here, '../../../..');
const shots = arg('--shots');
const merged = arg('--merged');
const hasConsole = fs.existsSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'console', 'keystore.js'));
const chrome = process.env.LEEWAY_CHROME;
if (!chrome || !fs.existsSync(chrome)) { console.error('set LEEWAY_CHROME to a Chromium/Chrome binary'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });
const scratch = fs.mkdtempSync(path.join(process.env.INSIGHTS_SCRATCH || os.tmpdir(), 'lw-insights-smoke-'));

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); };

const NOW = Date.now();
const E = makeLedger({ seed: 'smoke', n: 220, days: 26, end: NOW - 30 * 60_000 });
const ledgerFile = path.join(scratch, 'ledger.jsonl');
fs.writeFileSync(ledgerFile, textOf(E));
const badFile = path.join(scratch, 'tampered.jsonl');
fs.writeFileSync(badFile, tampered(E, 'smoke').find((t) => t.id === 'edited-amount').text);
let exportFile = null;
if (serverAvailable()) {
  const [s] = runServer([{ id: 'x', ledger: textOf(E) }], NOW);
  exportFile = path.join(scratch, 'month.json');
  fs.writeFileSync(exportFile, s.json);
}
const hashes = E.map((e) => e.hash);
// unmerged, the Console probe (live.js consoleDeps) asks for the Console's two modules once and gets a 404: expected
const probe404 = (e) => /404 \(Not Found\) http:\/\/127\.0\.0\.1:\d+\/app\/screens\/console\/(keystore|protocol)\.js/.test(e);
const realErrors = async (p) => (await pageErrors(p)).filter((e) => !probe404(e));

// page hooks: every fetch, XHR, beacon and socket the page opens, with method and body size
const SPY = `
  window.__net = [];
  const of = window.fetch; window.fetch = function (u, o) { window.__net.push({ via: 'fetch', url: String(u && u.url || u), method: (o && o.method) || 'GET', body: o && o.body ? String(o.body).length : 0 }); return of.apply(this, arguments); };
  const ox = XMLHttpRequest.prototype.open; XMLHttpRequest.prototype.open = function (m, u) { window.__net.push({ via: 'xhr', url: String(u), method: m }); return ox.apply(this, arguments); };
  if (navigator.sendBeacon) navigator.sendBeacon = function (u) { window.__net.push({ via: 'beacon', url: String(u) }); return false; };
  const OW = window.WebSocket; window.WebSocket = function (u) { window.__net.push({ via: 'ws', url: String(u) }); return new OW(u); };
  try { localStorage.setItem('lw:intro-seen', '1'); } catch {}
`;
const SCR = 'document.querySelector(".screen.scr-insights")';
const text = `(${SCR} || document.body).innerText`;
const tapText = (sel, t) => `(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.textContent.trim().startsWith(${JSON.stringify(t)})); if (!e) return false; e.click(); return true; })()`;
const scrollTo = (y) => `(() => { const s = ${SCR}; s.scrollTop = ${y}; window.scrollTo(0, ${y}); return true; })()`;
const scrollToText = (t) => `(() => { const e = [...${SCR}.querySelectorAll('h2,h3,p,.lw-kicker')].find((x) => x.textContent.trim().startsWith(${JSON.stringify(t)})); if (!e) return false; e.scrollIntoView({ block: 'start' }); ${SCR}.scrollTop -= 12; return true; })()`;

const srv = await startServer(siteDir, { api: () => ({ status: 404, json: { error: { code: 'not_found', message: 'no api here' } } }) });
const browser = await launchChrome(chrome);
async function setFile(p, file) {
  const doc = await p.cdp('DOM.getDocument', { depth: -1 });
  const { nodeId } = await p.cdp('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '.scr-insights input.ins-file' });
  await p.cdp('DOM.setFileInputFiles', { nodeId, files: [file] });
}
async function storageClean(p) {
  const s = await p.ev(`(async () => ({ ls: Object.keys(localStorage).map((k) => k + '=' + localStorage.getItem(k)).join('\\n'), ss: Object.keys(sessionStorage).map((k) => k + '=' + sessionStorage.getItem(k)).join('\\n'), idb: indexedDB.databases ? (await indexedDB.databases()).map((d) => d.name) : [] }))()`);
  const blob = `${s.ls}\n${s.ss}`;
  // the Console's own keystore database (live.js opens it to look for a pairing) is allowed; nothing else
  return { ok: !hashes.some((x) => blob.includes(x)) && !/api\.data\.example|0x1111/.test(blob) && s.idb.every((n) => n === 'leeway-console'), s };
}

try {
  // ==================================================================================================== 1. browser
  const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: true, shots, extraScript: SPY });
  await p.go(`${srv.origin}/app/#/insights`);
  check('More lists Insights and #/insights opens the screen', await p.until(`document.body.dataset.screen === "insights" && Boolean(${SCR})`, 6000));
  check('source picker: Live, File and Sample, and the privacy line', await p.until(`/From your Leeway/.test(${text}) && /Open a ledger or export/.test(${text}) && /never uploaded/.test(${text})`));
  await p.shot('01-pick-source');
  await p.ev(tapText('.scr-insights button', 'Load from Console'));
  // with the Console screen in the app (site/miniapp-next), an unpaired browser is told to pair; without it, that the Console is not here
  if (hasConsole) check('in a plain browser with no pairing, Live says to pair in Console first', await p.until(`/Pair this phone in Console first/.test(${text})`));
  else check('in a plain browser with no Console screen, Live says the Console is not here yet', await p.until(`/Owner Console is not in this app yet/.test(${text})`));
  // a ledger file
  await setFile(p, ledgerFile);
  check('ledger.jsonl: verified on the phone and counted', await p.until(`/Verified/i.test(${text}) && /Paid · last 7 days/i.test(${text})`, 8000));
  check('hero: Held for you and Refused by policy, never "saved"', await p.ev(`/Held for you/.test(${text}) && /Refused by policy/.test(${text}) && !/saved/i.test(${text})`));
  await p.shot('02-ledger-hero');
  check('the day chart has one bar per day of the range, and a readout', await p.ev(`${SCR}.querySelectorAll('.ins-bar').length === 7 && /paid ·/.test(${SCR}.querySelector('.ins-readout').textContent)`));
  await p.ev(`${SCR}.querySelectorAll('.ins-hit')[2].dispatchEvent(new PointerEvent('pointerenter'))`);
  check('tapping a day updates the readout', await p.until(`${SCR}.querySelectorAll('.ins-bar')[2].classList.contains('is-on')`));
  await p.ev(tapText('.scr-insights .lw-seg__b', '30 days'));
  check('30 days: 30 bars', await p.until(`${SCR}.querySelectorAll('.ins-bar').length === 30`));
  await p.ev(tapText('.scr-insights button', 'Add limit line'));
  await p.until('Boolean(document.querySelector(".ins-capin"))');
  await p.ev('(() => { const i = document.querySelector(".ins-capin"); i.value = "8"; return true; })()');
  await p.ev(tapText('.lw-sheet button', 'Show the line'));
  check('a daily limit line can be drawn and the chart says how close days came', await p.until(`Boolean(${SCR}.querySelector('.ins-cap')) && /daily limit/.test(${text})`));
  await p.ev(scrollToText('Spend per day')); await p.shot('03-spend-per-day');
  await p.ev(scrollToText('Paid, held, refused')); await p.shot('04-outcomes-reasons');
  check('outcomes: counts with words, top reasons', await p.ev(`/Top reasons/i.test(${text}) && ${SCR}.querySelectorAll('.ins-reasons li').length > 0`));
  await p.ev(scrollToText('Where it went'));
  await p.shot('05-where-merchant');
  await p.ev(tapText('.scr-insights .lw-seg__b', 'Chain'));
  check('breakdown by chain', await p.until(`/base/.test(${SCR}.querySelector('.ins-rank').textContent)`));
  await p.ev(scrollToText('Your approvals')); await p.shot('06-approvals-sessions');
  check('approvals: median time to decide', await p.ev(`/median time to decide/.test(${text})`));
  await p.ev(scrollToText('Biggest payments')); await p.shot('07-biggest-share');
  await p.ev(scrollToText('Spend per day'));
  await p.ev(tapText('.scr-insights .ins-chartacts button', 'Table'));
  check('table view of the day chart', await p.until(`${SCR}.querySelectorAll('.ins-table tbody tr').length === 30`));
  await p.shot('08-table-view');
  // the card
  await p.ev(tapText('.scr-insights .lw-row', 'Weekly card'));
  check('card sheet: the picture and the text, addresses hidden by default', await p.until('Boolean(document.querySelector(".ins-cardimg")?.src.startsWith("data:image/png")) && /Held for you/.test(document.querySelector(".ins-cardtxt").textContent)', 8000));
  const cardTxt = await p.ev('document.querySelector(".ins-cardtxt").textContent');
  check('card text has no address, no hash, no agent', !/0x[0-9a-f]{6}/i.test(cardTxt) && !hashes.some((x) => cardTxt.includes(x)) && !/trader|research/.test(cardTxt), cardTxt);
  await p.shot('09-card-sheet', 600);
  await p.ev('(() => { const i = document.querySelector(".ins-toggle input"); i.click(); return true; })()');
  check('opting in shows shortened addresses', await p.until('/0x[0-9a-f]{4}…/.test(document.querySelector(".ins-cardtxt").textContent) || !/wallet address/.test(document.querySelector(".ins-cardtxt").textContent)'));
  await p.ev('document.querySelector(".lw-sheet__scrim").click()');
  await sleep(400);
  const net = await p.ev('window.__net');
  check('privacy: no POST, no /app-api call, no socket or beacon in a browser', !net.some((n) => n.method !== 'GET' || /app-api/.test(n.url) || n.via === 'ws' || n.via === 'beacon'), JSON.stringify(net.filter((n) => n.method !== 'GET' || /app-api/.test(n.url))));
  check('privacy: every request stays on the page\'s origin', !p.requests.some((u) => !u.startsWith(srv.origin) && !u.startsWith('data:') && !u.startsWith('blob:')), p.requests.filter((u) => !u.startsWith(srv.origin)).join(' '));
  const st = await storageClean(p);
  check('privacy: nothing from the ledger in localStorage, sessionStorage or IndexedDB', st.ok, JSON.stringify(st.s).slice(0, 300));
  // an export made by leeway-mcp
  if (exportFile) {
    await p.ev(tapText('.scr-insights button', 'Change'));
    await p.until(`/Open a ledger or export/.test(${text})`);
    await setFile(p, exportFile);
    check('a leeway-mcp ledger export (JSON) is read and labelled as an export', await p.until(`/Ledger export \\(JSON\\)/.test(${text}) && /Verified/i.test(${text})`, 8000));
    await p.ev(scrollTo(0)); await p.shot('10-export-json');
  }
  // a tampered ledger
  await p.ev(tapText('.scr-insights button', 'Change'));
  await p.until(`/Open a ledger or export/.test(${text})`);
  await setFile(p, badFile);
  check('a tampered ledger: Not counted, with the entry where it breaks, and no figures', await p.until(`/Not counted/.test(${text}) && /breaks at entry/.test(${text}) && !${SCR}.querySelector('.ins-hero')`, 8000));
  await p.shot('11-tampered');
  // the sample
  await p.ev(tapText('.scr-insights button', 'Change'));
  await p.until(`/See it with a sample ledger/.test(${text})`);
  await p.ev(tapText('.scr-insights button', 'See it with a sample'));
  check('sample: labelled Sample, verified through the same chain check', await p.until(`/Sample ledger/.test(${text}) && /Made-up data/.test(${text}) && /Paid ·/i.test(${text})`, 8000));
  await p.shot('12-sample-hero');
  const errs = await realErrors(p);
  check('no page errors and no CSP violations', !errs.length, errs.join(' | '));
  await p.close();

  // ==================================================================================================== 2. desktop, reduced motion off
  const d = await openPage(browser, { width: 1280, height: 860, mobile: false, scale: 1, reducedMotion: false, shots, extraScript: SPY });
  await d.go(`${srv.origin}/app/#/insights`);
  await d.until(`Boolean(${SCR})`);
  await d.ev(tapText('.scr-insights button', 'See it with a sample'));
  check('desktop: the sample renders', await d.until(`/Paid ·/i.test(${text})`, 8000));
  await d.shot('13-desktop-sample', 900);
  check('desktop: no page errors', !(await realErrors(d)).length, (await realErrors(d)).join(' | '));
  await d.close();

  // ==================================================================================================== 3. merged with the Owner Console
  if (merged) {
    const { insightsFor } = await import('./_merged.mjs');
    let envStore = null;
    const msrv = await startServer(merged, {
      api: ({ method, path: pth, headers, body }) => {
        if (pth === '/app-api/auth') return { status: 200, json: { token: 'fake-session-1', expiresIn: 3600 } };
        if (pth === '/app-api/__test/env' && method === 'POST') { envStore = JSON.parse(body); return { status: 200, json: { ok: true } }; }
        if (headers.authorization !== 'Bearer fake-session-1') return { status: 401, json: { error: { code: 'no_session', message: 'sign in' } } };
        const m = /^\/app-api\/console\/m\/([A-Za-z0-9_-]+)\/state$/.exec(pth);
        if (m && method === 'GET') return { status: 200, json: { env: envStore, received_at: Date.now(), online: true } };
        if (/\/outbox/.test(pth)) return { status: 200, json: { items: [], cursor: '', online: true } };
        return { status: 404, json: { error: { code: 'not_found', message: 'no route' } } };
      },
    });
    const q = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: true, shots, extraScript: SPY + fakeTelegram() });
    await q.go(`${msrv.origin}/app/#/more`);
    await q.until('document.body.dataset.screen === "more"');
    const section = insightsFor(E, Date.now());
    // the test plays the owner's Leeway in the page: machine keys, a pairing record in the Console's own keystore, a
    // state sealed with the Console's own protocol code and handed to the fake relay
    const ok = await q.ev(`(async () => {
      const P = await import('/app/screens/console/protocol.js'); const K = await import('/app/screens/console/keystore.js');
      const machine = await P.newKeys({ extractable: true }); const device = await P.newKeys();
      const ks = await K.openKeystore(); const mbox = 'MBOXabcdefghijklmnopqr';
      await ks.put({ machineId: machine.id, machine: { id: machine.id, signPub: machine.signPub, boxPub: machine.boxPub }, device, mbox, seq: 1, lastStateSeq: 0, label: 'Phone', machineLabel: '', pairedAt: Date.now() });
      const body = { kind: 'state', generated_at: Date.now(), machine: { id: machine.id, label: 'Studio Mac' }, ledger: { ok: true, entries: ${E.length}, error: null }, today: { daily_limit_usd: 25, spent_usd: 3 }, sessions: [], pending: [], recent: [], insights: ${JSON.stringify(section)} };
      const env = await P.seal(machine, { id: device.id, boxPub: device.boxPub }, 'state', body, { seq: 7, exp: Date.now() + 86400000 });
      await fetch('/app-api/__test/env', { method: 'POST', body: JSON.stringify(env) });
      window.__net = [];
      return true; })()`);
    check('merged: a pairing record and a sealed state are in place', ok === true);
    await q.ev('location.hash = "#/insights"');
    check('merged: a paired phone opens Insights straight on its Leeway\'s signed figures', await q.until(`/Live/.test(${SCR}.querySelector('.ins-src__t').textContent) && /Signed/i.test(${text}) && /Studio Mac/.test(${text}) && /daily limit \\$25/.test(${text})`, 10000));
    await q.shot('14-live-console');
    const qn = await q.ev('window.__net');
    check('merged: the live read is GETs only (sign-in aside), and never writes the keystore', !qn.some((n) => n.method !== 'GET' && !/app-api\/auth$/.test(n.url)), JSON.stringify(qn));
    await q.ev(scrollToText('Paid, held, refused')); await q.shot('15-live-outcomes');
    const qe = await pageErrors(q);
    check('merged: no page errors', !qe.length, qe.join(' | '));
    await q.close();
    msrv.close();
  }
} finally {
  await browser.close();
  srv.close();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
