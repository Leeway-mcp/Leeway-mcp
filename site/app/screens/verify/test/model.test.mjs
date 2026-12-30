// Verify model: what a file is (from its content), which check a set of files gets, the verdict words, the rows an
// export states, the CSV split, and the totals, timeline, approvals and sessions of the sample ledger (made by the
// engine). Server parity is test/parity.test.mjs; this is the screen's own logic.
// Run: node site/app/screens/verify/test/model.test.mjs
import * as V from '../model.js';
import { createLedgerTools } from '../ledger-tools.js';
import { sampleLedger, tamperedSample, cutSample } from '../sample.js';
import { makeLedger, textOf, headOf } from './gen.mjs';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 500)}` : ''}`); if (cond) passed++; else failed++; };
const NOW = Date.UTC(2026, 11, 24, 18);

/* detect */
const L = makeLedger({ seed: 'model', n: 12 });
const ledger = textOf(L), head = headOf(L.at(-1));
const T = createLedgerTools({ now: NOW, files: { [V.ledgerPaths(createLedgerTools).log]: ledger, [V.ledgerPaths(createLedgerTools).head]: head } });
const E = T.ledgerexport;
const ex = (format) => { const r = E.exportLedger({ format, now: NOW }); return { data: r.data, manifest: JSON.stringify(E.signManifest(E.buildManifest(r.export, typeof r.data === 'string' ? Buffer.from(r.data) : r.data, { format, now: NOW }), null)) }; };
const csv = ex('csv'), json = ex('json'), nd = ex('ndjson'), pdf = ex('pdf');
const cases = [
  ['ledger', ledger], ['ledger', `\ufeff${ledger}`], ['ledger', `{"seq":1,"prev":"x","hash":"y"`.concat('\n', ledger.split('\n')[1])], ['head', head],
  ['manifest', csv.manifest], ['export-csv', csv.data], ['export-json', json.data], ['export-ndjson', nd.data], ['export-pdf', pdf.data],
  ['receipt', JSON.stringify({ payload: { type: 'leeway.verified.attestation' } })], ['statement', JSON.stringify({ payload: { type: 'leeway.verified.statement' } })], ['keys', JSON.stringify({ payload: { type: 'leeway.verified.keys' } })],
  ['unknown', ''], ['unknown', '   \n'], ['unknown', 'hello'], ['unknown', '{"a":1}'], ['unknown', '[1,2]'], ['unknown', new Uint8Array([0xff, 0xfe, 0x00])],
];
for (const [want, input] of cases) check(`detect: ${want} (${typeof input === 'string' ? JSON.stringify(input.slice(0, 30)) : `${input.length} bytes`}…)`, V.detect(input) === want, V.detect(input));

/* planOf */
const f = (kind) => ({ name: kind, bytes: new Uint8Array([1]), kind });
const plan = (...k) => V.planOf(k.map(f)).plan;
check('planOf: a manifest makes it an export check, with or without the ledger', plan('manifest', 'export-csv') === 'export' && plan('ledger', 'manifest', 'export-json') === 'export');
check('planOf: a manifest without the export file says what is missing', V.planOf([f('manifest')]).missing.length === 1);
check('planOf: a receipt or a statement is a receipt check (the ledger is used with it)', plan('receipt') === 'receipt' && plan('ledger', 'statement') === 'receipt' && V.planOf([f('ledger'), f('receipt')]).ledger);
check('planOf: a ledger, with or without its head marker', plan('ledger') === 'ledger' && V.planOf([f('head'), f('ledger')]).head);
check('planOf: an export alone is only a claim', plan('export-csv') === 'export-only' && /manifest/.test(V.planOf([f('export-csv')]).missing[0]));
check('planOf: nothing usable', plan() === 'none' && plan('head') === 'none' && plan('unknown') === 'none');

