#!/usr/bin/env node
// Generates the merchant statement v1 test vectors (docs/specs/vectors/merchant-statement-v1.json) from fixed throwaway
// keys and a fixed clock, then re-verifies every vector with the reference verifier (server/src/merchant-core.js) and
// fails if a verdict, a category or a check differs from what the vector expects. test/merchant-statements.js runs the
// same file; other implementations can use it to check their canonical form, signatures, verdicts and matching.
//
//   node server/scripts/merchant-vectors.mjs           # rewrite the vectors file
//   node server/scripts/merchant-vectors.mjs --check   # verify the committed file is what this script produces
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as M from '../src/merchant-core.js';
import { fingerprintFromHex, signingBytes as keysSigningBytes, KEYS_TYPE, KEYS_VERSION } from '../src/verified-core.js';
import { canonNetwork } from '../src/x402-networks.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const VECTORS_FILE = path.join(root, 'docs', 'specs', 'vectors', 'merchant-statement-v1.json');
const NOW = '2026-12-10T12:00:00.000Z';
const T = Date.parse(NOW);
const iso = (ms) => new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
const DAY = 86400e3;
const PKCS8_PREFIX = '302e020100300506032b657004220420';
const keyFromSeed = (seedHex) => {
  const priv = crypto.createPrivateKey({ key: Buffer.from(PKCS8_PREFIX + seedHex, 'hex'), format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).toString('base64');
  return { priv, pub, fp: fingerprintFromHex(crypto.createHash('sha256').update(Buffer.from(pub, 'base64')).digest('hex')), seed: seedHex };
};
const K = { merchant: keyFromSeed('61'.repeat(32)), issuer: keyFromSeed('62'.repeat(32)), issuer_old: keyFromSeed('63'.repeat(32)), issuer_revoked: keyFromSeed('64'.repeat(32)), stranger: keyFromSeed('65'.repeat(32)) };
const block = (k) => ({ alg: 'Ed25519', public_key: k.pub, fingerprint: k.fp });
const sha = (b) => crypto.createHash('sha256').update(Buffer.from(b)).digest('hex');
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAY = '0x1111111111111111111111111111111111111111', PAY2 = '0x2222222222222222222222222222222222222222';

const ENDPOINTS = [
  { method: 'GET', path: '/v1/weather', accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC, pay_to: PAY, max_amount: '10000' }] },
  { method: 'GET', path: '/v1/reports/*', accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC, pay_to: PAY, max_amount: '50000' }, { scheme: 'upto', network: 'eip155:8453', asset: USDC, pay_to: PAY, max_amount: '200000' }] },
  { method: '*', path: '/v2/**', accepts: [{ scheme: 'exact', network: 'eip155:84532', asset: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', pay_to: PAY2, max_amount: '1000' }] },
];
const payload = (signer, role, over = {}) => ({
  type: M.MERCHANT_TYPE, version: M.MERCHANT_VERSION, id: 'lm_00000000000000a1', issued_at: iso(T - DAY), expires_at: iso(T + 29 * DAY),
  domain: 'api.example.com', merchant: { key: block(K.merchant), name: 'Example Data API' }, issuer: { ...block(signer), role }, endpoints: ENDPOINTS, ...over,
});
const sign = (p, k) => ({ payload: p, signature: { alg: 'Ed25519', public_key: k.pub, value: crypto.sign(null, Buffer.from(M.merchantSigningBytes(p)), k.priv).toString('base64') } });
const keyDoc = (signer = K.merchant) => {
  const p = {
    type: KEYS_TYPE, version: KEYS_VERSION, id: 'lk_00000000000000b1', issued_at: iso(T - 2 * DAY), owner: block(signer),
    keys: [
      { ...block(K.merchant), role: 'owner', valid_from: iso(T - 60 * DAY), valid_until: null, label: 'merchant key' },
      { ...block(K.issuer_old), role: 'issuer', valid_from: iso(T - 60 * DAY), valid_until: iso(T - 10 * DAY), label: 'rotated out' },
      { ...block(K.issuer), role: 'issuer', valid_from: iso(T - 10 * DAY), valid_until: null, label: 'current signing key' },
      { ...block(K.issuer_revoked), role: 'issuer', valid_from: iso(T - 60 * DAY), valid_until: null, label: 'revoked' },
    ],
    revoked: [{ fingerprint: K.issuer_revoked.fp, revoked_at: iso(T - 3 * DAY), reason: 'key file copied' }],
  };
  return { payload: p, signature: { alg: 'Ed25519', public_key: signer.pub, value: crypto.sign(null, Buffer.from(keysSigningBytes(p)), signer.priv).toString('base64') } };
};

/** The vectors: [name, document (object or text), options, expected verdict, expected category, expected check statuses]. */
function build() {
  const valid = { statement: sign(payload(K.merchant, 'owner'), K.merchant) };
  const tampered = structuredClone(valid); tampered.statement.payload.endpoints[0].accepts[0].pay_to = '0x3333333333333333333333333333333333333333';
  const withIssuer = { statement: sign(payload(K.issuer, 'issuer', { id: 'lm_00000000000000a2' }), K.issuer), keys: keyDoc() };
  const dup = { statement: sign(payload(K.merchant, 'owner', { id: 'lm_00000000000000a9', endpoints: [ENDPOINTS[0], ENDPOINTS[0]] }), K.merchant) };
  const V = [
    ['valid: signed by the merchant key, served on its domain', valid, { host: 'api.example.com' }, 'valid', null, { format: 'pass', signature: 'pass', key: 'pass', keys: 'skip', time: 'pass', domain: 'pass', consistency: 'pass' }],
    ['valid as text: the served bytes (strict JSON)', JSON.stringify(valid), { host: 'api.example.com' }, 'valid', null, { format: 'pass', signature: 'pass' }],
    ['tamper: a pay-to changed after signing', tampered, { host: 'api.example.com' }, 'invalid', 'signature', { format: 'pass', signature: 'fail' }],
    ['domain: the same document served on another domain', valid, { host: 'mirror.example.net' }, 'invalid', 'domain', { signature: 'pass', domain: 'fail' }],
    ['domain: not given (a file handed over) is skipped, never a pass', valid, {}, 'valid', null, { domain: 'skip' }],
    ['expired: the verifier clock is past expires_at', valid, { host: 'api.example.com', now: T + 30 * DAY }, 'invalid', 'expired', { time: 'fail' }],
    ['time: valid for more than 90 days', { statement: sign(payload(K.merchant, 'owner', { id: 'lm_00000000000000a3', expires_at: iso(T + 95 * DAY) }), K.merchant) }, { host: 'api.example.com' }, 'invalid', 'time', { time: 'fail' }],
    ['rotation: an issuer key listed in the merchant key document', withIssuer, { host: 'api.example.com' }, 'valid', null, { key: 'pass', keys: 'pass' }],
    ['rotation: an issuer key without a key document', { statement: withIssuer.statement }, { host: 'api.example.com' }, 'invalid', 'keys', { keys: 'fail' }],
    ['rotation: signed by a key rotated out before issued_at', { statement: sign(payload(K.issuer_old, 'issuer', { id: 'lm_00000000000000a4' }), K.issuer_old), keys: keyDoc() }, { host: 'api.example.com' }, 'invalid', 'rotated_out', { keys: 'fail' }],
    ['revocation: signed by a revoked key (dated before the revocation)', { statement: sign(payload(K.issuer_revoked, 'issuer', { id: 'lm_00000000000000a5', issued_at: iso(T - 5 * DAY) }), K.issuer_revoked), keys: keyDoc() }, { host: 'api.example.com' }, 'invalid', 'revoked', { keys: 'fail' }],
    ['keys: a key document signed by another key', { statement: withIssuer.statement, keys: keyDoc(K.stranger) }, { host: 'api.example.com' }, 'invalid', 'keys', { keys: 'fail' }],
    ['key: role owner, but not the merchant key', { statement: sign(payload(K.stranger, 'owner', { id: 'lm_00000000000000a6' }), K.stranger) }, { host: 'api.example.com' }, 'invalid', 'key', { key: 'fail' }],
    ['consistency: one endpoint listed twice', dup, { host: 'api.example.com' }, 'invalid', 'consistency', { consistency: 'fail' }],
    ['format: an unknown payload field', { statement: sign({ ...payload(K.merchant, 'owner'), rating: 5 }, K.merchant) }, { host: 'api.example.com' }, 'invalid', 'format', { format: 'fail' }],
    ['format: a legacy network name instead of CAIP-2', { statement: sign(payload(K.merchant, 'owner', { endpoints: [{ ...ENDPOINTS[0], accepts: [{ ...ENDPOINTS[0].accepts[0], network: 'base' }] }] }), K.merchant) }, { host: 'api.example.com' }, 'invalid', 'format', { format: 'fail' }],
    ['not_json: duplicate member names', `{"statement":${JSON.stringify(valid.statement)},"statement":${JSON.stringify(tampered.statement)}}`, { host: 'api.example.com' }, 'invalid', 'not_json', { format: 'fail' }],
    ['too_large: more than 65536 bytes', `{"statement":{"payload":{"pad":"${'x'.repeat(M.MAX_DOCUMENT_BYTES)}"}}}`, { host: 'api.example.com' }, 'invalid', 'too_large', { format: 'fail' }],
  ];
  const vectors = V.map(([name, document, o, verdict, code, checks]) => ({
    name, document, options: { ...(o.host && { host: o.host }), ...(o.now && { now: iso(o.now) }) },
    ...(typeof document === 'object' && { signing_bytes_sha256: sha(M.merchantSigningBytes(document.statement.payload)) }),
    expect: { verdict, error_code: code, checks },
  }));
  const opt = (over) => ({ url: 'https://api.example.com/v1/weather', method: 'GET', scheme: 'exact', network: 'base', asset: USDC, payTo: PAY, amount: '10000', ...over });
  const options = [
    ['the signed pay-to at the signed maximum', opt({}), { endpoint_in_statement: true, pay_to_in_statement: true, price_within_statement: true }],
    ['a query string does not matter; the v1 name "base" is eip155:8453', opt({ url: 'https://api.example.com/v1/weather?city=oslo' }), { endpoint_in_statement: true, pay_to_in_statement: true, price_within_statement: true }],
    ['pay-to swapped', opt({ payTo: '0x3333333333333333333333333333333333333333' }), { endpoint_in_statement: true, pay_to_in_statement: false, price_within_statement: false, reason: 'pay_to not in merchant statement' }],
    ['price one unit above the maximum', opt({ amount: '10001' }), { endpoint_in_statement: true, pay_to_in_statement: true, price_within_statement: false, reason: 'price above the merchant statement maximum' }],
    ['a scheme the merchant did not sign for this path', opt({ scheme: 'upto' }), { endpoint_in_statement: true, pay_to_in_statement: true, price_within_statement: false, reason: 'scheme not in merchant statement' }],
    ['"*" matches one segment', opt({ url: 'https://api.example.com/v1/reports/q3', scheme: 'upto', amount: '200000' }), { endpoint_in_statement: true, pay_to_in_statement: true, price_within_statement: true }],
    ['"*" does not match two segments', opt({ url: 'https://api.example.com/v1/reports/q3/full' }), { endpoint_in_statement: false, pay_to_in_statement: false, price_within_statement: false, reason: 'endpoint not in merchant statement' }],
    ['"**" matches any depth, any method', opt({ url: 'https://api.example.com/v2/a/b/c', method: 'POST', network: 'base-sepolia', asset: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', payTo: PAY2, amount: '1000' }), { endpoint_in_statement: true, pay_to_in_statement: true, price_within_statement: true }],
    ['the right pay-to on another network', opt({ network: 'base-sepolia' }), { endpoint_in_statement: true, pay_to_in_statement: false, price_within_statement: false, reason: 'pay_to not in merchant statement' }],
    ['another method on a GET path', opt({ method: 'POST' }), { endpoint_in_statement: false, pay_to_in_statement: false, price_within_statement: false, reason: 'endpoint not in merchant statement' }],
    ['another host', opt({ url: 'https://evil.example.com/v1/weather' }), { endpoint_in_statement: false, pay_to_in_statement: false, price_within_statement: false, reason: 'the URL is not on the domain of the merchant statement' }],
    ['no amount: the price cannot be compared', opt({ amount: null }), { endpoint_in_statement: true, pay_to_in_statement: true, price_within_statement: null, reason: 'the live option has no comparable scheme or amount' }],
  ].map(([name, option, expect]) => ({ name, statement: 'valid: signed by the merchant key, served on its domain', option, expect: { ...expect, reason: expect.reason ?? null } }));
  return {
    spec: 'docs/specs/merchant-statement-v1.md', generated_by: 'server/scripts/merchant-vectors.mjs', now: NOW,
    note: 'Throwaway keys from fixed seeds (PKCS#8 = 302e020100300506032b657004220420 + seed). Verify every vector at the file\'s `now` (or its options.now) with options.host as the serving domain; compare the verdict, the category and the listed checks. signing_bytes_sha256 is SHA-256 over the exact bytes signed (context line + canonical JSON of the payload). Options are compared with the statement of the named vector; network names map to CAIP-2 as x402 v1 names them (base = eip155:8453, base-sepolia = eip155:84532). A statement proves what the merchant signed, not that it is honest: nothing here is certified by anyone.',
    context: M.MERCHANT_CONTEXT,
    keys: Object.fromEntries(Object.entries(K).map(([k, v]) => [k, { seed: v.seed, public_key: v.pub, fingerprint: v.fp }])),
    vectors, options,
  };
}

const verifyEd25519 = async (spki, msg, sig) => { try { const k = crypto.createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' }); return crypto.verify(null, Buffer.from(msg), k, Buffer.from(sig)); } catch { return false; } };
const sha256Hex = async (b) => sha(b);
/** Re-verifies a vectors document. @returns {Promise<string[]>} the vectors that do not give what they expect */
export async function checkVectors(doc) {
  const bad = [];
  const now = Date.parse(doc.now);
  for (const v of doc.vectors) {
    const r = await M.verifyMerchantDocument(v.document, { now: v.options.now ? Date.parse(v.options.now) : now, host: v.options.host ?? null, verifyEd25519, sha256Hex });
    const got = Object.fromEntries(r.checks.map((c) => [c.id, c.status]));
    const checksOk = Object.entries(v.expect.checks).every(([id, st]) => got[id] === st);
    const bytesOk = !v.signing_bytes_sha256 || sha(M.merchantSigningBytes(v.document.statement.payload)) === v.signing_bytes_sha256;
    if (r.verdict !== v.expect.verdict || r.error_code !== v.expect.error_code || !checksOk || !bytesOk) bad.push(`${v.name}: got ${r.verdict}/${r.error_code} ${JSON.stringify(got)}`);
  }
  for (const o of doc.options) {
    const st = doc.vectors.find((v) => v.name === o.statement);
    const r = M.checkOption(st.document.statement.payload, o.option, { canonNetwork });
    const sorted = (x) => JSON.stringify(Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))));
    if (sorted(r) !== sorted(o.expect)) bad.push(`option ${o.name}: got ${JSON.stringify(r)}`);
  }
  return bad;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const doc = build();
  const text = `${JSON.stringify(doc, null, 1)}\n`;
  const bad = await checkVectors(doc);
  if (bad.length) { console.error(`the reference verifier disagrees with ${bad.length} vector(s):\n  ${bad.join('\n  ')}`); process.exit(1); }
  if (process.argv.includes('--check')) {
    const cur = fs.existsSync(VECTORS_FILE) ? fs.readFileSync(VECTORS_FILE, 'utf8').replace(/\r\n/g, '\n') : null;
    if (cur !== text) { console.error(`${path.relative(root, VECTORS_FILE)} is not what server/scripts/merchant-vectors.mjs writes: run it and commit the result`); process.exit(1); }
    console.log(`${doc.vectors.length} vectors and ${doc.options.length} option checks: the committed file is current and verifies`);
  } else {
    fs.writeFileSync(VECTORS_FILE, text);
    console.log(`wrote ${path.relative(root, VECTORS_FILE)}: ${doc.vectors.length} vectors, ${doc.options.length} option checks, all verified`);
  }
}
