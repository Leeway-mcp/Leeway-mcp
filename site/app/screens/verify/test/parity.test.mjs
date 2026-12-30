// Verifier parity: the Verify screen (model.js over ledger-tools.js, the browser bundle) and leeway-mcp's own server/src
// give the same answer, field for field, on:
//   - ledgers (gen.mjs): valid ones and tampered copies (edited, re-hashed, removed, swapped, duplicated, inserted,
//     reformatted, duplicate key, negative and non-finite amounts, broken JSON, wrong seq, a byte-order mark, an overlong
//     line, CRLF and blank lines, a cut tail and a rewritten tail against the head marker): verifyLedgerFull (`ledger
//     verify`, MCP verify_ledger), ledgerAudit (every line) and buildExport (every row, the totals);
//   - ledger exports in CSV, JSON, NDJSON and PDF with their signed manifests, and tampered copies (a changed byte, a
//     re-saved file, a changed manifest field, another signer, no signature, the wrong pinned key, an edited ledger copy,
//     no ledger copy): verifyExportManifest (`ledger verify-export`);
//   - receipts written by the real server (policy.record, verified.js attestEntry and issueStatement, the owner key
//     document) and tampered copies: verifyDocument (`verified verify`, offline).
// Each server run is a child process with a scratch state folder (server-child.mjs). Offline. Needs server/node_modules.
//
//   node site/app/screens/verify/test/parity.test.mjs [--seeds N]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cases, makeLedger, textOf, headOf } from './gen.mjs';
import { serverJob, scratchRoot } from './_server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { createLedgerTools } = await import(pathToFileURL(path.join(HERE, '..', 'ledger-tools.js')).href);
const M = await import(pathToFileURL(path.join(HERE, '..', 'model.js')).href);
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const SEEDS = Number(arg('--seeds', 6));
const NOW = Date.UTC(2026, 11, 20, 12);
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { if (!cond || process.env.VERBOSE) console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 1500)}` : ''}`); if (cond) passed++; else failed++; };
const tmpRoot = scratchRoot('parity');

const server = (job) => serverJob(tmpRoot, job);
async function pool(items, n, fn) {
  const res = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; res[k] = await fn(items[k], k); } }));
  return res;
}
// the state paths differ (the server's scratch folder, the bundle's /home/agent): compared without them
const noFile = (v) => JSON.parse(JSON.stringify(v ?? null, (k, x) => (k === 'file' && typeof x === 'string' && /ledger\.jsonl$/.test(x) ? '(ledger)' : x)));
const same = (a, b) => JSON.stringify(noFile(a)) === JSON.stringify(noFile(b));
const diff = (a, b) => { const x = JSON.stringify(noFile(a)), y = JSON.stringify(noFile(b)); let i = 0; while (i < x.length && x[i] === y[i]) i++; return `at ${i}: server …${x.slice(Math.max(0, i - 80), i + 120)}… bundle …${y.slice(Math.max(0, i - 80), i + 120)}…`; };

/* ---------------- 1. ledgers ---------------- */
const C = cases({ seeds: SEEDS });
const results = await pool(C, Math.max(2, Math.min(8, os.cpus().length - 1)), (c) => server({ mode: 'ledger', ledger: c.ledger, head: c.head, now: NOW }));
const tally = { ok: 0, broken: 0, rewound: 0, nohead: 0 };
for (let i = 0; i < C.length; i++) {
  const c = C[i], s = results[i];
  if (s.error) { check(`${c.id}: server ran`, false, s.error); continue; }
  const b = M.verifyLedger(createLedgerTools, { ledger: c.ledger, head: c.head, now: NOW });
  check(`${c.id}: verifyLedgerFull is the server's`, same(s.verify, b.server.verify), diff(s.verify, b.server.verify));
  const T = createLedgerTools({ now: NOW, files: { [M.ledgerPaths(createLedgerTools).log]: c.ledger, ...(c.head != null && { [M.ledgerPaths(createLedgerTools).head]: c.head }) } });
  const audit = T.policy.ledgerAudit();
  check(`${c.id}: ledgerAudit (every line) is the server's`, same(s.audit, audit), diff(s.audit, audit));
  const snap = T.policy.ledgerSnapshot({ readOnly: true });
  let x = null, sp = null;
  try { x = T.ledgerexport.buildExport({ allowBroken: true, allowRewound: true, now: NOW, snapshot: snap }); sp = T.ledgerexport.buildExport({ allowBroken: true, allowRewound: true, spendsOnly: true, now: NOW, snapshot: snap }); } catch { /* compared below */ }
  check(`${c.id}: buildExport rows and totals are the server's`, same(s.x, x) && same(s.spends, sp), diff(s.x, x));
  const got = M.verdictOf(b);
  tally[got]++;
  check(`${c.id}: verdict ${c.want}`, got === c.want, `got ${got}: ${b.error ?? ''}`);
  if (c.bad) check(`${c.id}: first broken entry is ${c.bad}`, b.firstBad?.seq === c.bad, JSON.stringify(b.firstBad));
  if (b.ok && b.view) check(`${c.id}: the screen's spend total is the export's own`, b.view.byAsset.reduce((n, g) => n + g.spends, 0) === b.view.totals.spends);
}
console.log(`ledgers: ${C.length} cases (${tally.ok} verify, ${tally.broken} broken, ${tally.rewound} went backwards, ${tally.nohead} chain intact without a head marker)`);