/* claimedRows and csvFields */
const rowsOf = (x) => V.claimedRows(x).rows.map((r) => String(r.seq)).join();
const want = L.map((e) => String(e.seq)).join();
check('claimedRows reads the rows of a CSV, JSON and NDJSON export', rowsOf(csv.data) === want && rowsOf(json.data) === want && rowsOf(nd.data) === want, `${rowsOf(csv.data)} | ${rowsOf(json.data)} | ${rowsOf(nd.data)}`);
check('claimedRows of a PDF or junk: no rows, no throw', V.claimedRows(pdf.data).rows.length === 0 && V.claimedRows('{"header":{},"rows":5,"columns":[]}').rows.length === 0);
check('csvFields: quotes, doubled quotes, commas in cells, empty cells', JSON.stringify(V.csvFields('a,"b,c","d ""e""",,f')) === JSON.stringify(['a', 'b,c', 'd "e"', '', 'f']));

/* verdicts on the sample (made by the engine, as on the screen) */
const s = sampleLedger(NOW);
const run = (x, h = x.head) => V.verifyLedger(createLedgerTools, { ledger: x.ledger, head: h, now: NOW });
const ok = run(s), bad = run(tamperedSample(s)), cut = run(cutSample(s)), nohead = run(s, null);
check('sample: 14 entries, intact, head marker matches', V.verdictOf(ok) === 'ok' && ok.entries === 14 && ok.headGiven && !ok.warning);
check('sample, one amount edited: broken at entry 9, the line shown', V.verdictOf(bad) === 'broken' && bad.firstBad.seq === 9 && bad.firstBad.line.includes('"seq":9') && bad.verifiedThrough.seq === 8);
check('sample, tail cut: rewound', V.verdictOf(cut) === 'rewound' && cut.chainOk);
check('sample without the head marker: chain ok, tail unchecked', V.verdictOf(nohead) === 'nohead');
const x = ok.view;
check('totals: 7 spends, $35.27, all USDC', x.totals.spends === 7 && String(x.totals.usd_exact ?? x.totals.usd) === '35.27' && x.byAsset.length === 1 && x.byAsset[0].key === 'USDC', JSON.stringify(x.totals));
check('by chain: base, polygon, arbitrum, largest first', x.byChain.map((g) => `${g.key}=${g.usd}`).join() === 'base=35.1,polygon=0.12,arbitrum=0.05', x.byChain.map((g) => `${g.key}=${g.usd}`).join());
check('by merchant: data.example.com first ($30, approved)', x.byMerchant[0].key === 'data.example.com' && x.byMerchant[0].usd === '30');
check('the group sums are exact decimals (ledgerexport.js sumDecimal)', x.byMerchant.find((g) => g.key === 'search.example.org')?.usd === '0.1');
check('timeline: one UTC day with every entry', x.timeline.length === 1 && x.timeline[0].entries === 14 && x.timeline[0].spends === 7);
const ap = x.approvals;
check('approvals: one asked, approved, used and paid; one asked and denied', ap.length === 2 && ap.some((a) => a.decided?.decision === 'approved' && a.used && a.spends.length === 1) && ap.some((a) => a.decided?.decision === 'denied' && !a.used && !a.spends.length), JSON.stringify(ap.map((a) => [a.decided?.decision, !!a.used, a.spends.length])));
check('sessions: the weather.example.com budget session, $4.30 spent in it', x.sessions.length === 1 && x.sessions[0].merchants.includes('weather.example.com') && x.sessions[0].usd === '4.3', JSON.stringify(x.sessions[0]));
check('kinds: one policy_denied entry (the OFAC transfer)', x.kinds.policy_denied === 1);
check('a broken ledger still has a forensic view, rows after the break marked', bad.view && bad.view.rows.filter((r) => r.status !== 'verified').length === 6 && bad.view.totals.unverified);
check('empty input: no entries, nothing thrown', (() => { const r = V.verifyLedger(createLedgerTools, { ledger: '', now: NOW }); return r.entries === 0; })());

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
