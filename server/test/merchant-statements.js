// Merchant statements (preview, docs/specs/merchant-statement-v1.md): the test vectors, signing and verifying with the
// seller CLI's helpers (tamper, domain, expiry, size, malformed input), key rotation and revocation through the merchant's
// key document, `leeway-mcp merchant` itself (the key never goes into Leeway's own folders, never over a file), the three
// x402_index facts the server derives from the index (the server verifies every carried statement again: the index can
// withhold a statement but not make one up), and the policy decisions of examples/policies/signed-merchants.json through
// the real evaluate(): within the statement and under the micro-allowance it passes; a swapped pay-to, a price above the
// signed maximum, no statement or no index are held. Offline: the index is a local signed file, no fetch.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-merchant-'));
const DAY = 86_400_000;
const NOW = Date.now();
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAY = '0x1111111111111111111111111111111111111111', EVIL = '0x9999999999999999999999999999999999999999';

// the publisher key of the index (Ed25519) and the server's environment: scratch files only, the example policy in force
const { publicKey: ixPub, privateKey: ixPriv } = crypto.generateKeyPairSync('ed25519');
const PUB = ixPub.export({ type: 'spki', format: 'der' }).toString('base64');
const indexFile = path.join(dir, 'index', 'index.json');
for (const d of ['srv', 'index', 'state', 'owner']) fs.mkdirSync(path.join(dir, d), { recursive: true });
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_VERIFIED_ISSUER_KEY_FILE: path.join(dir, 'state', 'issuer-key.json'),
  LEEWAY_LEDGER: path.join(dir, 'srv', 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'srv', 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'srv', 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'srv', 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'srv', 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner', 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.10',
  LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_POLICY_FILE: path.join(ROOT, 'examples', 'policies', 'signed-merchants.json'), LEEWAY_X402_INDEX: indexFile, LEEWAY_X402_INDEX_PUBKEY: PUB,
});
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_PROFILE', 'LEEWAY_TOOLS', 'LEEWAY_SESSION_TEMPLATES', 'LEEWAY_SESSIONS_FILE', 'LEEWAY_RADAR_PAUSE_ON', 'LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_VERIFIED_DIR', 'LEEWAY_WALLET_FILE']) delete process.env[k];

const MC = await import('../src/merchant-core.js');
const M = await import('../src/merchant.js');
const IX = await import('../src/x402index.js');
const PF = await import('../src/policyfile.js');
const { evaluate } = await import('../src/policy.js');
const { checkVectors, VECTORS_FILE } = await import('../scripts/merchant-vectors.mjs');
const { checkMerchantClaims } = await import('../scripts/merchant-claims.mjs');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const section = (s) => console.log(`\n— ${s}`);
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const verify = (doc, o = {}) => MC.verifyMerchantDocument(doc, { now: NOW, host: 'shop.example', verifyEd25519: M.nodeVerifyEd25519, sha256Hex: M.nodeSha256Hex, ...o });
const draft = (over = {}) => ({ domain: 'shop.example', name: 'Shop', endpoints: [
  { method: 'GET', path: '/v1/data', accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC, pay_to: PAY, max_amount: '50000' }] },
  { method: 'GET', path: '/v1/*', accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC, pay_to: PAY, max_amount: '10000' }] },
], ...over });

/* ================= vectors ================= */
section('test vectors (docs/specs/vectors/merchant-statement-v1.json)');
{
  const doc = JSON.parse(fs.readFileSync(VECTORS_FILE, 'utf8'));
  const bad = await checkVectors(doc);
  check(`every vector gives its verdict, category and checks (${doc.vectors.length} documents, ${doc.options.length} option checks)`, bad.length === 0 && doc.vectors.length >= 15 && doc.options.length >= 10, bad.join(' | '));
  check('the vectors cover valid, tamper, domain, expiry, rotation, revocation, oversize and malformed input', ['valid', 'signature', 'domain', 'expired', 'rotated_out', 'revoked', 'too_large', 'not_json', 'format', 'consistency', 'keys', 'key', 'time'].every((c) => doc.vectors.some((v) => (v.expect.error_code ?? 'valid') === c)));
  const r = spawnSync(process.execPath, [path.join(ROOT, 'server', 'scripts', 'merchant-vectors.mjs'), '--check'], { encoding: 'utf8', timeout: 60_000 });
  check('the committed vectors file is what merchant-vectors.mjs writes', r.status === 0, r.stderr || r.stdout);
}

