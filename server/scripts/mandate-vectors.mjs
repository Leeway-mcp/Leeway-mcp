#!/usr/bin/env node
// Generates the Leeway Mandate v1 test vectors (docs/specs/vectors/mandate-v1.json) from fixed throwaway keys and a
// fixed clock, then re-verifies every vector with the reference code (server/src/mandate-core.js) and fails if a
// digest, a verdict or a check differs from what the vector expects. test/mandates-core.js runs the same check; other
// implementations can use the file to check their canonicalization, digests, signatures, verdicts, anchor calldata and
// ledger analysis.
//
//   node server/scripts/mandate-vectors.mjs           # rewrite the vectors file
//   node server/scripts/mandate-vectors.mjs --check   # verify the committed file is what this script produces
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as V from '../src/verified-core.js';
import * as M from '../src/mandate-core.js';
import { nodeVerifyEd25519, nodeSha256Hex } from '../src/verified-verify.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const OUT = path.join(root, 'docs', 'specs', 'vectors', 'mandate-v1.json');
const NOW = '2026-12-12T12:00:00.000Z';
const T = Date.parse(NOW);
const iso = (ms) => new Date(ms).toISOString();
const DAY = 86400e3, HOUR = 3600e3;

// Ed25519 keys from 32-byte seeds (PKCS#8 = fixed prefix + seed): the same seed gives the same key in every language
const PKCS8_PREFIX = '302e020100300506032b657004220420';
const keyFromSeed = (seedHex) => {
  const priv = crypto.createPrivateKey({ key: Buffer.from(PKCS8_PREFIX + seedHex, 'hex'), format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).toString('base64');
  return { priv, pub, fp: V.fingerprintFromHex(crypto.createHash('sha256').update(Buffer.from(pub, 'base64')).digest('hex')), seed: seedHex };
};
const K = { owner: keyFromSeed('11'.repeat(32)), stranger: keyFromSeed('55'.repeat(32)) };
const sign = (payload, k) => ({ payload, signature: { alg: 'Ed25519', public_key: k.pub, value: crypto.sign(null, Buffer.from(V.signingBytes(payload)), k.priv).toString('base64') } });
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const clone = (x) => JSON.parse(JSON.stringify(x));

const ENV_DIGEST = sha(V.canonicalize(V.policyDigestInput({ dailyUsd: 50, perTxUsd: 25, hardCapUsd: 500, microAllowanceUsd: 1, maxTxPerHour: 20, maxMicroPerHour: 10, requireApproval: true })));
const MERCHANT = 'api.example.com', RECIPIENT = '0x1212121212121212121212121212121212121212';
const base = {
  type: M.MANDATE_TYPE, version: M.MANDATE_VERSION, id: 'lm_00112233445566aa',
  issued_at: iso(T - DAY), expires_at: iso(T + 6 * DAY),
  issuer: { alg: 'Ed25519', public_key: K.owner.pub, fingerprint: K.owner.fp, role: 'owner' },
  agent: { agent_id: 'research', mode: 'single-agent' },
  budget: { amount: 20, asset: 'USD', period: 'day', max_per_payment: 5 },
  payees: [RECIPIENT, MERCHANT].sort(), rails: ['mpp', 'onchain', 'x402'], chains: ['base-sepolia'],
  policy: { env_digest: ENV_DIGEST, file_sha256: null },
  nonce: '0123456789abcdef0123456789abcdef',
  purpose: 'API credits for the research agent',
};

/* ---------------- a ledger: issued, two payments, an anchor, revoked, a payment after the revocation ---------------- */
const ledger = [];
const push = (body) => { const prev = ledger.at(-1)?.hash ?? V.LEDGER_GENESIS; const e = { seq: ledger.length + 1, ...body, prev }; e.hash = sha(V.ledgerCanonical(e)); ledger.push(e); return e; };
const good = sign(base, K.owner);
const DIGEST = sha(Buffer.from(V.signingBytes(base)));
const at = (ms) => ({ at: iso(ms), day: iso(ms).slice(0, 10) });
push({ ...at(T - 3 * DAY), valueUsd: 0.5, counterparty: MERCHANT, memo: 'a micro-payment the policy allowed (no mandate)' });
push({ ...at(T - DAY), kind: M.KIND_ISSUED, mandate: base.id, mandateDigest: DIGEST, validUntil: base.expires_at, issuer: K.owner.fp, envelope: good });
push({ ...at(T - 20 * HOUR), kind: M.KIND_USED, mandate: base.id, mandateDigest: DIGEST, rail: 'x402', payee: MERCHANT, valueUsd: 4, counterparty: MERCHANT, approvedBy: `mandate:${base.id}`, memo: 'x402 api.example.com paid' });
push({ ...at(T - 2 * HOUR), kind: M.KIND_USED, mandate: base.id, mandateDigest: DIGEST, rail: 'onchain', payee: RECIPIENT, valueUsd: 3.25, counterparty: RECIPIENT, approvedBy: `mandate:${base.id}`, memo: 'tx 0xabc' });
const head4 = ledger[3];
push({ ...at(T - HOUR), kind: M.KIND_ANCHOR, anchor: { seq: head4.seq, head: head4.hash }, chain: 'base-sepolia', chainId: 84532, mode: 'sent', data: M.anchorCalldata(head4.seq, head4.hash), txHash: `0x${sha('anchor transaction of the vectors')}`, explorer: 'https://sepolia.basescan.org', by: 'cli' });
const ledgerOpen = ledger.map(clone); // up to the anchor: the mandate is in force
push({ ...at(T - 30 * 60e3), kind: M.KIND_REVOKED, mandate: base.id, by: 'cli' });
const ledgerRevoked = ledger.map(clone);
push({ ...at(T - 10 * 60e3), kind: M.KIND_USED, mandate: base.id, mandateDigest: DIGEST, rail: 'x402', payee: MERCHANT, valueUsd: 1, counterparty: MERCHANT, approvedBy: `mandate:${base.id}`, memo: 'after the revocation' });
const ledgerAfter = ledger.map(clone);
const jsonl = (xs) => xs.map((e) => JSON.stringify(e)).join('\n') + '\n';
const edited = ledgerOpen.map(clone);
edited[2].valueUsd = 0.4; // the first payment, edited after the fact (its hash no longer matches)

/* ---------------- vectors ---------------- */
const tamper = (f) => { const d = clone(good); f(d.payload); return d; };
const vectors = [
  { name: 'valid mandate, owner key pinned', document: good, options: { now: NOW, pinned_key: K.owner.fp }, expect: { verdict: 'valid', checks: { format: 'pass', signature: 'pass', issuer: 'pass', time: 'pass', consistency: 'pass', ledger: 'skip' } } },
  { name: 'valid mandate, no key pinned (a warning, never a pass)', document: good, options: { now: NOW }, expect: { verdict: 'valid-with-warnings', checks: { signature: 'pass', issuer: 'warn' } } },
  { name: 'budget raised after signing (the agent cannot widen a mandate)', document: tamper((p) => { p.budget.amount = 2000; }), options: { now: NOW, pinned_key: K.owner.fp }, expect: { verdict: 'invalid', checks: { signature: 'fail', issuer: 'fail' } } },
  { name: 'payee added after signing', document: tamper((p) => { p.payees = [...p.payees, 'evil.example'].sort(); }), options: { now: NOW, pinned_key: K.owner.fp }, expect: { verdict: 'invalid', checks: { signature: 'fail' } } },
  { name: 'signed by another key, owner key pinned', document: sign({ ...base, issuer: { ...base.issuer, public_key: K.stranger.pub, fingerprint: K.stranger.fp } }, K.stranger), options: { now: NOW, pinned_key: K.owner.fp }, expect: { verdict: 'invalid', checks: { signature: 'pass', issuer: 'fail' } } },
  { name: 'expired', document: good, options: { now: iso(T + 7 * DAY), pinned_key: K.owner.fp }, expect: { verdict: 'invalid', checks: { signature: 'pass', time: 'fail' } } },
  { name: 'valid for more than 90 days', document: sign({ ...base, expires_at: iso(T + 95 * DAY) }, K.owner), options: { now: NOW, pinned_key: K.owner.fp }, expect: { verdict: 'invalid', checks: { time: 'fail' } } },
  { name: 'unknown field in the budget (malformed: never ignored)', document: sign({ ...base, budget: { ...base.budget, overdraft: 100 } }, K.owner), options: { now: NOW, pinned_key: K.owner.fp }, expect: { verdict: 'invalid', checks: { format: 'fail' } } },
  { name: 'payees not in canonical order (malformed)', document: sign({ ...base, payees: [...base.payees].reverse() }, K.owner), options: { now: NOW, pinned_key: K.owner.fp }, expect: { verdict: 'invalid', checks: { format: 'fail' } } },
  { name: 'max_per_payment above the budget (malformed)', document: sign({ ...base, budget: { ...base.budget, max_per_payment: 25 } }, K.owner), options: { now: NOW, pinned_key: K.owner.fp }, expect: { verdict: 'invalid', checks: { format: 'fail' } } },
  { name: 'with the ledger: registered, two payments under it, not revoked', document: good, options: { now: NOW, pinned_key: K.owner.fp, ledger: jsonl(ledgerOpen) }, expect: { verdict: 'valid', checks: { ledger: 'pass' } } },
  { name: 'with the ledger: revoked', document: good, options: { now: NOW, pinned_key: K.owner.fp, ledger: jsonl(ledgerRevoked) }, expect: { verdict: 'invalid', checks: { signature: 'pass', ledger: 'fail' } } },
  { name: 'with an edited ledger (a payment changed after the fact)', document: good, options: { now: NOW, pinned_key: K.owner.fp, ledger: jsonl(edited) }, expect: { verdict: 'invalid', checks: { ledger: 'fail' } } },
];

const H4 = ledgerOpen[3];
const anchors = [
  { name: 'anchor of ledger entry 4', seq: H4.seq, head: H4.hash, calldata: M.anchorCalldata(H4.seq, H4.hash) },
  { name: 'anchor of the genesis (empty ledger)', seq: 0, head: V.LEDGER_GENESIS, calldata: M.anchorCalldata(0, V.LEDGER_GENESIS) },
];
const ledgers = [
  { name: 'in force: chain intact, one mandate with two payments, one consistent anchor', ledger: jsonl(ledgerOpen), options: { now: NOW, pinned_key: K.owner.fp }, expect: { chain_ok: true, entries: 5, mandates: [{ id: base.id, digest: DIGEST, status: 'in force', uses: 2, spent_usd: 7.25, signature: 'pass' }], anchors: [{ seq: 5, anchored_seq: 4, consistent: true }], issues: 0 } },
  { name: 'a payment after the revocation is flagged', ledger: jsonl(ledgerAfter), options: { now: NOW, pinned_key: K.owner.fp }, expect: { chain_ok: true, entries: 7, mandates: [{ id: base.id, digest: DIGEST, status: 'problem', uses: 3, spent_usd: 8.25, signature: 'pass' }], anchors: [{ seq: 5, anchored_seq: 4, consistent: true }], issues: 0 } },
  { name: 'an edited entry breaks the chain; nothing after it is analysed', ledger: jsonl(edited), options: { now: NOW }, expect: { chain_ok: false, entries: 5, mandates: [{ id: base.id, digest: DIGEST, status: 'in force', uses: 0, spent_usd: 0, signature: 'pass' }], anchors: [], issues: 0 } },
];

const file = {
  about: 'Leeway Mandate v1 test vectors (docs/specs/leeway-mandate-v1.md). Generated by server/scripts/mandate-vectors.mjs from fixed throwaway keys (Ed25519 seeds below: never use them for anything else) and a fixed clock. Every signature is deterministic (Ed25519), so the file is byte-for-byte reproducible.',
  keys: { owner: { seed_hex: K.owner.seed, public_key: K.owner.pub, fingerprint: K.owner.fp }, stranger: { seed_hex: K.stranger.seed, public_key: K.stranger.pub, fingerprint: K.stranger.fp } },
  canonical: { payload: base, signing_context: V.signingContext(M.MANDATE_TYPE, M.MANDATE_VERSION), canonical_json: V.canonicalize(base), digest_sha256: DIGEST, signature: good.signature.value },
  vectors, anchors, ledgers,
};

/** Re-verifies a vectors file with the reference code. Returns the list of problems (empty: every vector holds). */
export async function checkVectors(f) {
  const bad = [];
  const io = { verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex };
  if (V.canonicalize(f.canonical.payload) !== f.canonical.canonical_json) bad.push('canonical: canonical_json differs');
  if (await M.mandateDigest(f.canonical.payload, nodeSha256Hex) !== f.canonical.digest_sha256) bad.push('canonical: digest differs');
  if (sha(Buffer.from(f.canonical.signing_context + f.canonical.canonical_json, 'utf8')) !== f.canonical.digest_sha256) bad.push('canonical: digest is not SHA-256(context + canonical JSON)');
  for (const v of f.vectors) {
    const r = await M.verifyMandate(v.document, { ...io, now: Date.parse(v.options.now), pinnedKey: v.options.pinned_key, ledger: v.options.ledger });
    if (r.verdict !== v.expect.verdict) bad.push(`${v.name}: verdict ${r.verdict}, expected ${v.expect.verdict}`);
    for (const [id, st] of Object.entries(v.expect.checks)) { const c = r.checks.find((x) => x.id === id); if (c?.status !== st) bad.push(`${v.name}: check ${id} is ${c?.status ?? 'missing'}, expected ${st}`); }
  }
  for (const a of f.anchors) {
    if (M.anchorCalldata(a.seq, a.head) !== a.calldata) bad.push(`${a.name}: calldata differs`);
    const back = M.parseAnchorCalldata(a.calldata);
    if (back?.seq !== a.seq || back?.head !== a.head) bad.push(`${a.name}: calldata does not parse back`);
  }
  for (const l of f.ledgers) {
    const r = await M.analyzeLedger(l.ledger, { ...io, now: Date.parse(l.options.now), pinnedKey: l.options.pinned_key ?? null });
    const E = l.expect;
    if (r.chain.ok !== E.chain_ok || r.chain.entries !== E.entries) bad.push(`${l.name}: chain ${r.chain.ok}/${r.chain.entries}, expected ${E.chain_ok}/${E.entries}`);
    if (r.issues.length !== E.issues) bad.push(`${l.name}: ${r.issues.length} issues, expected ${E.issues} (${r.issues.join('; ')})`);
    if (r.mandates.length !== E.mandates.length) bad.push(`${l.name}: ${r.mandates.length} mandates, expected ${E.mandates.length}`);
    for (const [i, m] of E.mandates.entries()) for (const [k, v] of Object.entries(m)) if (r.mandates[i]?.[k] !== v) bad.push(`${l.name}: mandate ${i} ${k} is ${r.mandates[i]?.[k]}, expected ${v}`);
    if (r.anchors.length !== E.anchors.length) bad.push(`${l.name}: ${r.anchors.length} anchors, expected ${E.anchors.length}`);
    for (const [i, a] of E.anchors.entries()) for (const [k, v] of Object.entries(a)) if (r.anchors[i]?.[k] !== v) bad.push(`${l.name}: anchor ${i} ${k} is ${r.anchors[i]?.[k]}, expected ${v}`);
  }
  return bad;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = JSON.stringify(file, null, 2) + '\n';
  const problems = await checkVectors(file);
  if (problems.length) { console.error(`the generated vectors do not hold:\n  ${problems.join('\n  ')}`); process.exit(1); }
  if (process.argv.includes('--check')) {
    const have = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') : '';
    if (have !== text) { console.error(`${path.relative(root, OUT)} is out of date: run node server/scripts/mandate-vectors.mjs`); process.exit(1); }
    const again = await checkVectors(JSON.parse(have));
    if (again.length) { console.error(again.join('\n')); process.exit(1); }
    console.log(`${path.relative(root, OUT)}: ${vectors.length} mandate vectors, ${anchors.length} anchor vectors and ${ledgers.length} ledger vectors hold`);
  } else {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, text);
    console.log(`wrote ${path.relative(root, OUT)}: ${vectors.length} mandate vectors, ${anchors.length} anchor vectors, ${ledgers.length} ledger vectors`);
  }
}
