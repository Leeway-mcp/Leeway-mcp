// Merchant Explorer hands-on smoke test in headless Chromium at phone size (390x844) on the dev page (stub ctx, the
// index file the site publishes, same origin):
//   - the list shows every host of the index, A to Z, with the index facts (hosts, endpoints, build date, staleness);
//   - search, a network filter and a price filter narrow it exactly as model.js does in Node;
//   - a merchant Leeway pays in: the engine's decision on screen is the one leeway-mcp's engine gives in Node;
//   - a merchant with no option Leeway pays: "Refuses" and why; "Check this merchant" routes to check?url=...;
//   - back returns to the list; no uncaught error, no CSP violation, no request off the page's own origin.
// Run: LEEWAY_CHROME=<chrome> node site/app/screens/merchants/test/browser.smoke.mjs [--shots <dir>]
import fs from 'node:fs';
import path from 'node:path';
import { startBrowser, siteDir, sleep } from './_cdp.mjs';
import * as M from '../model.js';
import { createLedgerTools } from '../../verify/ledger-tools.js';
import { createEngine } from '../../../engine/leeway-engine.js';

const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;
let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); };

const index = JSON.parse(fs.readFileSync(path.join(siteDir, 'x402-index', 'index.json'), 'utf8'));
const list = M.merchantsOf(index);
const T = createLedgerTools({});
const tables = { pins: T.mod('data.js').X402_USDC, networks: T.mod('x402-networks.js').X402_NETWORKS };
const payable = list.find((m) => m.endpoints.some((e) => e.options.some((o) => M.optionVerdict(o, tables, { version: e.lastProbe.version }).payable)));
const unpayable = list.find((m) => m.endpoints.some((e) => e.options.length) && !m.endpoints.some((e) => e.options.some((o) => M.optionVerdict(o, tables, { version: e.lastProbe.version }).payable)));
// review 18ba F9: tunnel and dynamic-DNS hosts are hidden by default; the list shows the rest
const visible = list.filter((m) => !M.isTemporaryHost(m.host));
const temps = list.length - visible.length;
const B = await startBrowser({ shots });
try {
  await B.open('/app/screens/merchants/dev.html');
  await B.waitFor(`document.querySelectorAll('.xp-row').length === ${visible.length}`);
  await B.waitFor('!document.querySelector(".xp-seg__b[disabled]")', 20_000); // the engine tables are in
  const hosts = await B.ev('[...document.querySelectorAll(".xp-row__title")].map((e) => e.textContent)');
  check(`the list shows the ${visible.length} lasting hosts of the index, A to Z (${temps} temporary hosts hidden)`, hosts.join() === visible.map((m) => m.host).join() && [...hosts].sort().join() === hosts.join());
  const stats = await B.ev('[...document.querySelectorAll(".xp-stat__v")].map((e) => e.textContent)');
  check('the index card: hosts and endpoints from the file', stats[0] === String(list.length) && stats[1] === String(index.endpoints.length), stats.join());
  const f = M.freshness(index);
  check('the build date and, when older than 8 days, the staleness note', (await B.text('.xp-index__meta')).includes('method') && (!f.stale || /Older than 8 days/.test(await B.text('.xp-note--hold'))));
  check('F9: an index older than 8 days says "Snapshot from <date>" and never "live" or "right now"', !f.stale || (/^x402 index · snapshot from \d/.test(await B.text('.xp-kicker')) && /^Snapshot from /.test(await B.text('.xp-index__meta')) && /may have changed since/.test(await B.text('.xp-lede')) && !/\blive\b|right now/i.test(await B.text('.xp-head'))), await B.text('.xp-head'));
  check(`F9: the count line says ${temps} temporary hosts are hidden`, temps === 0 || new RegExp(`${temps} temporary hosts? hidden`).test(await B.text('.xp-count')), await B.text('.xp-count'));
  if (temps) {
    await B.ev(`[...document.querySelectorAll('.xp-chip')].find((b) => b.textContent.startsWith('Temporary hosts')).click(), true`);
    await B.waitFor(`document.querySelectorAll('.xp-row').length === ${list.length}`);
    check('F9: "Temporary hosts" shows them too', (await B.ev('[...document.querySelectorAll(".xp-row__title")].map((e) => e.textContent)')).join() === list.map((m) => m.host).join());
    await B.ev(`[...document.querySelectorAll('.xp-chip')].find((b) => b.textContent.startsWith('Temporary hosts')).click(), true`);
    await B.waitFor(`document.querySelectorAll('.xp-row').length === ${visible.length}`);
  }
  check('the count line says it is not ranked', /A to Z, not ranked/.test(await B.text('.xp-count')));
  await B.shot('merchants-01-list');

  // search
  await B.ev(`(() => { const i = document.querySelector('.xp-search__in'); i.value = 'hugen'; i.dispatchEvent(new Event('input')); })(), true`);
  await sleep(150);
  const wantQ = M.filterMerchants(list, { q: 'hugen', hideTemporary: true }, tables).map((m) => m.host);
  check(`search "hugen" shows ${wantQ.length} hosts, the same as model.js`, (await B.ev('[...document.querySelectorAll(".xp-row__title")].map((e) => e.textContent)')).join() === wantQ.join());
  await B.ev(`(() => { const i = document.querySelector('.xp-search__in'); i.value = ''; i.dispatchEvent(new Event('input')); })(), true`);
  // network filter
  const net = M.networkCounts(list).find((n) => n.label === 'Solana') ?? M.networkCounts(list)[0];
  await B.ev(`[...document.querySelectorAll('.xp-chip')].find((b) => b.textContent.startsWith(${JSON.stringify(`${net.label} ·`)})).click(), true`);
  await sleep(200);
  const wantN = M.filterMerchants(list, { network: net.id, hideTemporary: true }, tables).map((m) => m.host);
  check(`the ${net.label} filter shows ${wantN.length} hosts`, (await B.ev('[...document.querySelectorAll(".xp-row__title")].map((e) => e.textContent)')).join() === wantN.join() && wantN.length === net.n);
  await B.shot('merchants-02-filter-network');
  await B.ev(`[...document.querySelectorAll('.xp-chip')].find((b) => b.textContent === 'All networks').click(), true`);
  await sleep(150);
  // price filter
  await B.ev(`[...document.querySelectorAll('.xp-seg__b')].find((b) => b.textContent === '≤ $0.01').click(), true`);
  await sleep(200);
  const wantP = M.filterMerchants(list, { maxUsd: 0.01, hideTemporary: true }, tables).map((m) => m.host);
  check(`the ≤ $0.01 filter shows ${wantP.length} hosts`, (await B.ev('[...document.querySelectorAll(".xp-row__title")].map((e) => e.textContent)')).join() === wantP.join() && wantP.length < visible.length);
  await B.ev(`[...document.querySelectorAll('.xp-seg__b')].find((b) => b.textContent === 'Any cost').click(), true`);
  await sleep(150);

  // a merchant Leeway pays in
  await B.ev(`[...document.querySelectorAll('.xp-row')].find((b) => b.querySelector('.xp-row__title').textContent === ${JSON.stringify(payable.host)}).click(), true`);
  await B.waitFor('document.querySelector(".xp-verdict .xp-stamp")');
  let pick = null;
  for (const ep of payable.endpoints) for (const o of ep.options) { const v = M.optionVerdict(o, tables, { version: ep.lastProbe.version }); if (v.payable && !pick) pick = { ep, o, v }; }
  const d = M.defaultDecision(createEngine, { usd: pick.v.usd, host: payable.host, payTo: pick.o.payTo });
  const words = M.DECISION_WORDS[d.decision];
  const reasons = await B.ev('[...document.querySelectorAll(".xp-verdict .xp-reasons li")].map((e) => e.textContent)');
  check(`${payable.host}: the stamp is "${words.word}", leeway-mcp's own decision (${d.decision})`, (await B.text('.xp-verdict .xp-stamp')) === words.word);
  check(`${payable.host}: the reasons on screen are the engine's, word for word`, reasons.join('|') === d.reasons.join('|'), `${reasons.join('|')} vs ${d.reasons.join('|')}`);
  check(`${payable.host}: every endpoint is listed with its options`, (await B.ev('document.querySelectorAll(".xp-ep").length')) === payable.endpoints.length);
  await B.shot('merchants-03-detail-pays');
  await B.shot('merchants-04-detail-endpoints', { scroll: '.xp-ep' });
  await B.ev('document.querySelector(".xp-verdict .xp-btn--gold").click(), true');
  const navs = await B.ev('window.__merchants.rec.navs');
  check('"Check this merchant" routes to check?url=<the endpoint>', navs.at(-1) === M.checkRoute(pick.ep.key), navs.at(-1));
  // back
  await B.ev('document.querySelector(".xp-back").click(), true');
  await B.waitFor(`document.querySelectorAll('.xp-row').length === ${visible.length}`);
  check('back returns to the full list', true);

  // a merchant Leeway does not pay in
  if (unpayable) {
    await B.ev(`[...document.querySelectorAll('.xp-row')].find((b) => b.querySelector('.xp-row__title').textContent === ${JSON.stringify(unpayable.host)}).click(), true`);
    await B.waitFor('document.querySelector(".xp-verdict .xp-stamp")');
    check(`${unpayable.host}: "Refuses", no option Leeway pays in, and why`, (await B.text('.xp-verdict .xp-stamp')) === 'Refuses' && /not an asset Leeway pays|scheme|Leeway pays/.test(await B.text('.xp-verdict')));
    await B.shot('merchants-05-detail-refuses');
  }
  const errs = await B.ev('window.__errs'), csp = await B.ev('window.__csp');
  check('no uncaught error, no CSP violation', !errs.length && !csp.length, [...errs, ...csp].join(' | '));
  check('no request off the page\'s own origin', !B.foreign.length, B.foreign.join(' '));
} catch (e) {
  check('smoke run', false, e.stack);
} finally {
  await B.close();
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