/* ================= sign, verify, tamper ================= */
section('signing and verifying (the seller CLI helpers)');
const keyFile = path.join(dir, 'seller', 'merchant-key.pem');
const pubBlock = M.generateKey(keyFile, { env: process.env });
const key = M.readKey(keyFile);
const { doc: good, result, shadowed } = await M.signStatement(draft(), { signingKey: key, now: NOW - DAY, expiresSec: 2 * 86400 }); // expires NOW + 1 day
{
  check('a signed statement verifies on its own domain', (await verify(good)).verdict === 'valid' && result.ok);
  check('the merchant key is the signing key (role owner) and its fingerprint is reported', good.statement.payload.issuer.role === 'owner' && good.statement.payload.merchant.key.fingerprint === pubBlock.fingerprint && (await verify(good)).key_fingerprint === pubBlock.fingerprint);
  check('specific paths before patterns: nothing shadowed', shadowed.length === 0);
  const { shadowed: sh } = await M.signStatement(draft({ endpoints: [...draft().endpoints].reverse() }), { signingKey: key, now: NOW - DAY });
  check('a pattern before a specific path: the specific entry is reported as never used', sh.length === 1 && sh[0].index === 1 && sh[0].by === 0);
  for (const [what, mut] of [
    ['a pay-to', (d) => { d.statement.payload.endpoints[0].accepts[0].pay_to = EVIL; }],
    ['a max_amount', (d) => { d.statement.payload.endpoints[0].accepts[0].max_amount = '5000000'; }],
    ['the domain', (d) => { d.statement.payload.domain = 'evil.example'; }],
    ['the expiry', (d) => { d.statement.payload.expires_at = new Date(NOW + 80 * DAY).toISOString(); }],
    ['an added endpoint', (d) => { d.statement.payload.endpoints.push({ method: 'GET', path: '/x', accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC, pay_to: EVIL, max_amount: '1' }] }); }],
  ]) {
    const t = structuredClone(good); mut(t);
    check(`tampered after signing (${what}): invalid (signature)`, (await verify(t, { host: t.statement.payload.domain })).error_code === 'signature');
  }
  const other = crypto.generateKeyPairSync('ed25519').privateKey;
  const resigned = structuredClone(good);
  resigned.statement.payload.endpoints[0].accepts[0].pay_to = EVIL;
  resigned.statement.signature.value = crypto.sign(null, Buffer.from(MC.merchantSigningBytes(resigned.statement.payload)), other).toString('base64');
  check('re-signed by another key under the same merchant key: invalid', (await verify(resigned)).verdict === 'invalid');
  check('served on another domain: invalid (domain)', (await verify(good, { host: 'mirror.example' })).error_code === 'domain');
  check('the same domain in upper case is the same host', (await verify(good, { host: 'SHOP.example' })).verdict === 'valid');
  check('after its expiry: invalid (expired)', (await verify(good, { now: NOW + 40 * DAY })).error_code === 'expired');
  check('dated in the future: invalid (time)', (await verify(good, { now: NOW - 3 * DAY })).error_code === 'time');
  const text = JSON.stringify(good);
  check('the served text verifies like the object', (await verify(text)).verdict === 'valid');
  check(`over ${MC.MAX_DOCUMENT_BYTES} bytes: refused before parsing (too_large)`, (await verify(text + ' '.repeat(MC.MAX_DOCUMENT_BYTES))).error_code === 'too_large');
  check('duplicate member names: refused (not_json)', (await verify(`{"statement":${JSON.stringify(good.statement)},"statement":{}}`)).error_code === 'not_json');
  check('not JSON at all, or an empty body: refused', (await verify('<html>hi</html>')).verdict === 'invalid' && (await verify('')).verdict === 'invalid');
  check('nesting deeper than the strict parser allows: refused', (await verify('['.repeat(100) + ']'.repeat(100))).verdict === 'invalid');
  check('a statement with an unknown field (say, a rating): refused (format)', await (async () => { const p = { ...good.statement.payload, rating: 5 }; const d = { statement: { payload: p, signature: { ...good.statement.signature, value: crypto.sign(null, Buffer.from(MC.merchantSigningBytes(p)), key).toString('base64') } } }; return (await verify(d)).error_code === 'format'; })());
  check('statements longer than 90 days cannot be signed', await M.signStatement(draft(), { signingKey: key, expiresSec: 120 * 86400 }).then(() => false, () => true) && throws(() => M.parseExpires('120d'), /between 1h and 90d/));
  check('a path that does not start with "/" is refused at signing', await M.signStatement(draft({ endpoints: [{ method: 'GET', path: 'v1/no-slash', accepts: draft().endpoints[0].accepts }] }), { signingKey: key }).then(() => false, (e) => /not well formed/.test(e.message)));
  check('the summary says what was signed, never "verified merchant" or "certified"', /shop\.example/.test(result.summary) && !/verified merchant|\bcertified\b|\btrusted\b|\bsafe\b/i.test(result.summary) && /not a certification/.test(result.summary));
}

