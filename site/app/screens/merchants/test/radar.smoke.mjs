// x402 Radar hands-on smoke in headless Chromium at phone size (390x844) on the dev page with ?radar=1: the stub API
// (test/radar-demo.js) answers from the sample week the real radar.mjs recorded against mock merchants.
//   - the live card, every host A to Z with its status dot, cost, 7-day sparkline and "checked … ago";
//   - a sort chip reorders exactly as radar-model.js does and says it is not a rating; a filter narrows;
//   - a failing merchant is shown as failing; the Changes view lists the recorded events;
//   - a merchant: "Would Leeway pay this?" is leeway-mcp's own engine decision, the cost chart, an endpoint card per
//     endpoint with its probe strip, "Check this endpoint" routes to check?url=...;
//   - Watch / Stop watching call the API and the Watching view follows;
//   - ?radar=off falls back to the published index and says why;
//   - no uncaught error, no CSP violation, no request off the page's own origin, never the word "partner".
// Run: LEEWAY_CHROME=<chrome> node site/app/screens/merchants/test/radar.smoke.mjs [--shots <dir>]
import path from 'node:path';
import { startBrowser, sleep } from './_cdp.mjs';
import * as R from '../radar-model.js';
import * as M from '../model.js';
import { RADAR_SAMPLES } from './radar-samples.js';
import { createEngine } from '../../../engine/leeway-engine.js';

const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;
let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); };