/* ---------------- 2. exports and manifests ---------------- */
const L = makeLedger({ seed: 'export-1', n: 40 });
const ledgerText = textOf(L);
const formats = [{ format: 'csv' }, { format: 'json' }, { format: 'ndjson' }, { format: 'pdf' }, { format: 'csv', spendsOnly: true }, { format: 'json', agent: 'trader' }, { format: 'ndjson', since: L[10].at }];
const made = await server({ mode: 'make', ledger: ledgerText, head: headOf(L.at(-1)), now: NOW, formats });
if (made.error) check('server made the exports', false, made.error);
else {
  const items = [];
  const editedLedger = textOf(L.map((e, i) => (i === 5 ? { ...e, memo: 'edited' } : e)));
  for (const m of made.made) {
    const file = Buffer.from(m.file, 'base64');
    const flip = Buffer.from(file); flip[Math.floor(flip.length / 2)] ^= 1;
    const resaved = m.format === 'pdf' ? null : Buffer.from(file.toString('utf8').replace(/\r?\n/g, '\r\n'));
    const env = JSON.parse(m.manifest);
    const bumped = JSON.stringify({ ...env, payload: { ...env.payload, rows: env.payload.rows + 1 } });
    const tag = `${m.format}${m.spendsOnly ? '/spends' : ''}${m.agent ? `/agent ${m.agent}` : ''}${m.since ? '/since' : ''}`;
    const add = (label, it) => items.push({ label: `${tag}: ${label}`, ...it });
    add('as made, pinned, with the ledger', { manifest: m.manifest, file: m.file, key: made.fingerprint, ledger: ledgerText });
    add('as made, pinned by public key, no ledger', { manifest: m.manifest, file: m.file, key: made.publicKey });
    add('as made, no key pinned', { manifest: m.manifest, file: m.file, ledger: ledgerText });
    add('as made, unpinned allowed', { manifest: m.manifest, file: m.file, ledger: ledgerText, allowUnpinned: true });
    add('one byte changed', { manifest: m.manifest, file: flip.toString('base64'), key: made.fingerprint, ledger: ledgerText });
    if (resaved) add('re-saved with CRLF', { manifest: m.manifest, file: resaved.toString('base64'), key: made.fingerprint, ledger: ledgerText });
    add('manifest field changed after signing', { manifest: bumped, file: m.file, key: made.fingerprint, ledger: ledgerText });
    add('signed by another key', { manifest: m.otherManifest, file: m.file, key: made.fingerprint, ledger: ledgerText });
    add('signed by another key, that key pinned', { manifest: m.otherManifest, file: m.file, key: made.otherFingerprint, ledger: ledgerText });
    add('unsigned', { manifest: m.unsignedManifest, file: m.file, key: made.fingerprint, ledger: ledgerText });
    add('edited ledger copy', { manifest: m.manifest, file: m.file, key: made.fingerprint, ledger: editedLedger });
    add('shorter ledger copy', { manifest: m.manifest, file: m.file, key: made.fingerprint, ledger: textOf(L.slice(0, 20)) });
    add('not JSON', { manifest: '{"payload":', file: m.file, key: made.fingerprint });
  }
  const sv = await server({ mode: 'verify-export', items, now: NOW });
  if (sv.error) check('server verified the exports', false, sv.error);
  else {
    let valid = 0, invalid = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const b = await M.verifyExport(createLedgerTools, { manifest: it.manifest, file: Buffer.from(it.file, 'base64'), ledger: it.ledger ?? null, key: it.key ?? null, allowUnpinned: Boolean(it.allowUnpinned), now: NOW });
      const { kind, manifest, claimed, ...core } = b;
      check(`${it.label}: verifyExportManifest is the server's`, same(sv.res[i], core), diff(sv.res[i], core));
      if (core.verdict === 'valid') valid++; else invalid++;
      if (/as made, pinned, with the ledger/.test(it.label)) check(`${it.label}: valid, every check passes`, core.verdict === 'valid' && core.checks.every((x) => x.status === 'pass'), JSON.stringify(core.checks));
      if (/one byte changed|field changed|another key$|edited ledger/.test(it.label)) check(`${it.label}: invalid`, core.verdict === 'invalid');
    }
    console.log(`exports: ${items.length} checks over ${made.made.length} exports (${valid} valid, ${invalid} not)`);
  }
}