/* ================= rotation and revocation ================= */
section('key rotation and revocation (the merchant key document)');
{
  const issuer = crypto.generateKeyPairSync('ed25519');
  const ifp = M.keyBlock(issuer.publicKey).fingerprint;
  const t0 = NOW - 20 * DAY;
  const keys1 = M.signKeyDocument({ merchantKey: key, addIssuers: [issuer.publicKey], now: t0 });
  const { doc: byIssuer } = await M.signStatement(draft(), { signingKey: issuer.privateKey, keys: keys1, now: NOW - DAY });
  const r1 = await verify(byIssuer);
  check('an issuer key listed in the merchant key document signs: valid, role issuer, the merchant key is the owner', r1.verdict === 'valid' && byIssuer.statement.payload.issuer.role === 'issuer' && byIssuer.statement.payload.merchant.key.fingerprint === pubBlock.fingerprint, JSON.stringify(r1.checks));
  check('the same statement without its key document: invalid (keys)', (await verify({ statement: byIssuer.statement })).error_code === 'keys');
  const strangerKeys = M.signKeyDocument({ merchantKey: crypto.generateKeyPairSync('ed25519').privateKey, addIssuers: [issuer.publicKey], now: t0 });
  check('a key document signed by another key: invalid', (await verify({ statement: byIssuer.statement, keys: strangerKeys })).verdict === 'invalid');
  // rotate the issuer out 10 days ago
  const keys2 = M.signKeyDocument({ merchantKey: key, from: keys1, rotateOut: [ifp], now: NOW - 10 * DAY });
  const { doc: before } = await M.signStatement(draft(), { signingKey: issuer.privateKey, keys: keys1, now: NOW - 12 * DAY });
  const old = { statement: before.statement, keys: keys2 };
  check('signed before the rotation, checked within 7 days of it: valid', (await verify(old, { now: NOW - 5 * DAY })).verdict === 'valid');
  check('signed before the rotation, checked more than 7 days after it: invalid (rotated_out)', (await verify(old)).error_code === 'rotated_out');
  const after = structuredClone(byIssuer); after.keys = keys2; // dated after the rotation
  check('dated after the rotation: invalid (rotated_out)', (await verify(after)).error_code === 'rotated_out');
  check('a rotated-out key cannot sign new statements with the current key document', await M.signStatement(draft(), { signingKey: issuer.privateKey, keys: keys2, now: NOW - DAY }).then(() => false, (e) => /rotated/.test(e.message)));
  // revoke a second issuer: everything it signed stops counting, whenever it was signed
  const lost = crypto.generateKeyPairSync('ed25519');
  const keys3 = M.signKeyDocument({ merchantKey: key, from: keys1, addIssuers: [lost.publicKey], now: NOW - 9 * DAY });
  const { doc: byLost } = await M.signStatement(draft(), { signingKey: lost.privateKey, keys: keys3, now: NOW - 8 * DAY });
  check('before the revocation the lost key\'s statement is valid', (await verify(byLost)).verdict === 'valid');
  const keys4 = M.signKeyDocument({ merchantKey: key, from: keys3, revoke: [M.keyBlock(lost.publicKey).fingerprint], reason: 'key file copied', now: NOW - 2 * DAY });
  check('after the revocation it is invalid (revoked), though dated before it', (await verify({ statement: byLost.statement, keys: keys4 })).error_code === 'revoked');
  check('the merchant key cannot rotate itself out or revoke itself', throws(() => M.signKeyDocument({ merchantKey: key, from: keys1, rotateOut: [pubBlock.fingerprint] }), /cannot be rotated out/) && throws(() => M.signKeyDocument({ merchantKey: key, from: keys1, revoke: [pubBlock.fingerprint] }), /cannot revoke itself/));
  check('--from a key document of another key is refused', throws(() => M.signKeyDocument({ merchantKey: crypto.generateKeyPairSync('ed25519').privateKey, from: keys1 }), /another key/));
}

