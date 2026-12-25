// Verify screen hands-on smoke test in headless Chromium at phone size (390x844) on the dev page (stub ctx):
//   - the three samples (made by the engine on the page): clean is "Intact" with the same verifyLedgerFull as Node,
//     an edited amount is "Broken" at the exact entry with the raw line shown, a cut tail is "Rewound";
//   - every tab (totals, timeline, approvals, sessions, entries) renders the sample's data;
//   - a pasted ledger (generated, tampered) gives the first broken entry leeway-mcp's server gives;
//   - an export and its signed manifest written by the real server/src verify "Valid" with the pinned key, and the
//     same file with one byte changed is "Invalid", check for check as the server says;
//   - a receipt (Leeway Verified attestation) written by the real server verifies with the same checks;
//   - no uncaught error, no CSP violation, no request at all beyond the page's own files.
// The server side runs in child processes with a scratch HOME (test/_server.mjs).
// Run: LEEWAY_CHROME=<chrome> node site/app/screens/verify/test/browser.smoke.mjs [--shots <dir>]
import fs from 'node:fs';
import path from 'node:path';
import { startBrowser, sleep } from '../../merchants/test/_cdp.mjs';
import { serverJob, scratchRoot } from './_server.mjs';
import { makeLedger, textOf, headOf, cases } from './gen.mjs';
import * as V from '../model.js';
import { createLedgerTools } from '../ledger-tools.js';
import { sampleLedger } from '../sample.js';

const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;
let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${String(extra).slice(0, 600)}` : ''}`); };
const NOW = Date.UTC(2026, 11, 20, 12);
const tmp = scratchRoot('smoke');
const server = (job) => serverJob(tmp, job);

// the server side, first: a tampered ledger to paste, an export with a signed manifest, a receipt
const pasteCase = cases({ seeds: 1 }).find((c) => c.id.endsWith('edited'));
const L = makeLedger({ seed: 'smoke', n: 18 });
const ledgerText = textOf(L);
const [sLedger, made, rc] = await Promise.all([
  server({ mode: 'ledger', ledger: pasteCase.ledger, head: pasteCase.head, now: NOW }),
  server({ mode: 'make', ledger: ledgerText, head: headOf(L.at(-1)), now: NOW, formats: [{ format: 'csv' }] }),
  server({ mode: 'receipts', now: NOW }),
]);
for (const [n, r] of [['ledger', sLedger], ['make', made], ['receipts', rc]]) if (r.error) check(`server ${n} job ran`, false, r.error);

