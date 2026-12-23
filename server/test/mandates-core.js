// Leeway Mandate v1, the isomorphic core (src/mandate-core.js): canonicalization and digests, signatures and tampering,
// the strict shape, budget periods, payment matching, anchor calldata and the offline ledger analysis the browser
// verifier shows (run here with Node crypto and with WebCrypto, as the page runs it). Offline: no network at all (a
// fetch stub fails the test if anything calls it).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let fetched = 0;
globalThis.fetch = async () => { fetched++; throw new Error('no network in this test'); };

const V = await import('../src/verified-core.js');
const M = await import('../src/mandate-core.js');
const { nodeVerifyEd25519, nodeSha256Hex } = await import('../src/verified-verify.js');
const { checkVectors, OUT } = await import('../scripts/mandate-vectors.mjs');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const io = { verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const clone = (x) => JSON.parse(JSON.stringify(x));

/* ---------------- the committed vectors ---------------- */
const file = JSON.parse(fs.readFileSync(OUT, 'utf8'));
const problems = await checkVectors(file);
check('the committed test vectors hold (digests, verdicts, checks, anchor calldata, ledger analysis)', problems.length === 0, problems.join('; '));
check('the vectors cover tampering, expiry, revocation, a foreign key and a broken chain', ['budget raised', 'payee added', 'expired', 'another key', 'revoked', 'edited ledger'].every((w) => file.vectors.some((v) => v.name.includes(w))));

/* ---------------- canonical form and digest ---------------- */
const owner = crypto.generateKeyPairSync('ed25519');
const stranger = crypto.generateKeyPairSync('ed25519');
const pubOf = (k) => k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const fpOf = (b64) => V.fingerprintFromHex(sha(Buffer.from(b64, 'base64')));
const sign = (payload, k = owner) => ({ payload, signature: { alg: 'Ed25519', public_key: pubOf(k), value: crypto.sign(null, Buffer.from(V.signingBytes(payload)), k.privateKey).toString('base64') } });
const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const p0 = {
  type: 'leeway.mandate', version: 1, id: 'lm_0123456789abcdef', issued_at: '2026-12-12T00:00:00.000Z', expires_at: '2026-12-19T00:00:00.000Z',
  issuer: { alg: 'Ed25519', public_key: pubOf(owner), fingerprint: fpOf(pubOf(owner)), role: 'owner' },
  agent: { agent_id: 'default', mode: 'single-agent' },
  budget: { amount: 50, asset: 'USDC', period: 'week', max_per_payment: 2.5 },
  payees: ['0x1212121212121212121212121212121212121212', 'api.example.com', 'tools.example.org:8443'], rails: ['paid-mcp', 'x402'], chains: ['base', 'base-sepolia'],
  policy: { env_digest: 'a'.repeat(64), file_sha256: 'b'.repeat(64) }, nonce: 'f'.repeat(32), purpose: 'Données: ½ price, 日本 ok',
};
const reordered = Object.fromEntries(Object.entries(p0).reverse().map(([k, v]) => [k, v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v]));
check('canonical JSON does not depend on member order', V.canonicalize(reordered) === V.canonicalize(p0));
check('the digest is SHA-256 of "leeway-mandate/v1\\n" + canonical JSON', await M.mandateDigest(p0, nodeSha256Hex) === sha(Buffer.from(`leeway-mandate/v1\n${V.canonicalize(p0)}`, 'utf8')));
check('numbers are canonical (2.50 and 2.5 are one value; no exponent for these amounts)', V.canonicalize({ x: 2.50, y: 0.000001 }) === '{"x":2.5,"y":0.000001}');
check('a mandate context is distinct from every other signed document', new Set(['leeway.verified.statement', 'leeway.verified.attestation', 'leeway.verified.keys', 'leeway.ledger.export-manifest', 'leeway.mandate'].map((t) => V.signingContext(t, 1))).size === 5);
const good = sign(p0);
const r0 = await M.verifyMandate(good, { ...io, now: NOW, pinnedKey: fpOf(pubOf(owner)) });
check('a well-formed mandate signed by the pinned owner key verifies', r0.verdict === 'valid' && r0.digest === await M.mandateDigest(p0, nodeSha256Hex) && /authorizes agent default to pay up to \$50 \(USDC only\)\/week/.test(r0.summary), r0.checks.map((c) => `${c.id}:${c.status}`).join(' '));
const viaWeb = await M.verifyMandate(good, { ...V.webCryptoAdapters(), now: NOW, pinnedKey: pubOf(owner) });
check('the same verdict over WebCrypto (the browser path), pinned by public key', viaWeb.verdict === 'valid');

/* ---------------- tampering: every field is covered by the signature ---------------- */
const mutations = {
  'budget.amount': (p) => { p.budget.amount = 5000; }, 'budget.period': (p) => { p.budget.period = 'total'; }, 'budget.max_per_payment': (p) => { p.budget.max_per_payment = 50; },
  'budget.asset': (p) => { p.budget.asset = 'USD'; }, payees: (p) => { p.payees = [...p.payees, 'zz.example'].sort(); }, rails: (p) => { p.rails = ['mpp', 'paid-mcp', 'x402']; },
  chains: (p) => { p.chains = ['base', 'base-sepolia', 'ethereum']; }, expires_at: (p) => { p.expires_at = '2026-12-20T00:00:00.000Z'; }, 'agent.agent_id': (p) => { p.agent.agent_id = 'other'; },
  'policy.env_digest': (p) => { p.policy.env_digest = 'c'.repeat(64); }, nonce: (p) => { p.nonce = 'e'.repeat(32); }, purpose: (p) => { p.purpose = 'something else'; },
};
const tampered = [];
for (const [name, f] of Object.entries(mutations)) {
  const d = clone(good); f(d.payload);
  const r = await M.verifyMandate(d, { ...io, now: NOW, pinnedKey: fpOf(pubOf(owner)) });
  if (r.verdict !== 'invalid' || r.checks.find((c) => c.id === 'signature')?.status !== 'fail' || r.summary !== null) tampered.push(name);
}
check(`changing any signed field invalidates the signature and withholds the summary (${Object.keys(mutations).length} fields)`, tampered.length === 0, tampered.join(', '));
const resigned = sign({ ...clone(p0), issuer: { ...p0.issuer, public_key: pubOf(stranger), fingerprint: fpOf(pubOf(stranger)) } }, stranger);
const rs = await M.verifyMandate(resigned, { ...io, now: NOW, pinnedKey: fpOf(pubOf(owner)) });
check('a widened mandate re-signed with another key fails against the pinned owner key', rs.verdict === 'invalid' && rs.checks.find((c) => c.id === 'issuer')?.status === 'fail');
const swapped = { ...clone(good), signature: { ...good.signature, public_key: pubOf(stranger) } };
check('signature.public_key must be the issuer key', (await M.verifyMandate(swapped, { ...io, now: NOW })).checks.find((c) => c.id === 'signature')?.status === 'fail');

/* ---------------- shape: strict ---------------- */
const shape = (f) => { const p = clone(p0); f(p); return M.mandateShapeErrors({ payload: p, signature: good.signature }); };
const rejects = {
  'a wildcard payee': (p) => { p.payees = ['*.example.com']; }, 'an upper-case address': (p) => { p.payees = ['0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD']; },
  'a URL as payee': (p) => { p.payees = ['https://api.example.com']; }, 'a host with a path': (p) => { p.payees = ['api.example.com/pay']; },
  '7 decimals': (p) => { p.budget.amount = 1.0000001; }, 'a zero budget': (p) => { p.budget.amount = 0; p.budget.max_per_payment = 0; }, 'an unknown rail': (p) => { p.rails = ['card']; },
  'unsorted rails': (p) => { p.rails = ['x402', 'mpp']; }, 'duplicate payees': (p) => { p.payees = ['api.example.com', 'api.example.com']; }, 'an unknown period': (p) => { p.budget.period = 'hour'; },
  'no payees': (p) => { p.payees = []; }, '33 payees': (p) => { p.payees = Array.from({ length: 33 }, (_, i) => `h${String(i).padStart(2, '0')}.example`); },
  'an issuer that is not the owner': (p) => { p.issuer.role = 'issuer'; }, 'an extra policy field': (p) => { p.policy.loosen = true; }, 'a control character in purpose': (p) => { p.purpose = 'a\nb'; },
  'a short nonce': (p) => { p.nonce = 'ab'; }, 'an unknown top-level field': (p) => { p.scope = 'all'; },
};
const accepted = Object.entries(rejects).filter(([, f]) => shape(f).length === 0).map(([n]) => n);
check(`the shape refuses ${Object.keys(rejects).length} malformed variants`, accepted.length === 0, accepted.join(', '));
check('an extra envelope member (unsigned disclosures) is refused', M.mandateShapeErrors({ ...good, disclosures: {} }).some((x) => /unknown envelope field/.test(x)));
check('a host with a port and an IP literal host are payees', shape((p) => { p.payees = ['127.0.0.1:4021', 'api.example.com:443'].sort(); }).length === 0);

/* ---------------- budget periods ---------------- */
const t = Date.parse('2026-12-16T15:30:00.000Z'); // a Wednesday
const issued = Date.parse('2026-12-01T10:00:00.000Z');
check('day: UTC midnight', M.periodStart('day', t, issued) === Date.parse('2026-12-16T00:00:00.000Z'));
check('week: Monday 00:00 UTC', M.periodStart('week', t, issued) === Date.parse('2026-12-14T00:00:00.000Z') && M.periodStart('week', Date.parse('2026-12-14T00:00:00.000Z'), issued) === Date.parse('2026-12-14T00:00:00.000Z') && M.periodStart('week', Date.parse('2026-12-20T23:59:59.000Z'), issued) === Date.parse('2026-12-14T00:00:00.000Z'));
check('month: the 1st, never before the issue time', M.periodStart('month', t, issued) === issued && M.periodStart('month', Date.parse('2027-01-03T00:00:00Z'), issued) === Date.parse('2027-01-01T00:00:00Z'));
check('total: the issue time', M.periodStart('total', t, issued) === issued);
check('period end: next day / next Monday / expiry for total', M.periodEnd('day', Date.parse('2026-12-16T00:00:00Z'), Infinity) === Date.parse('2026-12-17T00:00:00Z') && M.periodEnd('week', Date.parse('2026-12-14T00:00:00Z'), Infinity) === Date.parse('2026-12-21T00:00:00Z') && M.periodEnd('total', issued, issued + 5) === issued + 5);
const pd = { ...p0, budget: { ...p0.budget, period: 'day' }, issued_at: '2026-12-01T10:00:00.000Z' };
check('spent in period counts only uses inside the current period', M.spentInPeriod(pd, [[Date.parse('2026-12-15T23:59:00Z'), 9], [Date.parse('2026-12-16T00:00:01Z'), 1.25], [Date.parse('2026-12-16T15:00:00Z'), 0.5]], t) === 1.75);

/* ---------------- payment matching ---------------- */
const pay = { rail: 'x402', chain: 'base', payee: 'api.example.com', valueUsd: 2, usdc: true, agentId: null, at: NOW };
check('a payment inside the mandate matches', M.paymentMismatch(p0, pay) === null);
const misses = {
  rail: { rail: 'mpp' }, chain: { chain: 'ethereum' }, payee: { payee: 'other.example' }, 'per-payment cap': { valueUsd: 2.51 }, 'USDC only': { usdc: false },
  'another agent (multi-agent)': { agentId: 'bob' }, 'after expiry': { at: Date.parse(p0.expires_at) }, unpriced: { valueUsd: NaN },
};
const matched = Object.entries(misses).filter(([, x]) => M.paymentMismatch(p0, { ...pay, ...x }) === null).map(([n]) => n);
check(`a payment outside the mandate in any dimension does not match (${Object.keys(misses).length} cases)`, matched.length === 0, matched.join(', '));
const pm = { ...p0, agent: { agent_id: 'bob', mode: 'multi-agent' } };
check('a multi-agent mandate covers only its agent', M.paymentMismatch(pm, { ...pay, agentId: 'bob' }) === null && M.paymentMismatch(pm, { ...pay, agentId: 'eve' }) && M.paymentMismatch(pm, { ...pay, agentId: null }));

/* ---------------- anchor calldata ---------------- */
const head = sha('head');
const cd = M.anchorCalldata(42, head);
check('anchor calldata: tag + uint64 seq + head, 56 bytes, deterministic', cd === M.anchorCalldata(42, head) && cd.length === 2 + 56 * 2 && Buffer.from(cd.slice(2, 34), 'hex').toString('utf8') === 'leeway-anchor/v1' && cd.slice(34, 50) === '000000000000002a' && cd.endsWith(head));
check('anchor calldata parses back', JSON.stringify(M.parseAnchorCalldata(cd)) === JSON.stringify({ seq: 42, head }) && M.parseAnchorCalldata('0x1234') === null && M.parseAnchorCalldata(cd + '00') === null);
const threw = (f) => { try { f(); return false; } catch { return true; } };
check('anchor calldata refuses a bad head or seq', threw(() => M.anchorCalldata(1, 'ABC')) && threw(() => M.anchorCalldata(-1, head)) && threw(() => M.anchorCalldata(1.5, head)));
check('explorer links are text, https only', M.explorerTxUrl('https://sepolia.basescan.org', `0x${head}`) === `https://sepolia.basescan.org/tx/0x${head}` && M.explorerTxUrl('javascript:alert(1)', `0x${head}`) === null && M.explorerTxUrl('http://x.example', `0x${head}`) === null && M.explorerTxUrl('https://x.example', 'nope') === null);

/* ---------------- ledger analysis (the verify page) ---------------- */
const ledger = [];
const push = (body) => { const prev = ledger.at(-1)?.hash ?? V.LEDGER_GENESIS; const e = { seq: ledger.length + 1, ...body, prev }; e.hash = sha(V.ledgerCanonical(e)); ledger.push(e); return e; };
const D = await M.mandateDigest(p0, nodeSha256Hex);
const at = (iso) => ({ at: iso, day: iso.slice(0, 10) });
push({ ...at('2026-12-12T01:00:00.000Z'), kind: 'mandate_issued', mandate: p0.id, mandateDigest: D, validUntil: p0.expires_at, envelope: good });
push({ ...at('2026-12-12T02:00:00.000Z'), kind: 'mandate_used', mandate: p0.id, mandateDigest: D, rail: 'x402', payee: 'api.example.com', valueUsd: 2.5, counterparty: 'api.example.com' });
push({ ...at('2026-12-12T03:00:00.000Z'), kind: 'mandate_used', mandate: p0.id, rail: 'x402', payee: 'api.example.com', valueUsd: 1, counterparty: 'api.example.com' }); // no digest
push({ ...at('2026-12-12T04:00:00.000Z'), kind: 'mandate_used', mandate: p0.id, mandateDigest: D, rail: 'x402', payee: 'evil.example', valueUsd: 3, counterparty: 'evil.example' }); // payee and per-payment
push({ ...at('2026-12-12T05:00:00.000Z'), valueUsd: 0.3, counterparty: 'api.example.com' }); // a policy payment, no mandate
push({ ...at('2026-12-12T06:00:00.000Z'), kind: 'ledger_anchor', anchor: { seq: 2, head: ledger[1].hash }, chain: 'base-sepolia', chainId: 84532, mode: 'recorded', data: M.anchorCalldata(2, ledger[1].hash) });
push({ ...at('2026-12-12T07:00:00.000Z'), kind: 'ledger_anchor', anchor: { seq: 3, head: ledger[1].hash }, chain: 'base-sepolia', chainId: 84532, mode: 'recorded', data: M.anchorCalldata(3, ledger[1].hash) }); // wrong head
push({ ...at('2026-12-12T08:00:00.000Z'), kind: 'ledger_anchor', anchor: { seq: 4, head: ledger[3].hash }, chain: 'base-sepolia', chainId: 84532, mode: 'sent', data: '0xdead', txHash: `0x${head}`, explorer: 'https://sepolia.basescan.org' }); // calldata
const text = ledger.map((e) => JSON.stringify(e)).join('\n');
const a = await M.analyzeLedger(text, { ...io, now: NOW });
const m = a.mandates[0];
check('analysis: chain intact, 8 entries, head named', a.chain.ok && a.chain.entries === 8 && a.chain.head.seq === 8 && a.chain.head.hash === ledger[7].hash);
check('analysis: the mandate is listed with its digest, owner signature and payments', a.mandates.length === 1 && m.id === p0.id && m.digest === D && m.signature === 'pass' && m.uses === 3 && m.spent_usd === 6.5 && /authorizes agent default/.test(m.summary));
check('analysis: a payment without the digest, to an unnamed payee or above the per-payment cap is flagged', m.status === 'problem' && m.problems.some((x) => /#3: it does not carry the mandate digest/.test(x)) && m.problems.some((x) => /#4: .*above \$2\.5 per payment.*payee evil\.example/.test(x) || /#4: .*payee evil\.example/.test(x)));
check('analysis: payments outside portable mandates are counted, not attributed', a.payments.total === 4 && a.payments.under_mandates === 3);
check('analysis: anchors — one consistent, a wrong head and wrong calldata are flagged', a.anchors.length === 3 && a.anchors[0].consistent && !a.anchors[1].consistent && /that entry's hash/.test(a.anchors[1].detail) && !a.anchors[2].consistent && /calldata/.test(a.anchors[2].detail) && a.issues.filter((x) => /anchor entry/.test(x)).length === 2);
const overDay = [];
const push2 = (body) => { const prev = overDay.at(-1)?.hash ?? V.LEDGER_GENESIS; const e = { seq: overDay.length + 1, ...body, prev }; e.hash = sha(V.ledgerCanonical(e)); overDay.push(e); };
const pDay = { ...p0, budget: { amount: 3, asset: 'USD', period: 'day', max_per_payment: 2 } };
const envDay = sign(pDay), DD = await M.mandateDigest(pDay, nodeSha256Hex);
push2({ ...at('2026-12-12T01:00:00.000Z'), kind: 'mandate_issued', mandate: pDay.id, mandateDigest: DD, validUntil: pDay.expires_at, envelope: envDay });
for (const h of ['02', '03']) push2({ ...at(`2026-12-12T${h}:00:00.000Z`), kind: 'mandate_used', mandate: pDay.id, mandateDigest: DD, rail: 'x402', payee: 'api.example.com', valueUsd: 2 });
push2({ ...at('2026-12-13T02:00:00.000Z'), kind: 'mandate_used', mandate: pDay.id, mandateDigest: DD, rail: 'x402', payee: 'api.example.com', valueUsd: 2 });
const b = await M.analyzeLedger(overDay, { ...io, now: NOW });
check('analysis: spending over the daily budget is flagged on the payment that crossed it, a new day starts again', b.mandates[0].problems.length === 1 && /payment #3: the day budget \$3 is exceeded \(\$4\)/.test(b.mandates[0].problems[0]));
const forged = clone(ledger.slice(0, 2));
forged[0].envelope.payload.budget.amount = 5000;
forged[0].hash = sha(V.ledgerCanonical((({ hash, ...r }) => r)(forged[0])));
forged[1].prev = forged[0].hash; forged[1].hash = sha(V.ledgerCanonical((({ hash, ...r }) => r)(forged[1])));
const f = await M.analyzeLedger(forged, { ...io, now: NOW });
check('analysis: a rewritten ledger whose embedded mandate was widened shows the owner signature failing', f.chain.ok && f.mandates[0].signature === 'fail' && f.mandates[0].problems.some((x) => /signature does not verify/.test(x)) && f.mandates[0].summary === null);
const pinnedOther = await M.analyzeLedger(text, { ...io, now: NOW, pinnedKey: fpOf(pubOf(stranger)) });
check('analysis: a pinned owner key that did not sign the mandate is reported', pinnedOther.mandates[0].problems.some((x) => /not by the expected owner key/.test(x)));
check('analysis: not JSONL is a clear failure, never a throw', (await M.analyzeLedger('{not json', io)).chain.ok === false);

/* ---------------- the browser copy and the page module ---------------- */
const siteCore = path.join(HERE, '..', '..', 'site', 'js', 'mandate-core.js');
const srcCore = path.join(HERE, '..', 'src', 'mandate-core.js');
const siteText = fs.existsSync(siteCore) ? fs.readFileSync(siteCore, 'utf8') : '';
check('site/js/mandate-core.js is the generated copy of src/mandate-core.js', siteText === `// GENERATED from server/src/mandate-core.js by \`npm run sync-site\`. Do not edit here.\n${fs.readFileSync(srcCore, 'utf8')}`);
if (siteText) {
  const S = await import(pathToFileURL(siteCore).href);
  const w = await S.analyzeLedger(text, { ...V.webCryptoAdapters(), now: NOW });
  check('the site copy, over WebCrypto, gives the same analysis', JSON.stringify(w) === JSON.stringify(a));
}
const pageModule = path.join(HERE, '..', '..', 'site', 'js', 'verify-ledger.js');
if (fs.existsSync(pageModule)) {
  const P = await import(pathToFileURL(pageModule).href);
  const view = await P.ledgerReport(text, { ...V.webCryptoAdapters(), now: NOW });
  check('verify page: the report says chain intact, lists the mandate and every anchor', view.chainLine.startsWith('✓') && view.mandates.length === 1 && view.anchors.length === 3 && view.anchors[0].mark === '✓' && view.anchors[1].mark === '✗');
  check('verify page: explorer links are text, no request is made', view.anchors[2].explorer === `https://sepolia.basescan.org/tx/0x${head}` && fetched === 0);
  const broken = await P.ledgerReport(JSON.stringify(forged[0]).replace('"seq":1', '"seq":2'), { ...V.webCryptoAdapters(), now: NOW });
  check('verify page: a broken chain is reported with ✗', broken.chainLine.startsWith('✗'));
} else check('site/js/verify-ledger.js exists', false);
check('nothing in this test touched the network', fetched === 0);

console.log(failed ? `\n${failed} check(s) FAILED` : '\nall mandate core checks passed');
process.exit(failed ? 1 : 0);