/* ================= the CLI ================= */
section('leeway-mcp merchant (the seller CLI)');
{
  const lines = [];
  const run = (argv, o = {}) => M.merchantMain(argv, { out: (s) => lines.push(s), err: (s) => lines.push(s), env: process.env, ...o });
  const sk = path.join(dir, 'cli', 'key.pem');
  check('init writes a new key (and a draft)', (await run(['init', '--key', sk, '--domain', 'shop.example', '--draft', path.join(dir, 'cli', 'draft.json')])) === 0 && fs.existsSync(sk) && fs.existsSync(path.join(dir, 'cli', 'draft.json')));
  const before = fs.readFileSync(sk, 'utf8');
  check('init never overwrites a key file', (await run(['init', '--key', sk])) === 1 && fs.readFileSync(sk, 'utf8') === before);
  for (const [where, f] of [
    ['the Leeway Verified issuer key folder (LEEWAY_VERIFIED_ISSUER_KEY_FILE)', path.join(path.dirname(process.env.LEEWAY_VERIFIED_ISSUER_KEY_FILE), 'merchant.pem')],
    ['the owner key folder', path.join(path.dirname(process.env.LEEWAY_OWNER_KEY_FILE), 'merchant.pem')],
    ['the ledger folder', path.join(dir, 'srv', 'merchant.pem')],
    ['~/.leeway-mcp', path.join(os.homedir(), '.leeway-mcp', 'merchant.pem')],
    ['~/leeway-owner', path.join(os.homedir(), 'leeway-owner', 'm', 'merchant.pem')],
  ]) check(`init refuses a key inside ${where}`, (await run(['init', '--key', f])) === 1 && !fs.existsSync(f) && /Leeway's own key and state folder/.test(lines.at(-1)), lines.at(-1));
  if (process.platform !== 'win32') check('the key file is mode 600', (fs.statSync(sk).mode & 0o777) === 0o600);
  const enc = path.join(dir, 'cli', 'enc.pem');
  check('init with --passphrase-env writes an encrypted key; sign without the passphrase is refused', (await run(['init', '--key', enc, '--passphrase-env', 'MERCHANT_TEST_PASS'], { env: { ...process.env, MERCHANT_TEST_PASS: 'correct horse' } })) === 0 && /ENCRYPTED/.test(fs.readFileSync(enc, 'utf8')) && throws(() => M.readKey(enc), /encrypted/));
  const d = path.join(dir, 'cli', 'd.json');
  fs.writeFileSync(d, JSON.stringify(draft()));
  const out = path.join(dir, 'cli', 'leeway-merchant.json');
  check('sign writes the document', (await run(['sign', d, '--key', sk, '--out', out, '--expires', '7d'])) === 0 && JSON.parse(fs.readFileSync(out, 'utf8')).statement.payload.domain === 'shop.example');
  lines.length = 0;
  check('verify --domain: exit 0, VALID', (await run(['verify', out, '--domain', 'shop.example'])) === 0 && lines.some((l) => /^VALID/.test(l)) && lines.some((l) => /not that it is honest/.test(l)));
  check('verify on another domain: exit 1', (await run(['verify', out, '--domain', 'evil.example'])) === 1);
  lines.length = 0;
  check('verify without a domain: valid, with a note that the binding was not checked', (await run(['verify', out])) === 0 && lines.some((l) => /domain binding was not checked/.test(l)));
  const t = JSON.parse(fs.readFileSync(out, 'utf8')); t.statement.payload.endpoints[0].accepts[0].pay_to = EVIL; fs.writeFileSync(out + '.t', JSON.stringify(t));
  lines.length = 0;
  check('verify --json of a tampered file: exit 1, verdict invalid, category signature', (await run(['verify', out + '.t', '--domain', 'shop.example', '--json'])) === 1 && JSON.parse(lines.join('\n')).error_code === 'signature');
  fs.writeFileSync(out + '.big', 'x'.repeat(MC.MAX_DOCUMENT_BYTES + 1));
  check('verify of an oversize file: exit 1, not read', (await run(['verify', out + '.big'])) === 1);
  const blocked = async () => { throw new Error('no network in tests'); };
  check('verify of an http:// URL is refused without a request', (await run(['verify', 'http://shop.example/.well-known/leeway-merchant.json'], { fetchImpl: async () => { throw new Error('fetched'); } })) === 1);
  const served = async (url, init) => { check('verify of an https URL: no redirect followed', init.redirect === 'error'); return new Response(fs.readFileSync(out), { status: 200 }); };
  check('verify of an https URL binds the URL\'s host as the domain', (await run(['verify', 'https://shop.example/.well-known/leeway-merchant.json'], { fetchImpl: served })) === 0 && (await run(['verify', 'https://other.example/.well-known/leeway-merchant.json'], { fetchImpl: served })) === 1);
  check('verify when the fetch fails: exit 1', (await run(['verify', 'https://shop.example/x'], { fetchImpl: blocked })) === 1);
  check('keys + sign with an issuer key: the document carries the key document and verifies', await (async () => {
    const ik = path.join(dir, 'cli', 'issuer.pem'), kd = path.join(dir, 'cli', 'keys.json'), o2 = path.join(dir, 'cli', 'm2.json');
    return (await run(['init', '--key', ik])) === 0 && (await run(['keys', '--key', sk, '--add-issuer', ik, '--out', kd])) === 0
      && (await run(['sign', d, '--key', ik, '--keys', kd, '--out', o2])) === 0 && (await run(['verify', o2, '--domain', 'shop.example'])) === 0 && JSON.parse(fs.readFileSync(o2, 'utf8')).keys;
  })());
  check('no subcommand, or sign without --key: usage (exit 2)', (await run([])) === 2 && (await run(['sign', d])) === 2);
  lines.length = 0;
  check('--help, -h, help and sign --help: the usage, exit 0, nothing written', (await run(['--help'])) === 0 && (await run(['-h'])) === 0 && (await run(['help'])) === 0 && (await run(['sign', '--help'])) === 0 && lines.length === 4 && lines.every((l) => /^usage: leeway-mcp merchant init /.test(l)) && !fs.existsSync('leeway-merchant.json'), lines.join(' | '));
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'server', 'src', 'index.js'), 'merchant', '--help'], { encoding: 'utf8', timeout: 60_000, env: process.env });
  check('`leeway-mcp merchant --help` from the CLI: exit 0, the usage on stdout', cli.status === 0 && /^usage: leeway-mcp merchant init /.test(cli.stdout) && cli.stderr === '', `${cli.status} ${cli.stderr.slice(0, 200)}`);
}

