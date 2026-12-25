// `leeway-mcp merchant ...`: tools for sellers (x402 merchants) to publish a signed merchant statement
// (docs/specs/merchant-statement-v1.md, docs/MERCHANT_STATEMENTS.md). Runs before the server loads anything
// (merchant-entry.js): no Leeway configuration, no state folder, no owner key.
//
//   leeway-mcp merchant init --key <file> [--domain <host>] [--draft <file>] [--passphrase-env <VAR>]
//       a new Ed25519 merchant key at a path you choose (never inside Leeway's own key or state folders; never
//       overwritten), and optionally a draft statement to edit
//   leeway-mcp merchant sign <draft.json> --key <file> [--keys <key document>] [--expires 30d] [--out <file>] [--passphrase-env <VAR>]
//       signs the draft (domain, name, endpoints) and writes the document to serve at
//       https://<domain>/.well-known/leeway-merchant.json; re-signing a served document renews it
//   leeway-mcp merchant keys --key <merchant key file> [--from <key document>] [--add-issuer <public key | key file>]...
//                            [--rotate-out <fingerprint>]... [--revoke <fingerprint>]... [--reason <text>] --out <file>
//       the key document (rotation and revocation), signed by the merchant key; give it to `sign --keys`
//   leeway-mcp merchant verify <file | https URL> [--domain <host>] [--json]
//       checks a document as a buyer does: signature, key document, validity window, domain, consistency
//
// A statement proves what the merchant signed, not that it is honest: it is not a certification.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fingerprintFromHex, signingBytes as verifiedSigningBytes, KEYS_TYPE, KEYS_VERSION } from './verified-core.js';
import { unknownOption } from './cliopts.js';
import { MERCHANT_TYPE, MERCHANT_VERSION, MERCHANT_WELL_KNOWN_PATH, MAX_DOCUMENT_BYTES, MAX_VALIDITY_SECONDS, NOTE, merchantSigningBytes, merchantShapeErrors, verifyMerchantDocument, shadowedEndpoints, domainOf } from './merchant-core.js';

// What `merchant verify` prints can quote a document fetched from a merchant's host: every line made printable, the same
// characters escaped as teamlog.js printable (that module is not loaded here: early-dispatch). Review 180c, P3-1
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0000}-\u{e0fff}]/gu;
const esc4 = (c) => { const n = c.codePointAt(0); return n > 0xffff ? `\\u{${n.toString(16)}}` : `\\u${n.toString(16).padStart(4, '0')}`; };
export const printableLines = (s) => String(s ?? '').split('\n').map((l) => l.replace(UNSAFE, esc4)).join('\n');

export const nodeVerifyEd25519 = async (spki, msg, sig) => {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' && crypto.verify(null, Buffer.from(msg), key, Buffer.from(sig));
  } catch { return false; }
};
export const nodeSha256Hex = async (bytes) => crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

