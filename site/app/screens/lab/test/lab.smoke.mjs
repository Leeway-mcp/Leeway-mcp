// Policy Lab in headless Chromium on a phone (390x844 at 3x): the More row, the source picker, the sample written by the
// bundled engine, the replay with its summary, fidelity, per-day chart (readout, table), the changes list and its
// filters, the Explain sheet, the quick edit and a replay again, the honesty and Apply sections; a ledger.jsonl opened
// from a file; a tampered ledger (not replayed); the Policy Builder's "Test this policy on my history" (#/lab/p1.<token>)
// and Insights' "Test a policy on this history"; privacy at run time (no request off the page's origin, no POST, no
// /app-api call, nothing about the ledger in localStorage, sessionStorage or IndexedDB).
// Run: LEEWAY_CHROME=<chrome> node site/app/screens/lab/test/lab.smoke.mjs [--shots <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, launchChrome, openPage, pageErrors, fakeTelegram, sleep } from '../../../shell/test/_browser.mjs';
import { sampleLedger } from '../sample.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? path.resolve(process.argv[i + 1]) : null; };
const siteDir = path.resolve(here, '../../../..');
const shots = arg('--shots');
const chrome = process.env.LEEWAY_CHROME;
if (!chrome || !fs.existsSync(chrome)) { console.error('set LEEWAY_CHROME to a Chromium/Chrome binary'); process.exit(2); }
if (shots) fs.mkdirSync(shots, { recursive: true });
const scratch = fs.mkdtempSync(path.join(process.env.LAB_SCRATCH || os.tmpdir(), 'lw-lab-smoke-'));

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${String(extra).slice(0, 600)}` : ''}`); };

// a ledger file: the sample, written by the same bundled engine in Node; and the same with one amount edited
const S = sampleLedger({ now: Date.now() });
const ledgerFile = path.join(scratch, 'ledger.jsonl');
fs.writeFileSync(ledgerFile, S.text);
const lines = S.text.split('\n');
const k = lines.findIndex((l) => l.includes('"valueUsd"'));
lines[k] = lines[k].replace(/"valueUsd":([0-9.]+)/, (m, v) => `"valueUsd":${Number(v) + 1}`);
const badFile = path.join(scratch, 'tampered.jsonl');
fs.writeFileSync(badFile, lines.join('\n'));
const hashes = S.text.split('\n').filter(Boolean).map((l) => JSON.parse(l).hash).filter(Boolean);

const SPY = `
  window.__net = [];
  const of = window.fetch; window.fetch = function (u, o) { window.__net.push({ via: 'fetch', url: String(u && u.url || u), method: (o && o.method) || 'GET' }); return of.apply(this, arguments); };
  const ox = XMLHttpRequest.prototype.open; XMLHttpRequest.prototype.open = function (m, u) { window.__net.push({ via: 'xhr', url: String(u), method: m }); return ox.apply(this, arguments); };
  if (navigator.sendBeacon) navigator.sendBeacon = function (u) { window.__net.push({ via: 'beacon', url: String(u) }); return false; };
  const OW = window.WebSocket; window.WebSocket = function (u) { window.__net.push({ via: 'ws', url: String(u) }); return new OW(u); };
  try { localStorage.setItem('lw:intro-seen', '1'); } catch {}
`;
const SCR = 'document.querySelector(".screen.scr-lab")';
// textContent, not innerText: kickers and badges are uppercase by CSS only
const text = `(${SCR} || document.body).textContent`;
const sheet = '(document.querySelector(".lw-sheet") || {}).textContent || ""';
const headText = `[...(${SCR}?.querySelectorAll('.lab-head li') ?? [])].map((x) => x.textContent).join(' / ')`;
const tapText = (sel, t) => `(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.textContent.trim().startsWith(${JSON.stringify(t)})); if (!e) return false; e.click(); return true; })()`;
const scrollToText = (t, scr = SCR) => `(() => { const s = ${scr}; const e = [...s.querySelectorAll('h2,h3,h4,p,.lw-kicker,.lw-section,button')].find((x) => x.textContent.trim().startsWith(${JSON.stringify(t)})); if (!e) return false; e.scrollIntoView({ block: 'start' }); s.scrollTop -= 12; window.scrollBy(0, -12); return true; })()`;
const closeSheet = async (p) => { await p.ev('(() => { const s = document.querySelector(".lw-sheet__scrim"); if (s) s.click(); return true; })()'); await p.until('!document.querySelector(".lw-sheet")', 3000); await sleep(200); };
// unmerged, Insights' Console probe asks for the Console's two modules once and gets a 404: expected
const probe404 = (e) => /404 \(Not Found\) http:\/\/127\.0\.0\.1:\d+\/app\/screens\/console\/(keystore|protocol)\.js/.test(e);
const realErrors = async (p) => (await pageErrors(p)).filter((e) => !probe404(e));