const rows = RADAR_SAMPLES.summary.merchants;
const az = R.sortRows(rows, 'az').map((m) => m.host);
const titles = '[...document.querySelectorAll(".xp-rrow .xp-row__title")].map((e) => e.textContent)';
const click = (sel, txt) => `(() => { const b = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.textContent.trim().startsWith(${JSON.stringify(txt)})); if (!b) return false; b.click(); return true; })()`;
const B = await startBrowser({ shots });
try {
  await B.open('/app/screens/merchants/dev.html?radar=1');
  await B.waitFor(`document.querySelectorAll('.xp-rrow').length === ${rows.length}`);
  await sleep(600);
  check('F9: live probes: "x402 Market · live, unpaid probes"', /live, unpaid probes/.test(await B.text('.xp-kicker')));
  check(`the list shows all ${rows.length} hosts, A to Z`, (await B.ev(titles)).join() === az.join(), (await B.ev(titles)).join());
  check('the live card: "Live", the cadence and the last refresh minutes ago', /Live/.test(await B.text('.xp-live')) && /every 30 min/.test(await B.text('.xp-livecard')) && /Last refresh \d\d:\d\d UTC \((just now|\d+ min ago)\)/.test(await B.text('.xp-livecard .xp-index__meta')), await B.text('.xp-livecard'));
  const dots = await B.ev('[...document.querySelectorAll(".xp-rrow")].map((b) => [b.dataset.host, (b.querySelector(".xp-avatar .xp-dot").className.match(/xp-dot--(\\w+)/) || [])[1]])');
  check('every row has the status dot of its status', dots.every(([hst, tone]) => tone === R.STATUS_WORDS[rows.find((m) => m.host === hst).status].tone), JSON.stringify(dots));
  check('every row has a sparkline and a 28-cell ribbon', (await B.ev('[...document.querySelectorAll(".xp-rrow")].every((b) => b.querySelector(".xp-spark__svg") && b.querySelectorAll(".xp-spark__rib rect").length === 28)')));
  check('every row says when it was last checked', (await B.ev('[...document.querySelectorAll(".xp-rrow .xp-row__sub")].every((e) => /checked (just now|\\d+ min ago)/.test(e.textContent))')));
  const costs = await B.ev('[...document.querySelectorAll(".xp-rrow")].map((b) => [b.dataset.host, b.querySelector(".xp-row__price").textContent])');
  check('each row shows the cost the summary has', costs.every(([hst, c]) => c === R.costText(rows.find((m) => m.host === hst).cost)), JSON.stringify(costs));
  check('the count line says it is not ranked', /A to Z, not ranked/.test(await B.text('.xp-count')));
  const failing = rows.find((m) => m.status === 'failing');
  check(`${failing.host} is shown as failing`, (await B.ev(`document.querySelector('.xp-rrow[data-host="${failing.host}"]').textContent`)).includes('Failing now'));
  await B.shot('radar-01-list');
  await B.shot('radar-02-list-rows', { scroll: '.xp-sorts' });

  // sort and filter
  await B.ev(click('.xp-sorts .xp-chip', 'Cost, low first'));
  await sleep(250);
  check('"Cost, low first" orders as radar-model.js and says it is not a rating', (await B.ev(titles)).join() === R.sortRows(rows, 'cost').map((m) => m.host).join() && /not a rating/.test(await B.text('.xp-count')));
  await B.ev(click('.xp-chips .xp-chip', 'Valid now'));
  await sleep(250);
  const wantV = R.sortRows(R.filterRows(rows, { valid: true }), 'cost').map((m) => m.host);
  check(`"Valid now" shows the ${wantV.length} hosts valid on every endpoint`, (await B.ev(titles)).join() === wantV.join());
  await B.shot('radar-03-sorted-filtered', { scroll: '.xp-sorts' });
  await B.ev(click('.xp-chips .xp-chip', 'Valid now'));
  await B.ev(click('.xp-sorts .xp-chip', 'A to Z'));
  await sleep(200);

  // the Changes view
  await B.ev(click('.xp-seg__b', 'Changes'));
  await B.waitFor('document.querySelectorAll(".xp-event").length > 0');
  const nEv = RADAR_SAMPLES.events.events.length;
  check(`Changes lists the ${nEv} recorded events, newest first`, (await B.ev('document.querySelectorAll(".xp-event").length')) === nEv);
  check('a cost change is spelled out', /Terms changed/.test(await B.text('.xp-events')) && /cost per call/i.test(await B.text('.xp-events')), (await B.text('.xp-events')).slice(0, 300));
  await B.shot('radar-04-changes', { scroll: '.xp-seg' });

  // one merchant: gpu-index (recorded FLOPX answers), watched in the samples
  const host = 'gpu-index.example';
  await B.ev(click('.xp-seg__b', 'All'));
  await B.waitFor('document.querySelectorAll(".xp-rrow").length > 0');
  await B.ev(`document.querySelector('.xp-rrow[data-host="${host}"]').click(), true`);
  await B.waitFor('document.querySelector(".xp-verdict .xp-stamp")', 25_000);
  const d = RADAR_SAMPLES.merchants[host];
  const pick = R.pickForVerdict(d);
  const dec = M.defaultDecision(createEngine, { usd: pick.option.usd, host, payTo: pick.option.payTo });
  check(`${host}: the stamp is leeway-mcp's own decision (${dec.decision})`, (await B.text('.xp-verdict .xp-stamp')) === M.DECISION_WORDS[dec.decision].word, await B.text('.xp-verdict .xp-stamp'));
  const reasons = await B.ev('[...document.querySelectorAll(".xp-verdict .xp-reasons li")].map((e) => e.textContent)');
  check(`${host}: the reasons are the engine's, word for word`, reasons.join('|') === dec.reasons.join('|'), `${reasons.join('|')} vs ${dec.reasons.join('|')}`);
  check(`${host}: an endpoint card per endpoint, each with its probe strip`, (await B.ev('document.querySelectorAll(".xp-ep").length')) === d.endpoints.length && (await B.ev('[...document.querySelectorAll(".xp-ep")].every((c) => c.querySelectorAll(".xp-strip rect").length > 0)')));
  check(`${host}: the cost chart is drawn with its change marks`, (await B.ev('Boolean(document.querySelector(".xp-chart__line")?.getAttribute("d"))')) && (await B.ev('document.querySelectorAll(".xp-chart__chg").length')) >= 1);
  check(`${host}: "Watching this merchant" (watched in the samples)`, /Watching this merchant/.test(await B.text('.xp-watchcard')));
  await B.shot('radar-05-detail');
  await B.shot('radar-06-detail-chart', { scroll: '.xp-chart' });
  await B.shot('radar-07-detail-endpoint', { scroll: '.xp-ep' });
  await B.ev(click('.xp-ep .xp-btn', 'Check this endpoint'));
  const navs = await B.ev('window.__merchants.rec.navs');
  check('"Check this endpoint" routes to check?url=<the endpoint>', navs[navs.length - 1] === R.checkRoute(d.endpoints[0].key), navs[navs.length - 1]);

  // watch / stop watching
  await B.ev(click('.xp-watchcard .xp-btn', 'Stop watching'));
  await B.waitFor('/Watch this merchant/.test(document.querySelector(".xp-watchcard").textContent) && !/Watching this/.test(document.querySelector(".xp-watchcard").textContent)');
  let calls = await B.ev('window.__merchants.radarCalls.map((c) => c.join(" "))');
  check('"Stop watching" sends DELETE watches/<host>', calls.includes(`DELETE watches/${host}`), calls.join(', '));
  await B.ev(click('.xp-watchcard .xp-btn', 'Watch this merchant'));
  await B.waitFor('/Watching this merchant/.test(document.querySelector(".xp-watchcard").textContent)');
  calls = await B.ev('window.__merchants.radarCalls.map((c) => c.join(" "))');
  check('"Watch this merchant" sends POST watches', calls.includes('POST watches'));
  check('the alert state is shown (on, last alert delivered)', /On: a message when a watched merchant changes/.test(await B.text('.xp-watchcard')));
  await B.shot('radar-08-watch');
  await B.ev('document.querySelector(".xp-back").click(), true');
  await B.waitFor('document.querySelectorAll(".xp-rrow").length > 0');
  await B.ev(click('.xp-seg__b', 'Watching'));
  await B.waitFor('/You watch 2 of at most 20/.test(document.body.textContent)');
  check('the Watching view lists the watched merchants', (await B.ev(titles)).join() === ['gpu-index.example', 'search-agent.example'].join(), (await B.ev(titles)).join());
  await B.shot('radar-09-watching');

  // a failing merchant's detail
  await B.ev(click('.xp-seg__b', 'All'));
  await B.waitFor('document.querySelectorAll(".xp-rrow").length > 0');
  await B.ev(`document.querySelector('.xp-rrow[data-host="${failing.host}"]').click(), true`);
  await B.waitFor('document.querySelector(".xp-verdict .xp-stamp")', 25_000);
  check(`${failing.host}: "Refuses" with the reason, the failure shown as failed`, (await B.text('.xp-verdict .xp-stamp')) === 'Refuses' && /The last check/.test(await B.text('.xp-ep')));
  await B.shot('radar-10-detail-failing');

  const body = await B.ev('document.body.innerText');
  check('never the word "partner", no price/ROI talk on screen', !/partner|\bprice|\bROI\b|profit/i.test(body), (body.match(/.{0,30}(partner|price|ROI|profit).{0,30}/i) || [])[0]);
  let errs = await B.ev('window.__errs'), csp = await B.ev('window.__csp');
  check('no uncaught error, no CSP violation (radar)', !errs.length && !csp.length, [...errs, ...csp].join(' | '));

  // kill switch: the published index, and why
  // review 18ba F9: the sample says it is a sample; "live" and "right now" belong to live probes only
  await B.open('/app/screens/merchants/dev.html?radar=sample');
  await B.waitFor('!!document.querySelector(".xp-livecard")', 15000);
  check('F9: sample data: "x402 Market · sample data", no "live" or "right now" in the head', /x402 Market · sample data/.test(await B.text('.xp-kicker')) && !/\blive\b|right now/i.test(await B.text('.xp-head')) && /Sample/.test(await B.text('.xp-live')), await B.text('.xp-head'));
  await B.shot('radar-sample-head');
  await B.open('/app/screens/merchants/dev.html?radar=off');
  await B.waitFor('document.querySelectorAll(".xp-row").length > 5');
  check('?radar=off: the published index with "Live x402 Market: off on this server"', /Live x402 Market: off on this server/.test(await B.text('.xp-radar-off')) && !(await B.ev('document.querySelector(".xp-rrow")')));
  await B.shot('radar-11-off-fallback');
  errs = await B.ev('window.__errs'); csp = await B.ev('window.__csp');
  check('no uncaught error, no CSP violation (fallback)', !errs.length && !csp.length, [...errs, ...csp].join(' | '));
  check('no request off the page\'s own origin', !B.foreign.length, B.foreign.join(' '));
} catch (e) {
  check('smoke run', false, e.stack);
} finally {
  await B.close();
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