/* ---------------- keys ---------------- */
/** The key block of a public key: {alg, public_key (base64 SPKI DER), fingerprint (SHA-256, colon hex)}. */
export function keyBlock(publicKey) {
  const der = (publicKey?.type === 'public' ? publicKey : crypto.createPublicKey(publicKey)).export({ format: 'der', type: 'spki' });
  return { alg: 'Ed25519', public_key: der.toString('base64'), fingerprint: fingerprintFromHex(crypto.createHash('sha256').update(der).digest('hex')) };
}
/** Folders a merchant key must never go into: Leeway's own key and state folders (the owner key lives there). */
export function forbiddenKeyDirs(env = process.env) {
  const dirs = [path.join(os.homedir(), '.leeway-mcp'), path.join(os.homedir(), 'leeway-owner')];
  // the folders of Leeway's own key and state files, as this server's settings name them
  for (const k of ['LEEWAY_OWNER_KEY_FILE', 'LEEWAY_AGENT_KEY_FILE', 'LEEWAY_VERIFIED_ISSUER_KEY_FILE', 'LEEWAY_DECISION_SECRET_FILE', 'LEEWAY_LEDGER', 'LEEWAY_LEDGER_LOG']) if (env[k]) dirs.push(path.dirname(path.resolve(env[k])));
  for (const k of ['LEEWAY_VERIFIED_DIR']) if (env[k]) dirs.push(path.resolve(env[k]));
  return [...new Set(dirs.map((d) => path.resolve(d)))];
}
const inside = (file, dir) => { const rel = path.relative(dir, file); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
const sameCase = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
/** Why a path may not hold a merchant key, or null. */
export function keyPathProblem(file, env = process.env) {
  if (!file) return 'give the key file with --key <file>';
  const abs = sameCase(path.resolve(file));
  for (const d of forbiddenKeyDirs(env)) if (inside(abs, sameCase(d))) return `${file} is inside ${d}, Leeway's own key and state folder: keep the merchant key somewhere else`;
  return null;
}
/** Generates a merchant key at `file` (PKCS#8 PEM, mode 600, never overwriting; encrypted when a passphrase is given). */
export function generateKey(file, { passphrase = null, env = process.env } = {}) {
  const why = keyPathProblem(file, env);
  if (why) throw new Error(why);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const pem = privateKey.export({ format: 'pem', type: 'pkcs8', ...(passphrase && { cipher: 'aes-256-cbc', passphrase }) });
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(path.resolve(file), pem, { mode: 0o600, flag: 'wx' }); // wx: never over an existing file
  return keyBlock(publicKey);
}
/** Reads a merchant private key (PEM; encrypted needs the passphrase). */
export function readKey(file, { passphrase = null } = {}) {
  let pem;
  try { pem = fs.readFileSync(path.resolve(file), 'utf8'); } catch { throw new Error(`cannot read the key file ${file}`); }
  if (process.platform !== 'win32') { try { if (fs.statSync(path.resolve(file)).mode & 0o077) throw new Error(`${file} is readable by other users: chmod 600 it`); } catch (e) { if (/chmod/.test(e.message)) throw e; } }
  let key;
  try { key = crypto.createPrivateKey({ key: pem, format: 'pem', ...(passphrase && { passphrase }) }); } catch { throw new Error(`${file} is not a readable private key${/ENCRYPTED/.test(pem) && !passphrase ? ' (it is encrypted: pass --passphrase-env <VAR>)' : ''}`); }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`${file} is not an Ed25519 key`);
  return key;
}
/** A public key from base64 SPKI or a key file (private or public PEM). */
function publicKeyOf(v, opts) {
  const s = String(v ?? '').trim();
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(s) && s.length <= 60) {
    try { const k = crypto.createPublicKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'spki' }); if (k.asymmetricKeyType === 'ed25519') return k; } catch { /* a file name */ }
  }
  const text = fs.readFileSync(path.resolve(s), 'utf8');
  return /PRIVATE KEY/.test(text) ? crypto.createPublicKey(readKey(s, opts)) : crypto.createPublicKey(text);
}

/* ---------------- statements ---------------- */
/** "30d", "48h" -> seconds; 1 hour to 90 days. */
export function parseExpires(s = '30d') {
  const m = /^(\d{1,4})([hd])$/.exec(String(s).trim().toLowerCase());
  if (!m) throw new Error(`--expires "${s}": use hours or days, like 48h or 30d`);
  const sec = Number(m[1]) * (m[2] === 'h' ? 3600 : 86400);
  if (sec < 3600 || sec > MAX_VALIDITY_SECONDS) throw new Error('--expires must be between 1h and 90d: statements are short-lived, sign a new one before it runs out');
  return sec;
}
/** The fields a merchant writes (domain, name, endpoints), from a draft or from a document already signed (renewal). */
export function draftOf(j) {
  const src = j?.statement?.payload ?? j;
  if (!src || typeof src !== 'object') throw new Error('the draft is not a JSON object');
  const domain = String(src.domain ?? '').trim().toLowerCase().replace(/\.$/, '');
  return { domain, ...(src.merchant?.name ?? src.name ? { name: String(src.merchant?.name ?? src.name) } : {}), endpoints: src.endpoints };
}
/**
 * Builds and signs a merchant document. `signingKey`: the private key that signs; `keys`: the merchant's key document
 * (then the merchant key is its owner and a different signing key must be listed in it as an issuer).
 * Refuses to return a document that does not verify.
 */