const stamps = (B) => B.ev('[...document.querySelectorAll(".xp-result .xp-stamp")].map((e) => e.textContent)');
const clearFiles = (B) => B.ev('(() => { let b; while ((b = document.querySelector(".xp-file .xp-copy"))) b.click(); return true; })()');
const resultOf = (B) => B.ev('JSON.parse(JSON.stringify(window.__verify.screen.result, (k, v) => (k === "tools" || k === "server" || k === "view" ? undefined : v)))');
const B = await startBrowser({ shots });
try {
  await B.open('/app/screens/verify/dev.html');
  await B.waitFor('window.__verify && document.querySelectorAll(".xp-samples .xp-chip").length === 3');
  check('the screen mounts with the input card and three samples', (await B.text('.xp-title')).includes('not the story') && (await B.ev('document.querySelector(".xp-go").disabled')) === true);
  await B.shot('verify-01-start');

  // 1. clean sample
  await B.ev('document.querySelectorAll(".xp-samples .xp-chip")[0].click(), true');
  await B.waitFor('document.querySelector(".xp-result .xp-stamp")', 30_000);
  const clean = await B.ev('(() => { const r = window.__verify.screen.result; const td = new TextDecoder(); const f = window.__verify.screen.files; return { at: r.at, ledger: td.decode(f[0].bytes), head: f[1] ? td.decode(f[1].bytes) : null, verify: r.server.verify, entries: r.entries, view: { approvals: r.view.approvals.length, sessions: r.view.sessions.length, assets: r.view.byAsset.map((g) => g.key), days: r.view.timeline.length, rows: r.view.rows.length } }; })()');
  const nodeClean = V.verifyLedger(createLedgerTools, { ledger: clean.ledger, head: clean.head, now: clean.at });
  const nodeSample = sampleLedger(clean.at);
  check('clean sample: "Intact", 14 entries', (await stamps(B))[0] === 'Intact' && clean.entries === 14, `${await stamps(B)} ${clean.entries}`);
  check('clean sample: verifyLedgerFull in the page is the one Node computes on the same bytes', JSON.stringify(clean.verify) === JSON.stringify(nodeClean.server.verify) && nodeClean.ok);
  check('clean sample: the page made the same ledger shape as sample.js in Node (14 entries, same kinds)', nodeSample.ledger.trim().split('\n').map((l) => JSON.parse(l).kind).join() === clean.ledger.trim().split('\n').map((l) => JSON.parse(l).kind).join());
  const bars = await B.ev('[...document.querySelectorAll(".xp-pane .xp-card")].find((c) => c.querySelector(".xp-kicker")?.textContent === "By asset").querySelectorAll(".xp-bar").length');
  check('totals tab: by asset, by chain, by merchant', bars === clean.view.assets.length && (await B.text('.xp-pane')).includes('By chain') && (await B.text('.xp-pane')).includes('By merchant'));
  await B.shot('verify-02-clean');
  await B.shot('verify-03-totals', { scroll: '.xp-seg--tabs' });
  const tab = (label) => B.ev(`[...document.querySelectorAll('.xp-seg--tabs .xp-seg__b')].find((b) => b.textContent === ${JSON.stringify(label)}).click(), true`);
  await tab('Timeline'); await sleep(120);
  check(`timeline tab: ${clean.view.days} day(s)`, (await B.ev('document.querySelectorAll(".xp-pane .xp-day").length')) === clean.view.days);
  await tab('Approvals'); await sleep(120);
  const pills = await B.ev('[...document.querySelectorAll(".xp-pane .xp-ep__head .xp-pill")].map((e) => e.textContent)');
  check('approvals tab: one approved and one denied approval, with their steps', clean.view.approvals === 2 && pills.includes('approved') && pills.includes('denied') && (await B.ev('document.querySelectorAll(".xp-pane .xp-step").length')) >= 4, pills.join());
  await B.shot('verify-04-approvals', { scroll: '.xp-seg--tabs' });
  await tab('Sessions'); await sleep(120);
  check('sessions tab: the budget session and its spends', (await B.ev('document.querySelectorAll(".xp-pane .xp-card").length')) === clean.view.sessions && (await B.text('.xp-pane')).includes('weather.example.com'));
  await tab('Entries'); await sleep(120);
  check(`entries tab: ${clean.view.rows} rows, newest first`, (await B.ev('document.querySelectorAll(".xp-pane .xp-entry").length')) === clean.view.rows && (await B.ev('document.querySelector(".xp-pane .xp-entry__seq").textContent')) === `#${clean.view.rows}`);

  // 2. tampered and cut samples
  await B.ev('document.querySelectorAll(".xp-samples .xp-chip")[1].click(), true');
  await B.waitFor('document.querySelector(".xp-result .xp-stamp") && document.querySelector(".xp-result .xp-stamp").textContent !== "Intact"', 30_000);
  check('one amount edited: "Broken" at entry #9, the raw line shown', (await stamps(B))[0] === 'Broken' && (await B.text('.xp-error .xp-kicker')) === 'First broken entry · #9' && (await B.text('.xp-raw')).includes('"seq":9'), `${await stamps(B)} ${await B.text('.xp-error .xp-kicker')}`);
  await tab('Entries'); await sleep(120);
  check('entries tab marks every row after the break', (await B.ev('document.querySelectorAll(".xp-pane .xp-entry.is-bad").length')) === 14 - 8);
  await B.ev('window.scrollTo(0, 0), true');
  await B.shot('verify-05-broken', { scroll: '.xp-result' });
  await B.ev('document.querySelectorAll(".xp-samples .xp-chip")[2].click(), true');
  await B.waitFor('document.querySelector(".xp-result .xp-stamp") && document.querySelector(".xp-result .xp-stamp").textContent === "Rewound"', 30_000);
  check('tail cut off: "Rewound", the head marker does not match', (await B.text('.xp-result')).includes('does not match'));
  await B.shot('verify-06-rewound', { scroll: '.xp-result' });

  // 3. paste a generated, tampered ledger and its head marker
  await clearFiles(B);
  await B.ev(`(() => { const t = document.querySelector('.xp-paste'); t.value = ${JSON.stringify(pasteCase.ledger)}; [...document.querySelectorAll('.xp-btn--sm')].find((b) => b.textContent === 'Add pasted text').click(); t.value = ${JSON.stringify(pasteCase.head)}; [...document.querySelectorAll('.xp-btn--sm')].find((b) => b.textContent === 'Add pasted text').click(); return true; })()`);
  const kinds = await B.ev('[...document.querySelectorAll(".xp-file__kind")].map((e) => e.textContent.split(" · ")[0])');
  check('pasted text is recognised as a ledger and a head marker', kinds.length === 2 && kinds.join('|') === [V.KINDS.ledger, V.KINDS.head].join('|'), kinds.join('|'));
  await B.ev('document.querySelector(".xp-go").click(), true');
  await B.waitFor('window.__verify.screen.result && window.__verify.screen.result.kind === "ledger"', 30_000);
  const pasted = await B.ev('window.__verify.screen.result.server.verify'); // file: the path differs (in-memory vs scratch)
  check(`pasted ledger (${pasteCase.id}): the server's verdict, word for word, first break #${sLedger.verify?.firstBadSeq}`, JSON.stringify({ ...pasted, file: null }) === JSON.stringify({ ...sLedger.verify, file: null }) && (await B.text('.xp-error .xp-kicker')) === `First broken entry · #${sLedger.verify?.firstBadSeq}`, `${JSON.stringify(pasted)} vs ${JSON.stringify(sLedger.verify)}`);

  // 4. an export with its signed manifest and the ledger copy, made by the real server
  const m = made.made?.[0];
  if (m) {
    await clearFiles(B);
    const at = Date.now();
    const sv = await server({ mode: 'verify-export', now: at, items: [
      { manifest: m.manifest, file: m.file, key: made.fingerprint, ledger: ledgerText },
      { manifest: m.manifest, file: flipB64(m.file), key: made.fingerprint, ledger: ledgerText },
    ] });
    const addFiles = (file) => B.ev(`(() => { const s = window.__verify.screen; const b = (x) => Uint8Array.from(atob(x), (c) => c.charCodeAt(0));
      s.add('ledger-export.csv', b(${JSON.stringify(file)})); s.add('ledger-export.csv.manifest.json', ${JSON.stringify(m.manifest)}); s.add('ledger.jsonl', ${JSON.stringify(ledgerText)});
      const k = document.querySelector('.xp-key'); k.value = ${JSON.stringify(made.fingerprint)}; return true; })()`);
    await addFiles(m.file);
    await B.ev('document.querySelector(".xp-go").click(), true');
    await B.waitFor('window.__verify.screen.result && window.__verify.screen.result.kind === "export"', 30_000);
    let r = await resultOf(B);
    const statuses = (x) => (x?.checks ?? []).map((c) => `${c.id}:${c.status}`).join(' ');
    check('export + signed manifest + ledger copy, pinned key: "Valid"', (await stamps(B))[0] === 'Valid' && r.verdict === 'valid', `${await stamps(B)} ${statuses(r)}`);
    check('  every check is the server\'s (verifyExportManifest)', statuses(r) === statuses(sv.res?.[0]) && r.verdict === sv.res?.[0]?.verdict, `${statuses(r)} vs ${statuses(sv.res?.[0])}`);
    await B.shot('verify-07-export-valid', { scroll: '.xp-result' });
    await clearFiles(B);
    await addFiles(flipB64(m.file));
    await B.ev('document.querySelector(".xp-go").click(), true');
    await B.waitFor('window.__verify.screen.result && window.__verify.screen.result.kind === "export"', 30_000);
    r = await resultOf(B);
    check('the same export with one byte changed: "Invalid", as the server says', (await stamps(B))[0] === 'Invalid' && statuses(r) === statuses(sv.res?.[1]), `${statuses(r)} vs ${statuses(sv.res?.[1])}`);
    await B.shot('verify-08-export-invalid', { scroll: '.xp-result' });
  }

  // 5. a receipt written by the real server, with the key document and the ledger
  if (rc.attestations) {
    await clearFiles(B);
    const at = Date.now();
    const sr = await server({ mode: 'verify-receipt', now: at, items: [{ doc: rc.attestations[1], key: rc.ownerFp, keys: rc.keys, ledger: rc.ledger }] });
    await B.ev(`(() => { const s = window.__verify.screen; s.add('receipt.json', ${JSON.stringify(rc.attestations[1])}); s.add('leeway-verified.json', ${JSON.stringify(rc.keys)}); s.add('ledger.jsonl', ${JSON.stringify(rc.ledger)});
      document.querySelector('.xp-key').value = ${JSON.stringify(rc.ownerFp)}; return true; })()`);
    await B.ev('document.querySelector(".xp-go").click(), true');
    await B.waitFor('window.__verify.screen.result && window.__verify.screen.result.doc', 30_000);
    const r = await resultOf(B);
    const st = (x) => (x?.checks ?? []).map((c) => `${c.id}:${c.status}`).join(' ');
    check('receipt + key document + ledger: the server\'s checks and verdict', st(r) === st(sr.res?.[0]) && r.verdict === sr.res?.[0]?.verdict && r.doc === 'receipt', `${r.verdict} ${st(r)} vs ${sr.res?.[0]?.verdict} ${st(sr.res?.[0])}`);
    check('receipt: what the issuer signed is shown (entry, amount, hash)', /Entry hash/.test(await B.text('.xp-result')) && /#\d+/.test(await B.text('.xp-result')));
    await B.shot('verify-09-receipt', { scroll: '.xp-result' });
  }

  const errs = await B.ev('window.__errs'), csp = await B.ev('window.__csp');
  check('no uncaught error, no CSP violation', !errs.length && !csp.length, [...errs, ...csp].join(' | '));
  check('no request off the page\'s own origin', !B.foreign.length, B.foreign.join(' '));
  await B.ev('window.__verify.screen.unmount(), true');
  check('unmount empties the screen and drops its scope class', (await B.ev('document.getElementById("root").children.length')) === 0 && !(await B.ev('document.getElementById("root").classList.contains("scr-verify")')));
} catch (e) {
  check('smoke run', false, e.stack);
} finally {
  await B.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;

function flipB64(b64) {
  const b = Buffer.from(b64, 'base64');
  const i = b.indexOf(Buffer.from('0.'));
  b[i >= 0 ? i : b.length >> 1] ^= 1;
  return b.toString('base64');
}