/* ================= the facts the server derives from the index ================= */
section('x402_index facts: pay_to_in_merchant_statement, price_within_statement, merchant_statement_valid');
const obs = (url) => ({ url, key: url, sources: ['test'], listed_now: true, last_probe: { at: new Date(NOW - 3600_000).toISOString(), reachable: true, http_status: 402, returned_402: true, readable_402: true }, accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC, amount: '10000', pay_to: PAY }], flags: [], uptime_7d: 1 });
const rec = (doc) => ({ status: 'valid', checked_at: new Date(NOW - 3600_000).toISOString(), document: doc });
const { doc: forOther } = await M.signStatement(draft({ domain: 'other.example' }), { signingKey: key, now: NOW - DAY });
const lying = structuredClone(good); lying.statement.payload.endpoints[0].accepts[0].pay_to = EVIL;
const indexDoc = {
  schema: 'leeway-x402-index', method_version: '2.2.0', generated_at: new Date(NOW - 3600_000).toISOString(), disclaimer: 'test',
  endpoints: ['https://shop.example/v1/data', 'https://none.example/v1/data', 'https://forged.example/v1/data', 'https://lying.example/v1/data', 'https://down.example/v1/data'].map(obs),
  pay_to: {},
  merchants: {
    'https://shop.example': rec(good),
    'https://none.example': { status: 'none', checked_at: new Date(NOW - 3600_000).toISOString() },
    'https://forged.example': rec(forOther), // a real statement of another domain, listed under this origin
    'https://lying.example': rec({ ...lying }), // says valid, but the pay-to was changed after signing
    'https://down.example': { status: 'unavailable', error_code: 'http', checked_at: new Date(NOW - 3600_000).toISOString() },
    'http://plain.example': rec(good), // not https: ignored
  },
};
// the lying origin carries shop's statement with a changed pay-to; its domain is shop.example, so fix that too (still unsigned)
indexDoc.merchants['https://lying.example'].document.statement.payload.domain = 'lying.example';
const writeIndex = (doc) => { const bytes = Buffer.from(JSON.stringify(doc)); fs.writeFileSync(indexFile, bytes); fs.writeFileSync(`${indexFile}.sig`, `${crypto.sign(null, bytes, ixPriv).toString('base64')}\n`); IX.clearIndexCache(); };
writeIndex(indexDoc);
const idx = await IX.loadIndex({ now: NOW, stateFile: path.join(dir, 'srv', 'x402-index-seen.json') });
const facts = (url, { payTo = PAY, amount = '10000', network = 'base', scheme = 'exact', asset = USDC } = {}) => IX.factsFor(idx, { url, payTo, network, amount, asset, scheme, now: NOW });
{
  check('the signed index loads, with its merchant records verified here', idx.status === 'ok' && idx.signed === true && idx.merchants instanceof Map, JSON.stringify({ s: idx.status, e: idx.error_code }));
  const ok = facts('https://shop.example/v1/data');
  check('signed pay-to within the signed maximum: all three facts true', ok.policy.merchant_statement_valid === true && ok.policy.pay_to_in_merchant_statement === true && ok.policy.price_within_statement === true, JSON.stringify(ok.policy));
  const sw = facts('https://shop.example/v1/data', { payTo: EVIL });
  check('pay-to swapped: pay_to_in_merchant_statement false, the display says "pay_to not in merchant statement"', sw.policy.pay_to_in_merchant_statement === false && sw.display.merchant_statement?.reason === 'pay_to not in merchant statement' && sw.display.merchant_statement.status === 'mismatch');
  const hi = facts('https://shop.example/v1/data', { amount: '50001' });
  check('price above the signed maximum: price_within_statement false, pay-to still true', hi.policy.price_within_statement === false && hi.policy.pay_to_in_merchant_statement === true);
  check('the earliest matching entry counts: /v1/data allows 50000, /v1/other only 10000', facts('https://shop.example/v1/data', { amount: '50000' }).policy.price_within_statement === true && facts('https://shop.example/v1/other', { amount: '10001' }).policy.price_within_statement === false);
  check('no statement on the host: merchant_statement_valid false, the others unknown', facts('https://none.example/v1/data').policy.merchant_statement_valid === false && facts('https://none.example/v1/data').policy.pay_to_in_merchant_statement === null);
  check('the index lists a real statement of another domain under this origin: verified here, invalid (domain)', facts('https://forged.example/v1/data').policy.merchant_statement_valid === false && idx.merchants.get('https://forged.example').error_code === 'domain');
  check('the index says valid but the document was changed after signing: invalid here (signature)', facts('https://lying.example/v1/data').policy.merchant_statement_valid === false && idx.merchants.get('https://lying.example').error_code === 'signature');
  check('the merchant\'s statement could not be fetched: unknown (null), not false', facts('https://down.example/v1/data').policy.merchant_statement_valid === null);
  check('a host the index has no record for: all unknown', ['merchant_statement_valid', 'pay_to_in_merchant_statement', 'price_within_statement'].every((k) => facts('https://new.example/x').policy[k] === null));
  check('an http:// origin is never used', !idx.merchants.has('http://plain.example'));
  const later = IX.factsFor(idx, { url: 'https://shop.example/v1/data', payTo: PAY, network: 'base', amount: '1', asset: USDC, scheme: 'exact', now: Date.parse(good.statement.payload.expires_at) + 1 });
  check('past the statement\'s expiry (index still cached): merchant_statement_valid false', later.policy.merchant_statement_valid === false && later.display.merchant_statement.error_code === 'expired');
  { const L = IX.factsLine(sw.display); check('the approval line names the mismatch in the words of the reason, before uptime', L.includes('pay_to not in merchant statement') && (L.indexOf('uptime') < 0 || L.indexOf('pay_to not in merchant statement') < L.indexOf('uptime')), L); }
  check('the display carries the note: facts, not a certification', /not that it is honest|not a certification/.test(ok.display.merchant_statement?.note ?? ''));
  // unsigned index while a key is pinned: every fact unknown (so the rules fail closed)
  fs.writeFileSync(`${indexFile}.sig`, 'AAAA\n'); IX.clearIndexCache();
  const bad = await IX.x402IndexFacts({ url: 'https://shop.example/v1/data', payTo: PAY, network: 'base', amount: '10000', asset: USDC, scheme: 'exact', now: NOW });
  check('an index whose signature fails: the merchant facts are unknown too', bad.policy.status === 'unverified' && bad.policy.merchant_statement_valid === null && bad.policy.pay_to_in_merchant_statement === null);
  writeIndex(indexDoc);
}