export async function signStatement(draft, { signingKey, keys = null, expiresSec = 30 * 86400, now = Date.now(), id = null }) {
  const signer = keyBlock(crypto.createPublicKey(signingKey));
  const merchantKey = keys ? { alg: 'Ed25519', public_key: keys.payload?.owner?.public_key, fingerprint: keys.payload?.owner?.fingerprint } : { ...signer };
  const role = merchantKey.public_key === signer.public_key ? 'owner' : 'issuer';
  const d = draftOf(draft);
  const payload = {
    type: MERCHANT_TYPE, version: MERCHANT_VERSION, id: id ?? `lm_${crypto.randomBytes(8).toString('hex')}`,
    issued_at: iso(now), expires_at: iso(now + expiresSec * 1000), domain: d.domain,
    merchant: { key: merchantKey, ...(d.name && { name: d.name }) },
    issuer: { ...signer, role },
    endpoints: d.endpoints,
  };
  const doc = { statement: { payload, signature: { alg: 'Ed25519', public_key: signer.public_key, value: crypto.sign(null, Buffer.from(merchantSigningBytes(payload)), signingKey).toString('base64') } }, ...(keys && { keys }) };
  const shape = merchantShapeErrors(doc);
  if (shape.length) throw new Error(`the statement is not well formed: ${shape.join('; ')}`);
  const r = await verifyMerchantDocument(doc, { now, host: d.domain, verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex });
  if (!r.ok) throw new Error(`the signed statement does not verify: ${r.checks.filter((c) => c.status === 'fail').map((c) => `${c.id}: ${c.detail}`).join('; ')}`);
  return { doc, result: r, shadowed: shadowedEndpoints(payload) };
}

/**
 * A key document (Leeway Verified key document format, leeway.verified.keys v1) signed by the merchant key: the
 * merchant key as owner, issuer keys with their validity windows, revocations. `from`: a previous document to update.
 */
export function signKeyDocument({ merchantKey, from = null, addIssuers = [], rotateOut = [], revoke = [], reason = null, now = Date.now() }) {
  const owner = keyBlock(crypto.createPublicKey(merchantKey));
  const prev = from?.payload ?? null;
  if (prev && prev.owner?.public_key !== owner.public_key) throw new Error('--from is a key document of another key');
  const at = iso(now);
  const keys = (prev?.keys ?? [{ ...owner, role: 'owner', valid_from: at, valid_until: null }]).map((k) => ({ ...k }));
  const norm = (f) => String(f).replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  for (const pub of addIssuers) {
    const b = keyBlock(pub);
    if (keys.some((k) => k.public_key === b.public_key)) throw new Error(`${b.fingerprint} is already listed`);
    keys.push({ ...b, role: 'issuer', valid_from: at, valid_until: null });
  }
  for (const f of rotateOut) {
    const k = keys.find((x) => norm(x.fingerprint) === norm(f));
    if (!k) throw new Error(`no listed key has fingerprint ${f}`);
    if (k.public_key === owner.public_key) throw new Error('the merchant key itself cannot be rotated out here: start a new key document with a new key');
    k.valid_until = at;
  }
  const revoked = [...(prev?.revoked ?? [])];
  for (const f of revoke) {
    const k = keys.find((x) => norm(x.fingerprint) === norm(f));
    if (!k) throw new Error(`no listed key has fingerprint ${f}`);
    if (k.public_key === owner.public_key) throw new Error('the merchant key cannot revoke itself: publish statements under a new key');
    if (!revoked.some((r) => norm(r.fingerprint) === norm(f))) revoked.push({ fingerprint: k.fingerprint, revoked_at: at, ...(reason && { reason: String(reason).slice(0, 160) }) });
  }
  const payload = { type: KEYS_TYPE, version: KEYS_VERSION, id: `lk_${crypto.randomBytes(8).toString('hex')}`, issued_at: at, owner, keys, revoked };
  return { payload, signature: { alg: 'Ed25519', public_key: owner.public_key, value: crypto.sign(null, Buffer.from(verifiedSigningBytes(payload)), merchantKey).toString('base64') } };
}

/* ---------------- reading a document to verify ---------------- */
/** A local file, or an https URL (no redirects, 15 s, at most MAX_DOCUMENT_BYTES read). */
export async function readDocument(src, { fetchImpl = globalThis.fetch } = {}) {
  if (!/^https?:\/\//i.test(src)) {
    const st = fs.statSync(path.resolve(src));
    if (st.size > MAX_DOCUMENT_BYTES) return { text: null, code: 'too_large', error: `the file is ${st.size} bytes, larger than the ${MAX_DOCUMENT_BYTES} buyers read` };
    return { text: fs.readFileSync(path.resolve(src), 'utf8'), host: null };
  }
  const host = domainOf(src);
  if (!host) return { text: null, error: 'only https URLs are read' };
  let res;
  try { res = await fetchImpl(src, { redirect: 'error', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) }); } catch { return { text: null, error: 'could not be fetched (redirects are not followed)' }; }
  if (!res.ok) return { text: null, error: `HTTP ${res.status}` };
  const reader = res.body?.getReader?.();
  const chunks = [];
  let n = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > MAX_DOCUMENT_BYTES) { try { await reader.cancel(); } catch { /* gone */ } return { text: null, code: 'too_large', error: `larger than ${MAX_DOCUMENT_BYTES} bytes` }; }
      chunks.push(Buffer.from(value));
    }
  } else chunks.push(Buffer.from(await res.arrayBuffer()));
  const buf = Buffer.concat(chunks);
  if (buf.length > MAX_DOCUMENT_BYTES) return { text: null, code: 'too_large', error: `larger than ${MAX_DOCUMENT_BYTES} bytes` };
  return { text: buf.toString('utf8'), host };
}