const srv = await startServer(siteDir, { api: () => ({ status: 404, json: { error: { code: 'not_found', message: 'no api here' } } }) });
const browser = await launchChrome(chrome);
async function setFile(p, file) {
  const doc = await p.cdp('DOM.getDocument', { depth: -1 });
  const { nodeId } = await p.cdp('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '.scr-lab input.lab-file' });
  await p.cdp('DOM.setFileInputFiles', { nodeId, files: [file] });
}
async function storageClean(p) {
  const s = await p.ev(`(async () => ({ ls: Object.keys(localStorage).map((k) => k + '=' + localStorage.getItem(k)).join('\\n'), ss: Object.keys(sessionStorage).map((k) => k + '=' + sessionStorage.getItem(k)).join('\\n'), idb: indexedDB.databases ? (await indexedDB.databases()).map((d) => d.name) : [] }))()`);
  const blob = `${s.ls}\n${s.ss}`;
  return { ok: !hashes.some((x) => blob.includes(x)) && !/\.example|0x1111|valueUsd/.test(blob) && !s.idb.length, s };
}

try {
  const p = await openPage(browser, { width: 390, height: 844, mobile: true, scale: 3, reducedMotion: true, shots, extraScript: SPY + fakeTelegram() });
  // ---------------------------------------------------------------- More -> Lab
  await p.go(`${srv.origin}/app/#/more`);
  check('More lists Policy Lab', await p.until('document.body.dataset.screen === "more" && /Policy Lab/.test(document.body.innerText) && /Replay your real history/.test(document.body.innerText)', 6000));
  await p.ev(`(() => { const e = [...document.querySelectorAll('.screen *')].find((x) => x.children.length === 0 && x.textContent.trim() === 'Policy Lab'); e && e.scrollIntoView({ block: 'center' }); return true; })()`);
  await p.shot('01-more-row');
  await p.ev(`(() => { const e = [...document.querySelectorAll('a,button,[role=button],.lw-row')].find((x) => /^Policy Lab/.test(x.textContent.trim())); if (!e) return false; e.click(); return true; })()`);
  check('the More row opens #/lab', await p.until(`document.body.dataset.screen === "lab" && Boolean(${SCR}) && location.hash === "#/lab"`, 6000));
  check('source picker: ledger file, paste, the Console note, the sample, and the privacy line', await p.until(`/Open ledger\\.jsonl/.test(${text}) && /Paste/.test(${text}) && /cannot be replayed/.test(${text}) && /Try it on a sample ledger/.test(${text}) && /never leave it/.test(${text})`));
  await p.shot('02-pick-source');

  // ---------------------------------------------------------------- the sample, replayed
  await p.ev(tapText('.scr-lab button', 'Try it on a sample ledger'));
  check('sample: written on the phone, labelled Sample, with its actions counted out of its entries (F8: "N payment actions of M entries")', await p.until(`/Sample ledger/.test(${text}) && /\\d+ payment actions of \\d+ entries/.test(${text}) && /exact · \\d+ approximate/.test(${text})`, 15000));
  check('sample: a first draft and the sample\'s own policy as "your policy now"', await p.ev(`/\\$5 a payment · \\$25 a day/.test(${text}) && /Sample policy: \\$10 a payment, \\$50 a day/.test(${text})`));
  await p.shot('03-sample-policies');
  const t0 = Date.now();
  await p.ev(tapText('.scr-lab button', 'Replay '));
  check('replay: the summary diff, from the engine\'s decisions', await p.until(`/would have been held for you \\(\\$/.test(${text}) && /Daily cap hit on/.test(${text}) && /refused/.test(${text})`, 20000));
  const ms = Date.now() - t0;
  check(`replay: under 10 s on the phone profile (${ms} ms, both policies)`, ms < 10000);
  check('summary tiles: paid, asked, held, refused, each against the record', await p.ev(`${SCR}.querySelectorAll('.lab-tile').length === 4 && /recorded/.test(${SCR}.querySelector('.lab-tile').textContent)`));
  check('fidelity: the sample\'s own policy reproduces every replayed decision', await p.ev(`(() => { const t = ${SCR}.querySelector('.lab-fid__v')?.textContent || ''; const m = /^(\\d+) of (\\d+)$/.exec(t); return Boolean(m && m[1] === m[2] && Number(m[2]) > 50); })()`), await p.ev(`${SCR}.querySelector('.lab-fid')?.textContent`));
  check('fidelity: the limits digest of every payment matches', await p.ev(`/Limits digest: (\\d+) of \\1 payments/.test(${text})`));
  await p.ev(`${SCR}.scrollTop = 0`);
  await p.shot('04-summary');
  // the chart
  await p.ev(scrollToText('Paid per day'));
  check('chart: every UTC day of the range (14, or 13 before today\'s first action), recorded and draft bars, the dashed limit, cap marks, a legend', await p.ev(`(() => { const n = ${SCR}.querySelectorAll('.lab-day').length; return n >= 13 && n <= 14 && ${SCR}.querySelectorAll('.lab-bar.is-rec').length === n && ${SCR}.querySelectorAll('.lab-bar.is-new').length === n; })() && Boolean(${SCR}.querySelector('.lab-cap')) && ${SCR}.querySelectorAll('.lab-capdot').length >= 1 && /Recorded/.test(${SCR}.querySelector('.lab-legend').textContent)`));
  await p.ev(`${SCR}.querySelectorAll('.lab-hit')[3].dispatchEvent(new PointerEvent('pointerenter'))`);
  check('chart: tapping a day updates the readout', await p.until(`${SCR}.querySelectorAll('.lab-day')[3].classList.contains('is-on') && /recorded \\$/.test(${SCR}.querySelector('.lab-readout').textContent)`));
  await p.shot('05-per-day-chart');
  const nDays = await p.ev(`${SCR}.querySelectorAll('.lab-day').length`);
  await p.ev(tapText('.scr-lab .lab-chartacts button', 'Table'));
  check('chart: the table view has a row per day', await p.until(`${SCR}.querySelectorAll('.lab-table tbody tr').length === ${nDays}`), await p.ev(`${SCR}.querySelectorAll('.lab-table tbody tr').length`));
  await p.ev(scrollToText('Paid per day'));
  await p.shot('06-per-day-table');
  await p.ev(tapText('.scr-lab .lab-chartacts button', 'Chart'));
  await p.until(`Boolean(${SCR}.querySelector('.lab-chart'))`);
  // the changes and filters
  await p.ev(scrollToText('What changes'));
  const counts = await p.ev(`(() => ${SCR}.querySelectorAll('.lab-act').length)()`);
  check('changes: a list of changed actions', counts > 5, counts);
  await p.shot('07-changes-all');
  await p.ev(tapText('.scr-lab .lab-filters .lw-seg__b', 'Refused'));
  check('filter Refused: every row ends Refused', await p.until(`(() => { const r = [...${SCR}.querySelectorAll('.lab-act')]; return r.length > 0 && r.every((x) => x.querySelectorAll('.lab-pill')[1].textContent === 'Refused'); })()`));
  await p.ev(scrollToText('What changes'));
  await p.shot('08-changes-refused');
  await p.ev(tapText('.scr-lab .lab-filters .lw-seg__b', 'Held'));
  check('filter Held: every row ends held or asked', await p.until(`(() => { const r = [...${SCR}.querySelectorAll('.lab-act')]; return r.length > 0 && r.every((x) => /Held for you|Asked you/.test(x.querySelectorAll('.lab-pill')[1].textContent)); })()`));
  await p.ev(tapText('.scr-lab .lab-filters .lw-seg__b', 'Kept'));
  check('filter Kept (not replayed): kept actions, or a plain line saying there are none', await p.until(`${SCR}.querySelectorAll('.lab-act').length > 0 || /Every action in this range was replayed/.test(${text})`));
  // Explain
  await p.ev(tapText('.scr-lab .lab-filters .lw-seg__b', 'Held'));
  await p.until(`${SCR}.querySelectorAll('.lab-act').length > 0`);
  await p.ev(`${SCR}.querySelector('.lab-act').click()`);
  check('Explain: recorded vs with this policy, the rule that decided and the exact setting line', await p.until(`/Explain this decision/.test(${sheet}) && /Why: the rule that decided/.test(${sheet}) && /Recorded/.test(${sheet}) && /With this policy/.test(${sheet}) && /\\d+  LEEWAY_[A-Z_]+=/.test(${sheet})`, 5000), await p.ev(sheet));
  check('Explain: the totals at that moment (UTC day)', await p.ev(`/Totals at that moment/.test(${sheet}) && /Spent today \\(UTC\\) before it/.test(${sheet}) && /Left today/.test(${sheet})`));
  await p.shot('09-explain', 500);
  await p.ev(`(() => { const e = [...document.querySelectorAll('.lw-sheet h4')].find((x) => /Totals/.test(x.textContent)); e && e.scrollIntoView({ block: 'start' }); return true; })()`);
  await p.shot('10-explain-totals', 300);
  await closeSheet(p);
  await p.ev(tapText('.scr-lab .lab-filters .lw-seg__b', 'Refused'));
  await p.until(`${SCR}.querySelectorAll('.lab-act').length > 0`);
  await p.ev(`${SCR}.querySelector('.lab-act').click()`);
  check('Explain a refusal: the denylist line of the draft', await p.until(`/denylist/i.test(${sheet}) && /LEEWAY_DENYLIST=promo\\.example/.test(${sheet})`, 5000), await p.ev(sheet));
  await p.shot('11-explain-refused', 500);
  await closeSheet(p);
  // honesty, apply
  await p.ev(scrollToText('What the replay cannot know'));
  check('honesty: what the replay assumes and cannot know', await p.ev(`/assumes an owner key/.test(${text}) && /Times are UTC/.test(${text})`));
  await p.shot('12-cannot-know');
  await p.ev(scrollToText('Apply'));
  check('Apply: copy the settings, a builder link, downloads, the summary; the Lab never changes your Leeway', await p.ev(`/Copy the settings/.test(${text}) && /Copy a Policy Builder link/.test(${text}) && /Download leeway\\.env/.test(${text}) && /Copy this summary/.test(${text}) && /never changes your Leeway/.test(${text}) && /LEEWAY_DENYLIST=promo\\.example/.test(${SCR}.querySelector('.lab-pre').textContent)`));
  check('Apply: no "Send to my Leeway" without a Console that takes a policy', await p.ev(`!/Send to my Leeway/.test(${text})`));
  await p.shot('13-apply');
  await p.ev(tapText('.scr-lab button', 'Copy the settings'));
  check('Copy the settings: confirmed in a toast', await p.until('/Settings copied|Select and copy it/.test(document.body.innerText)', 3000));
  // quick edit, replay again
  await p.ev(`${SCR}.scrollTop = 0`);
  await p.ev(tapText('.scr-lab button', 'Edit limits'));
  await p.until('Boolean(document.querySelector(".lw-sheet [data-key=LEEWAY_DAILY_LIMIT_USD]"))', 4000);
  await p.shot('14-quick-edit', 500);
  await p.ev('(() => { const i = document.querySelector(".lw-sheet [data-key=LEEWAY_DAILY_LIMIT_USD]"); i.value = "200"; const d = document.querySelector(".lw-sheet [data-key=LEEWAY_DENYLIST]"); d.value = ""; return true; })()');
  await p.ev(tapText('.lw-sheet button', 'Use these limits'));
  check('quick edit: the draft label follows the new limits and asks for a replay', await p.until(`/\\$5 a payment · \\$200 a day/.test(${text}) && /Replay \\d+ actions/.test(${text}) && !${SCR}.querySelector('.lab-sum')`, 4000));
  await p.ev(tapText('.scr-lab button', 'Replay '));
  check('replay again: no daily cap hit, no denylist refusal', await p.until(`Boolean(${SCR}.querySelector('.lab-sum')) && !/Daily cap hit/.test(${headText}) && !/denylisted host/.test(${headText})`, 20000), await p.ev(headText));
  await p.ev(`${SCR}.scrollTop = 0`);
  await p.shot('15-replay-again');

  // ---------------------------------------------------------------- a file, a tampered file
  await p.ev(tapText('.scr-lab button', 'Change'));
  await p.until(`/Open ledger\\.jsonl/.test(${text})`);
  await setFile(p, ledgerFile);
  check('ledger.jsonl from a file: verified on the phone', await p.until(`/Ledger file/.test(${text}) && /Verified/.test(${text}) && /ledger\\.jsonl · \\d+ payment actions/.test(${text})`, 10000));
  await p.shot('16-ledger-file');
  await p.ev(tapText('.scr-lab button', 'Change'));
  await p.until(`/Open ledger\\.jsonl/.test(${text})`);
  await setFile(p, badFile);
  check('a tampered ledger: Not replayed, with the entry where the chain breaks', await p.until(`/Not replayed/.test(${text}) && /breaks at entry/.test(${text}) && !${SCR}.querySelector('.lab-pols')`, 10000));
  await p.shot('17-tampered');
  const st = await storageClean(p);
  check('privacy: nothing from the ledger in localStorage, sessionStorage or IndexedDB', st.ok, JSON.stringify(st.s).slice(0, 300));

  // ---------------------------------------------------------------- Policy Builder -> Lab
  await p.go(`${srv.origin}/app/?fresh=1#/policy`); // a new document: the Lab mounts from the builder's link
  await p.until('document.body.dataset.screen === "policy" && Boolean(document.querySelector(".pb-lab"))', 6000);
  await p.ev('(() => { const b = document.querySelector(".pb-preset"); b && b.click(); return true; })()');
  await sleep(300);
  await p.ev('document.querySelector(".pb-lab").scrollIntoView({ block: "center" })');
  await p.shot('18-builder-button');
  await p.ev('document.querySelector(".pb-lab").click()');
  check('Policy Builder: "Test this policy on my history" opens the Lab (#/lab/p1.<token>, shown as #/lab) with that draft', await p.until(`document.body.dataset.screen === "lab" && location.hash === '#/lab' && /Draft ready/.test(${text}) && /from Policy Builder/.test(${text})`, 6000), await p.ev(`location.hash + ' ' + ${text}`));
  await p.shot('19-builder-draft-ready');
  await p.ev(tapText('.scr-lab button', 'Try it on a sample ledger'));
  await p.until(`/Sample ledger/.test(${text})`, 15000);
  check('the builder\'s draft is kept when the sample loads', await p.ev(`/from Policy Builder/.test(${text})`));
  await p.ev(tapText('.scr-lab button', 'Replay '));
  check('the builder\'s draft replays', await p.until(`Boolean(${SCR}.querySelector('.lab-sum'))`, 20000));
  await p.ev(`${SCR}.scrollTop = 0`);
  await p.shot('20-builder-draft-replayed');

  // ---------------------------------------------------------------- Insights -> Lab
  await p.go(`${srv.origin}/app/#/insights`);
  await p.until('document.body.dataset.screen === "insights"', 6000);
  await p.ev(tapText('.scr-insights button', 'See it with a sample'));
  await p.until('/Paid ·/i.test(document.querySelector(".scr-insights").innerText)', 10000);
  check('Insights: the sample is the Lab\'s sample (same fictional merchants)', await p.ev('(() => { const t = document.querySelector(".scr-insights").innerText; return /api\\.data\\.example|news\\.example/.test(t) && !/search\\.example\\.org|llm\\.example\\.io/.test(t); })()'));
  await p.ev(`(() => { const e = [...document.querySelectorAll('.scr-insights .lw-row')].find((x) => /Test a policy on this history/.test(x.textContent)); if (!e) return false; e.scrollIntoView({ block: 'center' }); return true; })()`);
  await p.shot('21-insights-row');
  await p.ev(tapText('.scr-insights .lw-row', 'Test a policy'));
  check('Insights: "Test a policy on this history" hands its ledger to the Lab', await p.until(`document.body.dataset.screen === "lab" && /Sample ledger/.test(${text}) && /\\d+ actions/.test(${text})`, 15000));
  await p.shot('22-from-insights');

  const net = await p.ev('window.__net');
  check('privacy: no POST, no /app-api call, no socket or beacon', !net.some((n) => n.method !== 'GET' || /app-api/.test(n.url) || n.via === 'ws' || n.via === 'beacon'), JSON.stringify(net.filter((n) => n.method !== 'GET' || /app-api/.test(n.url))));
  check('privacy: every request stays on the page\'s origin', !p.requests.some((u) => !u.startsWith(srv.origin) && !u.startsWith('data:') && !u.startsWith('blob:')), p.requests.filter((u) => !u.startsWith(srv.origin)).join(' '));
  check('no request to the server API at all', !srv.log.length, JSON.stringify(srv.log));
  const errs = await realErrors(p);
  check('no page errors and no CSP violations', !errs.length, errs.join(' | '));
  await p.close();

  // ---------------------------------------------------------------- desktop, motion on
  const d = await openPage(browser, { width: 1280, height: 860, mobile: false, scale: 1, reducedMotion: false, shots, extraScript: SPY });
  await d.go(`${srv.origin}/app/#/lab`);
  await d.until(`Boolean(${SCR}) && /Try it on a sample ledger/.test(${text})`);
  await sleep(700);
  check('desktop: the sample button is there', await d.ev(tapText('.scr-lab button', 'Try it on a sample ledger')));
  await d.until(`/Sample ledger/.test(${text})`, 15000);
  await d.ev(tapText('.scr-lab button', 'Replay '));
  check('desktop: the replay renders', await d.until(`Boolean(${SCR}.querySelector('.lab-sum'))`, 20000), await d.ev(text));
  await d.shot('23-desktop', 900);
  const de = await realErrors(d);
  check('desktop: no page errors', !de.length, de.join(' | '));
  await d.close();
} finally {
  await browser.close();
  srv.close();
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* held */ }
}
console.log(`\npolicy lab smoke: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