/* ================= policy decisions (examples/policies/signed-merchants.json) ================= */
section('decisions under examples/policies/signed-merchants.json (micro-allowance $0.10)');
{
  const ev = (url, usd, o = {}) => {
    const f = IX.factsFor(idx, { url, payTo: o.payTo ?? PAY, network: 'base', amount: o.amount ?? String(Math.round(usd * 1e6)), asset: USDC, scheme: 'exact', now: NOW });
    const host = new URL(url).host;
    return evaluate({ valueUsd: usd, merchant: host, parties: [o.payTo ?? PAY], recipients: [], x402: true, x402Host: host, action: { type: 'x402', chain: 'base', assets: ['usdc', USDC], protocol: 'x402', x402Index: o.noIndex ? IX.unknownFacts('off') : f.policy } });
  };
  const ok = ev('https://shop.example/v1/data', 0.01);
  check('valid statement, pay-to and price within it, $0.01 under $0.10: allow (no prompt)', ok.decision === 'allow', JSON.stringify(ok.reasons));
  const sw = ev('https://shop.example/v1/data', 0.01, { payTo: EVIL });
  check('pay_to swapped: held (needs_approval), reason "pay_to not in merchant statement"', sw.decision === 'needs_approval' && sw.reasons.some((r) => /pay-to-not-in-statement/.test(r) && /pay_to not in merchant statement/.test(r)), JSON.stringify(sw.reasons));
  const hi = ev('https://shop.example/v1/other', 0.05, { amount: '50000' });
  check('price above the signed maximum ($0.05 > $0.01 signed): held, reason names the rule', hi.decision === 'needs_approval' && hi.reasons.some((r) => /price-above-statement/.test(r)), JSON.stringify(hi.reasons));
  check('no statement on the host: held', ev('https://none.example/v1/data', 0.01).decision === 'needs_approval');
  check('a statement the index lists but that does not verify here: held', ev('https://lying.example/v1/data', 0.01).decision === 'needs_approval' && ev('https://forged.example/v1/data', 0.01).decision === 'needs_approval');
  check('the statement could not be fetched (unknown): held (fail closed)', ev('https://down.example/v1/data', 0.01).decision === 'needs_approval');
  check('no index at all: held (fail closed)', ev('https://shop.example/v1/data', 0.01, { noIndex: true }).decision === 'needs_approval');
  const big = ev('https://shop.example/v1/data', 0.04);
  check('within the statement ($0.04 of $0.05 signed) and under the micro-allowance: allow', big.decision === 'allow', JSON.stringify(big.reasons));
  const over = ev('https://shop.example/v1/data', 0.2, { amount: '50000' });
  check('above $0.10, even within the statement: held (the environment and the file both ask)', over.decision === 'needs_approval');
  // a merchant key the index saw change (a new identity, e.g. after a domain takeover): every merchant fact is unknown for
  // MERCHANT_KEY_SETTLE_DAYS (fail closed), a change dated in the future too; after the window the facts count again
  {
    const m0 = idx.merchants.get('https://shop.example');
    const at = (ms) => idx.merchants.set('https://shop.example', { ...m0, key_changed_at: new Date(ms).toISOString() });
    at(NOW - 2 * DAY);
    const kc = IX.factsFor(idx, { url: 'https://shop.example/v1/data', payTo: PAY, network: 'base', amount: '10000', asset: USDC, scheme: 'exact', now: NOW });
    check('key changed 2 days ago: every merchant fact unknown, the display says key_changed and when the facts count again', ['merchant_statement_valid', 'pay_to_in_merchant_statement', 'price_within_statement'].every((k) => kc.policy[k] === null) && kc.display.merchant_statement?.status === 'key_changed' && kc.display.merchant_statement?.facts_known_again_at === new Date(NOW - 2 * DAY + IX.MERCHANT_KEY_SETTLE_DAYS * DAY).toISOString(), JSON.stringify(kc.display.merchant_statement));
    check('… and a payment the file allowed without a prompt is held (fail closed)', ev('https://shop.example/v1/data', 0.01).decision === 'needs_approval');
    { const L = IX.factsLine(kc.display); check('the approval line names the key change, its date and when the facts count again', L.includes(`merchant key changed on ${new Date(NOW - 2 * DAY).toISOString().slice(0, 10)}`) && L.includes(`until ${new Date(NOW + 5 * DAY).toISOString().slice(0, 10)}`), L); }
    at(NOW + DAY);
    check('a key change dated in the future: unknown too', ev('https://shop.example/v1/data', 0.01).decision === 'needs_approval');
    at(NOW - (IX.MERCHANT_KEY_SETTLE_DAYS + 1) * DAY);
    check('key changed 8 days ago: the facts count again (allow)', ev('https://shop.example/v1/data', 0.01).decision === 'allow');
    idx.merchants.set('https://shop.example', m0);
  }
  // a key change the signed index dates with a time that does not parse (no zone, a date only, any other text): when it
  // happened is unknown, so it counts as recent (fail closed), and the approval line says the date is unreadable
  for (const bad of ['2026-12-12T15:58:30.021', '2026-12-12', 'yesterday']) {
    writeIndex({ ...indexDoc, merchants: { ...indexDoc.merchants, 'https://shop.example': { ...rec(good), key_changed_at: bad } } });
    const i2 = await IX.loadIndex({ now: NOW, stateFile: path.join(dir, 'srv', 'x402-index-seen-kc.json') });
    const f2 = IX.factsFor(i2, { url: 'https://shop.example/v1/data', payTo: PAY, network: 'base', amount: '10000', asset: USDC, scheme: 'exact', now: NOW });
    const L = IX.factsLine(f2.display);
    check(`key_changed_at ${JSON.stringify(bad)} (does not parse): every merchant fact unknown, display key_changed, the line says the date is unreadable`, ['merchant_statement_valid', 'pay_to_in_merchant_statement', 'price_within_statement'].every((k) => f2.policy[k] === null) && f2.display.merchant_statement?.status === 'key_changed' && L.includes('merchant key changed (date unreadable)'), JSON.stringify({ p: f2.policy, L }));
  }
  writeIndex(indexDoc);
  // property: the merchant facts never make a decision looser than the same file without them
  const doc = PF.loadPolicyFile(process.env.LEEWAY_POLICY_FILE).doc;
  const RANK = { allow: 0, needs_approval: 1, deny: 2 };
  let looser = 0;
  const vals = [true, false, null];
  for (const a of vals) for (const b of vals) for (const c of vals) for (const usd of [0.01, 0.5]) {
    const base = { type: 'x402', chain: 'base', counterparty: 'shop.example', valueUsd: usd, at: NOW };
    for (const env of ['allow', 'needs_approval', 'deny']) {
      const r = PF.applyRules(doc, { ...base, x402Index: PF.normIndexFacts({ status: 'ok', merchant_statement_valid: a, pay_to_in_merchant_statement: b, price_within_statement: c }) }, { base: env });
      if (RANK[r.decision] < RANK[env]) looser++;
    }
  }
  check('no combination of the three facts makes a decision looser than the environment (162 cases)', looser === 0);
}

