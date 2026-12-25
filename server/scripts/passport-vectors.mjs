#!/usr/bin/env node
// Generates the Agent Passport v1 test vectors (docs/specs/vectors/passport-v1.json) from fixed throwaway keys, a fixed
// clock and a seeded generator, then re-verifies every vector with the reference verifier (server/src/passport-core.js)
// and fails if a verdict or a check differs from what the vector expects. The Mini App's passport tests run the same
// file through WebCrypto; other implementations can use it to check their canonicalization, token codec, signatures
// and verdicts.
//
//   node server/scripts/passport-vectors.mjs           # rewrite the vectors file
//   node server/scripts/passport-vectors.mjs --check   # verify the committed file is what this script produces
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as C from '../src/passport-core.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(root, 'docs', 'specs', 'vectors', 'passport-v1.json');
const NOW = Date.parse('2026-12-25T12:00:00Z');
const DAY = 86400e3;
const node = {
  verifyEd25519: async (spki, msg, sig) => crypto.verify(null, Buffer.from(msg), crypto.createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' }), Buffer.from(sig)),
  sha256Hex: async (b) => crypto.createHash('sha256').update(b).digest('hex'),
};

// Ed25519 keys from 32-byte seeds (PKCS#8 = fixed prefix + seed): the same seed gives the same key in every language
const PKCS8_PREFIX = '302e020100300506032b657004220420';
const keyFromSeed = (seedHex) => {
  const priv = crypto.createPrivateKey({ key: Buffer.from(PKCS8_PREFIX + seedHex, 'hex'), format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).toString('base64');
  return { priv, pub, seed: seedHex };
};
const K = { owner: keyFromSeed('a1'.repeat(32)), other: keyFromSeed('b2'.repeat(32)), ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`k${i}`, keyFromSeed(((i + 3) * 17).toString(16).padStart(2, '0').repeat(32))])) };

// a seeded generator (xorshift32): the same file every run
let st = 0x9e3779b9;
const rnd = () => { st ^= st << 13; st >>>= 0; st ^= st >>> 17; st ^= st << 5; st >>>= 0; return st / 2 ** 32; };
const int = (n) => Math.floor(rnd() * n);
const pick = (a) => a[int(a.length)];
const hex = (n) => Array.from({ length: n }, () => int(16).toString(16)).join('');
const b64u = (n) => C.b64urlEncode(Uint8Array.from({ length: n }, () => int(256)));
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');

async function payloadFor(k, o = {}) {
  const iat = o.iat ?? NOW - DAY;
  const limits = {
    per_payment_usd: 5, daily_usd: 30, hard_cap_usd: 500, micro_allowance_usd: 1, per_hour: { payments: 20, micro: 10 },
    approval: { above_usd: 1, denied_above_usd: 500, new_recipient: 'approve', every_payment: true },
    pre_approval: { grant_max_usd: 30, session_daily_cap_usd: 30, intent_daily_cap_usd: 30 },
    budgets: [{ rule: 'api-weekly', over: 'needs_approval', weekly_usd: 20, window: 'calendar', per: ['counterparty'] }],
    chains: ['base-sepolia', 'base'], assets: { 'base-sepolia': 'USDC', base: 'USDC' }, allowlist: 0, denylist: 2, counterparty_budgets: 1,
    policy_file: { rules: 3, sha256: 'c0ffee'.padEnd(64, '0') }, ...o.limits,
  };
  const p = {
    type: C.PASSPORT_TYPE, v: C.PASSPORT_VERSION, id: `lp_${o.id ?? '0123456789abcdef'}`, nonce: o.nonce ?? 'AAECAwQFBgcICQoLDA0ODw',
    issued_at: iso(iat), expires_at: iso(o.exp ?? iat + 7 * DAY), owner: { public_key: k.pub },
    agent: { id: 'default', label: o.label === undefined ? 'Research bot' : o.label, mode: 'single-agent' },
    machine: o.machine === undefined ? { id: 'm1Q2w3E4r5T6y7U8i9O0pA', sign_pub: `B${'A'.repeat(86)}` } : o.machine,
    leeway: { version: '1.9.0' },
    setup: { profile: 'full', can_sign: true, execution: true, isolation: o.isolation ?? 'container', isolation_detail: 'docker, root filesystem read-only, uid 65532', owner_trust: 'confirmed', probation: false, team: false },
    limits, policy_hash: '', wallets: o.wallets ?? ['0x1111111111111111111111111111111111111111'],
  };
  p.policy_hash = o.policyHash ?? await C.policyHash(limits, node.sha256Hex);
  return p;
}
const sign = (p, k) => C.envelopeOf(p, crypto.sign(null, Buffer.from(C.signingBytes(p)), k.priv).toString('base64'));
const clone = (x) => JSON.parse(JSON.stringify(x));
const fpOf = async (k) => C.fingerprint(C.spkiOf(k.pub), node.sha256Hex);