/* ---------------- 3. receipts ---------------- */
const rc = await server({ mode: 'receipts', now: NOW });
if (rc.error) check('server wrote the receipts', false, rc.error);
else {
  const rnow = Date.now();
  const items = [];
  const tamper = (s, f) => { const e = JSON.parse(s); f(e); return JSON.stringify(e); };
  const editedLedger = rc.ledger.split('\n').map((l, i) => (i === 0 && l ? l.replace('"parity 0"', '"parity X"') : l)).join('\n');
  for (const [i, a] of rc.attestations.entries()) {
    items.push({ label: `attestation ${i}: pinned owner key, key document, ledger`, doc: a, key: rc.ownerFp, keys: rc.keys, ledger: rc.ledger });
    items.push({ label: `attestation ${i}: no key pinned`, doc: a });
    items.push({ label: `attestation ${i}: wrong pinned key`, doc: a, key: 'AB'.repeat(32), keys: rc.keys });
    items.push({ label: `attestation ${i}: value changed`, doc: tamper(a, (e) => { e.payload.entry.value_usd = 999; }), key: rc.ownerFp, keys: rc.keys });
    items.push({ label: `attestation ${i}: edited ledger copy`, doc: a, key: rc.ownerFp, keys: rc.keys, ledger: editedLedger });
    items.push({ label: `attestation ${i}: signature bytes changed`, doc: tamper(a, (e) => { e.signature.value = `${e.signature.value.slice(0, 10)}${e.signature.value[10] === 'A' ? 'B' : 'A'}${e.signature.value.slice(11)}`; }), key: rc.ownerFp, keys: rc.keys });
  }
  items.push({ label: 'attestation with the counterparty disclosed', doc: rc.withCp, key: rc.ownerFp, keys: rc.keys, ledger: rc.ledger });
  items.push({ label: 'statement: pinned owner key, key document, ledger', doc: rc.statement, key: rc.ownerFp, keys: rc.keys, ledger: rc.ledger });
  items.push({ label: 'statement: daily limit changed', doc: tamper(rc.statement, (e) => { e.payload.limits.daily_usd = 1e6; }), key: rc.ownerFp });
  items.push({ label: 'key document on its own', doc: rc.keys, key: rc.ownerFp });
  const sv = await server({ mode: 'verify-receipt', items, now: rnow });
  if (sv.error) check('server verified the receipts', false, sv.error);
  else {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const b = await M.verifyReceipt(createLedgerTools, { doc: it.doc, key: it.key ?? null, keys: it.keys ?? null, ledger: it.ledger ?? null, now: rnow });
      const { doc, ...core } = b;
      check(`${it.label}: verifyDocument is the server's`, same(sv.res[i], core), diff(sv.res[i], core));
      if (/pinned owner key, key document, ledger/.test(it.label)) check(`${it.label}: valid`, core.verdict !== 'invalid', JSON.stringify(core.checks));
      if (/changed|wrong pinned|edited ledger/.test(it.label)) check(`${it.label}: invalid`, core.verdict === 'invalid', JSON.stringify(core.checks));
    }
    console.log(`receipts: ${items.length} checks`);
    // the real server's own ledger verifies on the screen too
    const b = M.verifyLedger(createLedgerTools, { ledger: rc.ledger, head: rc.head, now: rnow });
    check('the ledger the real server wrote verifies on the screen', b.ok && b.entries > 6, JSON.stringify(b.server.verify));
  }
}

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