/* ================= site claims ================= */
section('site claims (merchant-claims.mjs)');
{
  const page = (body) => ({ pages: { 'x.html': `<section><h2>Facts</h2>${body}</section>` }, scripts: {} });
  const rows = (o) => checkMerchantClaims(o);
  const allOk = (o) => rows(o).every(([, ok]) => ok);
  check('a labelled, worded section passes', allOk(page('<p>Merchant statements: preview, not in a published release yet. Facts, not ratings; not a certification.</p>')));
  check('an unlabelled section fails while no release has them', !allOk({ ...page('<p>Merchant statements are signed. Facts, not ratings; not a certification.</p>'), release: null }));
  check('a page without "not ratings" fails', !allOk(page('<p>Merchant statement, not in a published release yet; not a certification.</p>')));
  check('endorsement words next to a statement fail', !allOk(page('<p>A merchant statement makes a trusted merchant, not in a published release yet. Facts, not ratings; not a certification.</p>')));
  check('after a release the label is no longer required', allOk({ ...page('<p>Merchant statements. Facts, not ratings; not a certification.</p>'), release: '1.6.0' }));
  check('a page that does not name statements is not checked', rows({ pages: { 'y.html': '<p>The safest first wallet</p>' }, scripts: {} }).length === 0);
  check('the registry script: an endorsement word in a statement string fails', !allOk({ pages: {}, scripts: { 'a.js': "const t = 'statement: trusted';" } }));
  const real = (await import('../scripts/merchant-claims.mjs')).readMerchantFiles(ROOT);
  const bad = rows(real).filter(([, ok]) => !ok);
  check('the real site passes (x402-index.html, js/x402-index.js)', bad.length === 0 && rows(real).length >= 3, bad.map(([n, , e]) => `${n}: ${e}`).join(' | '));
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