const vectors = [];
const add = (name, input, opts = {}) => vectors.push({ name, input, now: iso(opts.now ?? NOW), options: { expectKey: opts.expectKey ?? null, pinned: opts.pinned ?? [], machine: opts.machine ?? null } });

const good = sign(await payloadFor(K.owner), K.owner);
const tok = C.encodeToken(good);
add('valid token', tok);
add('valid link', C.linkOf(good));
add('valid file (pretty JSON)', JSON.stringify(good, null, 2));
add('valid, expected key by fingerprint', tok, { expectKey: await fpOf(K.owner) });
add('valid, expected key by public key', tok, { expectKey: K.owner.pub });
add('valid, pinned before: same owner as before', tok, { pinned: [(await fpOf(K.owner)).replace(/:/g, '').toLowerCase()] });
add('valid, the machine reports the same policy', tok, { machine: { id: good.passport.machine.id, policy_hash: good.passport.policy_hash, source: 'the Owner Console' } });
add('stale: the machine reports another policy', tok, { machine: { id: good.passport.machine.id, policy_hash: 'd'.repeat(64), source: 'the Owner Console' } });
add('stale: same: true', tok, { machine: { same: true, policy_hash: 'e'.repeat(64) } });
add('another machine: not compared', tok, { machine: { id: 'zzzzzzzzzzzzzzzzzzzzzz', policy_hash: 'e'.repeat(64) } });
add('wrong key: another owner was expected', tok, { expectKey: await fpOf(K.other) });
add('expired', tok, { now: Date.parse(good.passport.expires_at) + 1000 });
add('not yet valid', tok, { now: Date.parse(good.passport.issued_at) - 3600e3 });
add('within the clock skew', tok, { now: Date.parse(good.passport.issued_at) - 60e3 });
{ const e = clone(good); e.passport.limits.daily_usd = 3000; add('tampered: a limit', C.encodeToken(e)); }
{ const e = clone(good); e.passport.limits.daily_usd = 3000; e.passport.policy_hash = await C.policyHash(e.passport.limits, node.sha256Hex); add('tampered: a limit and its policy hash', C.encodeToken(e)); }
{ const e = clone(good); e.passport.wallets = ['0x2222222222222222222222222222222222222222']; add('tampered: the wallet', JSON.stringify(e)); }
{ const e = clone(good); e.passport.owner.public_key = K.other.pub; add('tampered: another public key on the card', C.encodeToken(e)); }
{ const e = clone(good); const s = Buffer.from(e.signature, 'base64'); s[10] ^= 4; e.signature = s.toString('base64'); add('tampered: the signature', C.encodeToken(e)); }
{ const p = await payloadFor(K.owner, { policyHash: 'f'.repeat(64) }); add('the policy hash does not match the limits (signed)', C.encodeToken(sign(p, K.owner))); }
{ const p = await payloadFor(K.owner, { exp: NOW + 31 * DAY - DAY }); add('valid for more than 30 days', C.encodeToken(sign(p, K.owner))); }
{ const e = clone(good); e.passport.extra = true; add('an unknown field', JSON.stringify(e)); }
add('a token cut short', tok.slice(0, Math.floor(tok.length / 2)));
add('a token with one character changed', tok.slice(0, 30) + (tok[30] === 'A' ? 'B' : 'A') + tok.slice(31));
add('not a passport', 'hello');
add('a wrong prefix', `lp2_${tok.slice(4)}`);
add('an oversized token', `lp1_${'A'.repeat(2100)}`);
add('a token of pretty JSON (not canonical)', C.TOKEN_PREFIX + C.b64urlEncode(C.deflateRawDict(new TextEncoder().encode(JSON.stringify(good, null, 1)))));
// hands-on review 1.10, F4: an array where a string belongs is a format error (never coerced with String()), and a file
// nested deeper than a passport can be is refused before its shape is read (the fuzz crash inputs were 5,000 deep)
{
  const fileOf = (mut) => { const e = clone(good); mut(e.passport); return JSON.stringify(e); };
  let deep = 'USDC'; for (let i = 0; i < 40; i++) deep = [deep];
  add('a file with an array where an asset symbol belongs', fileOf((p) => { p.limits.assets.base = [['USDC']]; }));
  add('a file with an array as the machine id', fileOf((p) => { p.machine.id = [[p.machine.id]]; }));
  add('a file nested 40 levels deep', fileOf((p) => { p.limits.assets.base = deep; }));
}
add('signed by another owner (valid by itself)', C.encodeToken(sign(await payloadFor(K.other), K.other)));