/* ---------------- CLI ---------------- */
const USAGE = `usage: leeway-mcp merchant init --key <file> [--domain <host>] [--draft <file>] [--passphrase-env <VAR>]
       leeway-mcp merchant sign <draft.json> --key <file> [--keys <key document>] [--expires 30d] [--out <file>] [--passphrase-env <VAR>]
       leeway-mcp merchant keys --key <merchant key file> [--from <key document>] [--add-issuer <public key | key file>]... [--rotate-out <fingerprint>]... [--revoke <fingerprint>]... [--reason <text>] --out <file>
       leeway-mcp merchant verify <file | https URL> [--domain <host>] [--json]
${NOTE}`;

/** Runs `leeway-mcp merchant <argv>`. @returns {Promise<number>} exit code (0 ok or --help, 1 failed or invalid, 2 usage) */
export async function merchantMain(argv, { out = (s) => console.log(printableLines(s)), err = (s) => console.error(printableLines(s)), env = process.env, now = Date.now(), fetchImpl } = {}) {
  const sub = argv[0];
  const valued = ['--key', '--domain', '--draft', '--passphrase-env', '--keys', '--expires', '--out', '--from', '--add-issuer', '--rotate-out', '--revoke', '--reason', '--now'];
  const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] ?? null : null; };
  const all = (n) => argv.flatMap((a, i) => (a === `--${n}` && argv[i + 1] ? [argv[i + 1]] : []));
  const pos = argv.slice(1).filter((a, i, xs) => !a.startsWith('--') && !valued.includes(xs[i - 1]));
  const passphrase = () => { const v = opt('passphrase-env'); if (!v) return null; const p = env[v]; if (!p) throw new Error(`--passphrase-env ${v}: that environment variable is not set`); return p; };
  const at = opt('now') ? Date.parse(opt('now')) : now;
  // --help / -h / help: the usage on stdout and exit 0, like every other `leeway-mcp <command> --help` (index.js); only
  // a malformed command is a usage error (exit 2)
  if (sub === 'help' || argv.includes('--help') || argv.includes('-h')) { out(USAGE); return 0; }
  // an option merchant does not know is a usage error before anything is read or written (cliopts.js, 1.10)
  { const bad = unknownOption('merchant', argv.slice(1)); if (bad) { err(`${bad}\n${USAGE}`); return 2; } }
  try {
    if (sub === 'init') {
      const file = opt('key');
      const k = generateKey(file, { passphrase: passphrase(), env });
      out(`merchant key written to ${path.resolve(file)} (keep it private and backed up; Leeway never reads it)`);
      out(`public key:  ${k.public_key}\nfingerprint: ${k.fingerprint}`);
      if (opt('draft') || opt('domain')) {
        const draft = opt('draft') ?? 'leeway-merchant.draft.json';
        const domain = String(opt('domain') ?? 'api.example.com').toLowerCase();
        const body = { domain, name: 'Example API', endpoints: [{ method: 'GET', path: '/v1/example', accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', pay_to: '0x0000000000000000000000000000000000000000', max_amount: '10000' }] }] };
        fs.writeFileSync(path.resolve(draft), `${JSON.stringify(body, null, 2)}\n`, { flag: 'wx' });
        out(`draft written to ${path.resolve(draft)}: replace the example endpoint, pay-to and max_amount (atomic units: 10000 = $0.01 in USDC), then: leeway-mcp merchant sign ${draft} --key ${file}`);
      }
      return 0;
    }
    if (sub === 'sign') {
      if (!pos[0] || !opt('key')) { err(USAGE); return 2; }
      const draft = JSON.parse(fs.readFileSync(path.resolve(pos[0]), 'utf8'));
      const keys = opt('keys') ? JSON.parse(fs.readFileSync(path.resolve(opt('keys')), 'utf8')) : null;
      const { doc, result, shadowed } = await signStatement(draft, { signingKey: readKey(opt('key'), { passphrase: passphrase() }), keys, expiresSec: parseExpires(opt('expires') ?? '30d'), now: at });
      const text = `${JSON.stringify(doc, null, 2)}\n`;
      if (Buffer.byteLength(text) > MAX_DOCUMENT_BYTES) throw new Error(`the document is ${Buffer.byteLength(text)} bytes; buyers read at most ${MAX_DOCUMENT_BYTES}: use path patterns ("*", "**") for fewer entries`);
      const file = opt('out') ?? 'leeway-merchant.json';
      fs.writeFileSync(path.resolve(file), text);
      out(result.summary);
      for (const s of shadowed) out(`warning: endpoints[${s.index}] is never used: endpoints[${s.by}] comes first and matches the same requests (put specific paths before patterns)`);
      out(`written to ${path.resolve(file)}: serve it at https://${doc.statement.payload.domain}${MERCHANT_WELL_KNOWN_PATH} (https, no redirect, content-type application/json), and sign a new one before ${doc.statement.payload.expires_at}`);
      return 0;
    }
    if (sub === 'keys') {
      if (!opt('key') || !opt('out')) { err(USAGE); return 2; }
      const pp = passphrase();
      const doc = signKeyDocument({ merchantKey: readKey(opt('key'), { passphrase: pp }), from: opt('from') ? JSON.parse(fs.readFileSync(path.resolve(opt('from')), 'utf8')) : null, addIssuers: all('add-issuer').map((v) => publicKeyOf(v, { passphrase: pp })), rotateOut: all('rotate-out'), revoke: all('revoke'), reason: opt('reason'), now: at });
      fs.writeFileSync(path.resolve(opt('out')), `${JSON.stringify(doc, null, 2)}\n`);
      out(`key document written to ${path.resolve(opt('out'))}: ${doc.payload.keys.length} key(s), ${doc.payload.revoked.length} revoked. Sign statements with --keys ${opt('out')} so buyers see it.`);
      return 0;
    }
    if (sub === 'verify') {
      if (!pos[0]) { err(USAGE); return 2; }
      // an https URL: the host it was served from is the domain checked (--domain may only repeat it), and the URL must be
      // the well-known path buyers read, so a statement served elsewhere on the host is not reported as the host's
      const isUrl = /^https?:\/\//i.test(pos[0]);
      if (isUrl) {
        let u = null; try { u = new URL(pos[0]); } catch { /* checked below */ }
        if (u && u.protocol === 'https:' && opt('domain') && String(opt('domain')).toLowerCase() !== u.host.toLowerCase()) throw new Error(`--domain ${opt('domain')} is not the host of the URL (${u.host}): the domain checked is the one the statement was served from`);
        if (u && u.protocol === 'https:' && (u.pathname !== MERCHANT_WELL_KNOWN_PATH || u.search)) throw new Error(`a merchant statement is read at https://${u.host}${MERCHANT_WELL_KNOWN_PATH}; this URL has another path (verify a local copy of a document as a file instead)`);
      }
      const src = await readDocument(pos[0], { ...(fetchImpl && { fetchImpl }) });
      const host = isUrl ? src.host ?? null : opt('domain') ? String(opt('domain')).toLowerCase() : null;
      const r = src.text == null ? { ok: false, verdict: 'invalid', error_code: src.code ?? (isUrl ? 'fetch' : 'read'), checks: [{ id: 'read', status: 'fail', detail: src.error }], summary: null } : await verifyMerchantDocument(src.text, { now: at, host, verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex });
      if (argv.includes('--json')) out(JSON.stringify({ verdict: r.verdict, error_code: r.error_code, checks: r.checks, summary: r.summary, note: NOTE }, null, 2));
      else {
        for (const c of r.checks) out(`${c.status === 'pass' ? '✓' : c.status === 'skip' ? '·' : '✕'} ${c.id}: ${c.detail}`);
        out(r.ok ? `VALID: ${r.summary}` : `INVALID (${r.error_code})`);
        if (r.ok && !host) out('note: the serving domain was not given (--domain, or verify the https URL itself), so the domain binding was not checked');
        out(NOTE);
      }
      return r.ok ? 0 : 1;
    }
    err(USAGE);
    return 2;
  } catch (e) {
    err(`leeway-mcp merchant ${sub}: ${e.message}`);
    return 1;
  }
}