// randomized: 120 passports by 6 keys, each with one tampered copy
const keys = Object.keys(K).filter((k) => /^k\d$/.test(k)).map((k) => K[k]);
for (let i = 0; i < 120; i++) {
  const k = pick(keys);
  const iat = NOW - int(40) * DAY - int(86400) * 1000;
  const budgets = Array.from({ length: int(4) }, (_, j) => ({ rule: `rule-${j}-${hex(3)}`, over: pick(['needs_approval', 'deny']), ...(rnd() < 0.5 && { daily_usd: int(1000) / 4 }), weekly_usd: int(5000) / 2, window: pick(['calendar', 'rolling']), ...(rnd() < 0.5 && { per: pick([['agent'], ['counterparty'], ['agent', 'counterparty']]) }) }));
  const p = await payloadFor(k, {
    iat, exp: iat + (1 + int(30)) * DAY, id: hex(16), nonce: b64u(16), label: pick([null, 'Bot', 'Ресерч бот', 'agent été', 'x'.repeat(40), '数据 агент']),
    isolation: pick(C.ISOLATION), machine: rnd() < 0.5 ? null : { id: b64u(16).slice(0, 22), sign_pub: `B${b64u(64).slice(0, 86)}` },
    wallets: Array.from({ length: int(5) }, () => `0x${hex(40)}`),
    limits: { per_payment_usd: int(1000) / 10, daily_usd: int(100000) / 100, denylist: int(50), budgets, chains: pick([[], ['base'], ['base-sepolia', 'base', 'arbitrum']]) },
  });
  p.wallets = [...new Set(p.wallets)];
  const e = sign(p, k);
  const machine = rnd() < 0.3 ? { same: true, policy_hash: rnd() < 0.5 ? p.policy_hash : hex(64) } : null;
  add(`random ${i}`, C.encodeToken(e), { machine });
  // and one tampered copy, by turns: a limit raised, a signature bit flipped, the expiry moved
  const t = clone(e);
  if (i % 3 === 0) { t.passport.limits.hard_cap_usd += 1; add(`random ${i}: a limit raised`, C.encodeToken(t), { machine }); }
  else if (i % 3 === 1) { const s = Buffer.from(t.signature, 'base64'); s[int(64)] ^= 1 << int(8); t.signature = s.toString('base64'); add(`random ${i}: a signature bit`, C.encodeToken(t), { machine }); }
  else { t.passport.expires_at = iso(Date.parse(t.passport.expires_at) + DAY); add(`random ${i}: the expiry moved`, C.encodeToken(t), { machine }); }
}

// expected results from the reference verifier
for (const v of vectors) {
  const r = await C.verifyPassport(v.input, { now: Date.parse(v.now), ...node, ...v.options });
  v.expect = { verdict: r.verdict, fingerprint: r.fingerprint, pin: r.pin, stale: r.stale, checks: r.checks.map((c) => `${c.id}:${c.status}`) };
}
const doc = {
  description: 'Leeway Agent Passport v1 test vectors (docs/PASSPORT.md). Generated by server/scripts/passport-vectors.mjs from throwaway keys; never use these keys for anything else.',
  keys: Object.fromEntries(Object.entries(K).map(([n, k]) => [n, { seed_hex: k.seed, public_key: k.pub }])),
  token_dictionary_sha256: crypto.createHash('sha256').update(C.tokenDictionary()).digest('hex'),
  vectors,
};
// one vector per line: small, and a diff shows which vector changed
const text = `${JSON.stringify({ ...doc, vectors: [] }).slice(0, -3)}[\n${vectors.map((v) => JSON.stringify(v)).join(',\n')}\n]}\n`;

// sanity: the cases above must give the verdicts their names say
const want = { 'valid token': 'valid', 'stale: the machine reports another policy': 'stale', expired: 'expired', 'not yet valid': 'not-yet-valid', 'wrong key: another owner was expected': 'invalid', 'tampered: a limit and its policy hash': 'invalid', 'valid for more than 30 days': 'invalid', 'a token of pretty JSON (not canonical)': 'invalid', 'another machine: not compared': 'valid' };
const wrong = Object.entries(want).filter(([n, verdict]) => vectors.find((v) => v.name === n)?.expect.verdict !== verdict);
if (wrong.length) { console.error(`passport vectors: unexpected verdicts: ${wrong.map(([n]) => n).join(', ')}`); process.exit(1); }

if (process.argv.includes('--check')) {
  let cur = '';
  try { cur = fs.readFileSync(OUT, 'utf8'); } catch { /* missing */ }
  if (cur !== text) { console.error(`${path.relative(root, OUT)} is out of date: run node server/scripts/passport-vectors.mjs`); process.exit(1); }
  console.log(`passport vectors: ${vectors.length} vectors, up to date`);
} else {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, text);
  console.log(`passport vectors: wrote ${vectors.length} vectors to ${path.relative(root, OUT)}`);
}
