// Leeway merchant statements v1: the isomorphic core of the format and its verifier (docs/specs/merchant-statement-v1.md).
//
// A merchant (an x402 seller) signs, with its own Ed25519 key, which pay-to addresses and which maximum prices it uses
// for which endpoints of one domain, and serves the signed document at https://<domain>/.well-known/leeway-merchant.json.
// A buyer (the x402 Endpoint Facts probe, a Leeway server reading the index) checks a live 402 answer against it.
//
// A statement proves what the merchant signed, not that it is honest; it is not a certification. A valid statement
// says: whoever controls this key, and served this file on this domain, signed these pay-to addresses and maximum
// prices. Whoever takes over the domain can serve a new statement with a new key (the index records key changes).
//
// Imports only the two other isomorphic cores (no Node APIs): the same file runs in the server, in the community probe
// (community/x402-index, plain `node`) and could run in a browser. Crypto is injected, as in verified-core.js:
//   verifyEd25519(spkiBytes, messageBytes, signatureBytes) -> Promise<boolean>
//   sha256Hex(bytes) -> Promise<string>
// Key documents (rotation, revocation) are Leeway Verified key documents (docs/specs/leeway-verified-v1.md section 6),
// verified by verified-core.js, signed by the merchant key.
import { canonicalize, b64decode, fingerprintFromHex, verifyKeyDocument, keyStatus, CLOCK_SKEW_SECONDS, ROTATION_GRACE_SECONDS } from './verified-core.js';
import { parseStrictJson } from './policy-core.js';

export const MERCHANT_TYPE = 'leeway.merchant.statement';
export const MERCHANT_VERSION = 1;
/** Domain separation: what is signed is this line followed by the canonical JSON of the payload. */
export const MERCHANT_CONTEXT = 'leeway-merchant/v1/statement\n';
/** Where a merchant serves its document (RFC 8615 well-known URI), on the domain the statement names. */
export const MERCHANT_WELL_KNOWN_PATH = '/.well-known/leeway-merchant.json';
/** The largest document anyone reads (the served file, or the document as re-serialised from an index). */
export const MAX_DOCUMENT_BYTES = 64 * 1024;
export const MAX_ENDPOINTS = 256;
export const MAX_ACCEPTS = 10;
export const MAX_PATH = 512;
export const MAX_NAME = 64;
export const MAX_VALIDITY_SECONDS = 90 * 86400;
export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', '*'];
export const ROLES = ['owner', 'issuer'];
/**
 * Why a document is not valid: a fixed category, never text from the document or a parser. `none` is not an error:
 * the domain serves no statement (HTTP 404 or 410).
 */
export const MERCHANT_ERRORS = ['too_large', 'not_json', 'format', 'signature', 'key', 'keys', 'revoked', 'rotated_out', 'time', 'expired', 'domain', 'consistency', 'not_https', 'http', 'fetch', 'redirect', 'error'];
export const NOTE = 'A merchant statement proves what the merchant signed, not that it is honest; not a certification. Facts, not ratings.';

const enc = (s) => new TextEncoder().encode(s);
/** The exact bytes the merchant signs. */
export const merchantSigningBytes = (payload) => enc(MERCHANT_CONTEXT + canonicalize(payload));
const normFp = (s) => String(s ?? '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();

/* ---------------- shape ---------------- */
const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const isIso = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(s) && Number.isFinite(Date.parse(s));
const isShortText = (s, n) => typeof s === 'string' && s.length > 0 && s.length <= n && !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/.test(s);
// a host as WHATWG URL serialises it for https: lower case, punycode, no trailing dot, a port only when not 443
export const DOMAIN_RE = /^(?=.{1,253}(:|$))[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(:(?!443$)[1-9]\d{0,4})?$/;
export const NETWORK_RE = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/; // CAIP-2
export const ASSET_RE = /^[A-Za-z0-9:_.-]{1,100}$/;
export const PAY_TO_RE = /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44}|[A-Za-z0-9]{20,64})$/; // the x402 index's pay-to forms
export const SCHEME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const AMOUNT_RE = /^(0|[1-9]\d{0,77})$/;
// a path pattern: RFC 3986 path characters, segments separated by "/", "*" a whole segment, "**" only as the last one
const SEGMENT_RE = /^(\*|\*\*|(?:[A-Za-z0-9\-._~!$&'()+,;=:@]|%[0-9A-Fa-f]{2})+)$/;
const keyBlockOk = (k) => isObj(k) && k.alg === 'Ed25519' && typeof k.public_key === 'string' && k.public_key.length <= 60 && typeof k.fingerprint === 'string' && k.fingerprint.length <= 95;
const lowerHex = (v) => (/^0x[0-9a-fA-F]+$/.test(v) ? v.toLowerCase() : v);
/** Canonical forms the comparisons use: EVM hex compares case-insensitively, other ids as they are. */
export const canonPayTo = (v) => (typeof v === 'string' && PAY_TO_RE.test(v) ? lowerHex(v) : null);
export const canonAsset = (v) => (typeof v === 'string' && ASSET_RE.test(v) ? lowerHex(v) : null);

/** Why a path pattern is malformed, or null. */
export function pathPatternError(p) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.length > MAX_PATH) return `must start with "/" and be at most ${MAX_PATH} characters`;
  if (p === '/') return null;
  const segs = p.slice(1).split('/');
  for (const [i, s] of segs.entries()) {
    if (s === '' && i === segs.length - 1) continue; // a trailing slash is part of the path
    if (!SEGMENT_RE.test(s)) return `segment ${i + 1} is not a path segment, "*" or "**"`;
    if (s === '.' || s === '..') return 'no "." or ".." segments';
    if (s === '**' && i !== segs.length - 1) return '"**" only as the last segment';
  }
  return null;
}

/**
 * Structural check of a merchant document {statement, keys?}. Unknown fields are errors everywhere: a verifier must
 * not accept what it cannot explain.
 * @returns {string[]} problems (empty = well formed)
 */
export function merchantShapeErrors(doc) {
  const e = [];
  if (!isObj(doc)) return ['the document is not a JSON object'];
  for (const k of Object.keys(doc)) if (!['statement', 'keys'].includes(k)) e.push(`unknown field "${k}" (a document has statement and, optionally, keys)`);
  const env = doc.statement;
  if (!isObj(env)) return [...e, 'statement is missing'];
  for (const k of Object.keys(env)) if (!['payload', 'signature'].includes(k)) e.push(`unknown statement field "${k}"`);
  const s = env.signature, p = env.payload;
  if (!isObj(s) || s.alg !== 'Ed25519' || typeof s.value !== 'string' || s.value.length > 88 || typeof s.public_key !== 'string' || s.public_key.length > 60 || Object.keys(s).some((k) => !['alg', 'value', 'public_key'].includes(k))) e.push('signature must be {alg: "Ed25519", value (base64), public_key (base64 SPKI)}');
  if (!isObj(p)) return [...e, 'payload is missing'];
  const known = ['type', 'version', 'id', 'issued_at', 'expires_at', 'domain', 'merchant', 'issuer', 'endpoints'];
  for (const k of Object.keys(p)) if (!known.includes(k)) e.push(`unknown payload field "${k}" (not in v${MERCHANT_VERSION})`);
  if (p.type !== MERCHANT_TYPE) e.push(`type must be "${MERCHANT_TYPE}"`);
  if (p.version !== MERCHANT_VERSION) e.push(`version must be ${MERCHANT_VERSION}`);
  if (typeof p.id !== 'string' || !/^lm_[0-9a-f]{16}$/.test(p.id)) e.push('id must be lm_ followed by 16 hex characters');
  if (!isIso(p.issued_at)) e.push('issued_at must be an ISO 8601 UTC time');
  if (!isIso(p.expires_at)) e.push('expires_at must be an ISO 8601 UTC time');
  if (typeof p.domain !== 'string' || !DOMAIN_RE.test(p.domain)) e.push('domain must be a lower-case host name (punycode, no trailing dot), with :port only when not 443');
  const m = p.merchant;
  if (!isObj(m) || !keyBlockOk(m.key) || Object.keys(m.key).some((k) => !['alg', 'public_key', 'fingerprint'].includes(k)) || (m.name != null && !isShortText(m.name, MAX_NAME)) || Object.keys(m).some((k) => !['key', 'name'].includes(k))) e.push(`merchant must be {key: {alg: "Ed25519", public_key, fingerprint}, name?: display text of at most ${MAX_NAME} characters}`);
  const i = p.issuer;
  if (!keyBlockOk(i) || !ROLES.includes(i.role) || Object.keys(i).some((k) => !['alg', 'public_key', 'fingerprint', 'role'].includes(k))) e.push('issuer must be {alg: "Ed25519", public_key, fingerprint, role: owner | issuer}');
  if (!Array.isArray(p.endpoints) || !p.endpoints.length || p.endpoints.length > MAX_ENDPOINTS) e.push(`endpoints must list 1 to ${MAX_ENDPOINTS} endpoints`);
  else {
    for (const [n, ep] of p.endpoints.entries()) {
      const where = `endpoints[${n}]`;
      if (!isObj(ep) || Object.keys(ep).some((k) => !['method', 'path', 'accepts'].includes(k))) { e.push(`${where} must be {method, path, accepts}`); continue; }
      if (!METHODS.includes(ep.method)) e.push(`${where}.method must be one of ${METHODS.join(', ')}`);
      const pe = pathPatternError(ep.path);
      if (pe) e.push(`${where}.path ${pe}`);
      if (!Array.isArray(ep.accepts) || !ep.accepts.length || ep.accepts.length > MAX_ACCEPTS) { e.push(`${where}.accepts must list 1 to ${MAX_ACCEPTS} options`); continue; }
      for (const [j, a] of ep.accepts.entries()) {
        const w = `${where}.accepts[${j}]`;
        if (!isObj(a) || Object.keys(a).some((k) => !['scheme', 'network', 'asset', 'pay_to', 'max_amount'].includes(k))) { e.push(`${w} must be {scheme, network, asset, pay_to, max_amount}`); continue; }
        if (typeof a.scheme !== 'string' || !SCHEME_RE.test(a.scheme)) e.push(`${w}.scheme must be a lower-case scheme name (exact, upto, ...)`);
        if (typeof a.network !== 'string' || !NETWORK_RE.test(a.network)) e.push(`${w}.network must be a CAIP-2 id (eip155:8453, ...)`);
        if (!canonAsset(a.asset)) e.push(`${w}.asset must be a token address or id`);
        if (!canonPayTo(a.pay_to)) e.push(`${w}.pay_to must be an address`);
        if (typeof a.max_amount !== 'string' || !AMOUNT_RE.test(a.max_amount)) e.push(`${w}.max_amount must be a decimal string of atomic units`);
      }
    }
  }
  if (doc.keys != null && !isObj(doc.keys)) e.push('keys must be a key document');
  return e;
}

/* ---------------- matching ---------------- */
/** Whether a path pattern matches a URL path (the WHATWG-serialised, percent-encoded pathname; no query). */
export function pathMatches(pattern, path) {
  if (typeof pattern !== 'string' || typeof path !== 'string' || !path.startsWith('/')) return false;
  if (pattern === '/' || path === '/') return pattern === path || pattern === '/**';
  const ps = pattern.slice(1).split('/'), xs = path.slice(1).split('/');
  for (let i = 0; i < ps.length; i++) {
    if (ps[i] === '**') return true; // the rest, zero or more segments
    if (i >= xs.length) return false;
    if (ps[i] === '*') { if (xs[i] === '') return false; continue; }
    if (ps[i] !== xs[i]) return false;
  }
  return ps.length === xs.length;
}
/** The first endpoint of the statement (in its order) whose method and path pattern match, or null. */
export function matchEndpoint(payload, { method = 'GET', path }) {
  const m = String(method ?? 'GET').toUpperCase();
  for (const ep of Array.isArray(payload?.endpoints) ? payload.endpoints : []) if ((ep.method === '*' || ep.method === m) && pathMatches(ep.path, path)) return ep;
  return null;
}
/** Endpoints a statement can never select because an earlier one matches them first (a warning for signers). */
export function shadowedEndpoints(payload) {
  const eps = Array.isArray(payload?.endpoints) ? payload.endpoints : [];
  const out = [];
  eps.forEach((ep, i) => {
    const probe = ep.path.replace(/\/\*\*$/, '/x/y').replace(/\/\*(?=\/|$)/g, '/x');
    const j = eps.slice(0, i).findIndex((q) => (q.method === '*' || q.method === ep.method) && pathMatches(q.path, probe) && (ep.path.endsWith('**') ? q.path.endsWith('**') && ep.path.startsWith(q.path.slice(0, -2)) : true));
    if (j >= 0) out.push({ index: i, by: j });
  });
  return out;
}

/**
 * The live payment option checked against a valid statement's payload. `url` is the paid URL (its host must be the
 * statement's domain); `canonNetwork` maps a network name ("base") to CAIP-2 ("eip155:8453"), the caller's table.
 * @returns {{endpoint_in_statement: boolean, pay_to_in_statement: boolean|null, price_within_statement: boolean|null, reason: string|null}}
 *   null: the live option cannot be compared (no valid network, pay-to, scheme or amount)
 */
export function checkOption(payload, { url, method = 'GET', scheme = null, network = null, asset = null, payTo = null, amount = null }, { canonNetwork = (n) => n } = {}) {
  let u = null;
  try { u = new URL(String(url)); } catch { u = null; }
  if (!u || u.protocol !== 'https:' || u.host !== payload.domain) return { endpoint_in_statement: false, pay_to_in_statement: false, price_within_statement: false, reason: 'the URL is not on the domain of the merchant statement' };
  const ep = matchEndpoint(payload, { method, path: u.pathname });
  if (!ep) return { endpoint_in_statement: false, pay_to_in_statement: false, price_within_statement: false, reason: 'endpoint not in merchant statement' };
  const net = typeof network === 'string' ? canonNetwork(network) : null;
  const pt = canonPayTo(payTo), as = canonAsset(asset);
  if (!net || !pt || !as) return { endpoint_in_statement: true, pay_to_in_statement: null, price_within_statement: null, reason: 'the live option has no comparable network, asset or pay-to' };
  const same = ep.accepts.filter((a) => canonNetwork(a.network) === net && canonAsset(a.asset) === as && canonPayTo(a.pay_to) === pt);
  if (!same.length) return { endpoint_in_statement: true, pay_to_in_statement: false, price_within_statement: false, reason: 'pay_to not in merchant statement' };
  const sch = typeof scheme === 'string' && scheme ? scheme.toLowerCase() : null;
  if (!sch || !AMOUNT_RE.test(String(amount ?? ''))) return { endpoint_in_statement: true, pay_to_in_statement: true, price_within_statement: null, reason: 'the live option has no comparable scheme or amount' };
  const priced = same.filter((a) => a.scheme === sch);
  if (!priced.length) return { endpoint_in_statement: true, pay_to_in_statement: true, price_within_statement: false, reason: 'scheme not in merchant statement' };
  const ok = priced.some((a) => BigInt(String(amount)) <= BigInt(a.max_amount));
  return { endpoint_in_statement: true, pay_to_in_statement: true, price_within_statement: ok, reason: ok ? null : 'price above the merchant statement maximum' };
}

/* ---------------- verification ---------------- */
/** Parses a served document: at most MAX_DOCUMENT_BYTES (UTF-8), strict JSON (no duplicate keys, depth 16). */
export function parseMerchantDocument(text, { maxBytes = MAX_DOCUMENT_BYTES } = {}) {
  const s = String(text ?? '');
  if (enc(s).length > maxBytes) return { error_code: 'too_large', error: `the document is larger than ${maxBytes} bytes` };
  const r = parseStrictJson(s);
  if (r.error) return { error_code: 'not_json', error: 'the document is not strict JSON (one value, no duplicate keys)' };
  return { doc: r.value };
}
/** The host a statement must name for a URL (WHATWG `host`: lower case, punycode, port only when not the default). */
export const domainOf = (url) => { try { const u = new URL(String(url)); return u.protocol === 'https:' ? u.host : null; } catch { return null; } };

/**
 * Verifies a merchant document. Never throws for a bad document. `doc`: the parsed document or its text. Options:
 *   now (ms), host (the domain it was served on: the statement must name it; omitted, the domain check is skipped and
 *   says so), verifyEd25519, sha256Hex, maxBytes.
 * The verdict is valid or invalid, nothing stronger: there is no "warning" a policy could read as a pass.
 * @returns {Promise<{ok: boolean, verdict: 'valid'|'invalid', error_code: string|null, checks: {id, status, detail}[], payload: object|null, signed: boolean, key_fingerprint: string|null, summary: string|null}>}
 */
export async function verifyMerchantDocument(input, o = {}) {
  const checks = [];
  let code = null;
  const add = (id, status, detail, c = null) => { checks.push({ id, status, detail }); if (status === 'fail' && !code) code = c ?? id; };
  const now = o.now ?? Date.now();
  let payload = null, signed = false, keyFp = null;
  const done = () => {
    const fail = checks.some((c) => c.status === 'fail');
    const summary = !fail && payload ? summarizeMerchant(payload, keyFp) : null;
    return { ok: !fail, verdict: fail ? 'invalid' : 'valid', error_code: fail ? (MERCHANT_ERRORS.includes(code) ? code : 'error') : null, checks, payload, signed, key_fingerprint: keyFp, summary };
  };
  let doc = input;
  if (typeof input === 'string') {
    const r = parseMerchantDocument(input, { maxBytes: o.maxBytes ?? MAX_DOCUMENT_BYTES });
    if (r.error) { add('format', 'fail', r.error, r.error_code); return done(); }
    doc = r.doc;
  } else {
    // a document carried inside another file (the index): the same size bound, on its canonical form
    let size = Infinity;
    try { size = enc(canonicalize(doc)).length; } catch { size = Infinity; }
    if (size > (o.maxBytes ?? MAX_DOCUMENT_BYTES)) { add('format', 'fail', `the document is larger than ${o.maxBytes ?? MAX_DOCUMENT_BYTES} bytes`, 'too_large'); return done(); }
  }
  const shape = merchantShapeErrors(doc);
  if (shape.length) { add('format', 'fail', shape.slice(0, 8).join('; '), 'format'); return done(); }
  add('format', 'pass', `well-formed ${MERCHANT_TYPE} v${MERCHANT_VERSION}`);
  const env = doc.statement, p = env.payload;
  payload = p;

  // signature by the issuer key named in the payload
  let issuerBytes = null;
  try {
    issuerBytes = b64decode(p.issuer.public_key);
    if (env.signature.public_key !== p.issuer.public_key) add('signature', 'fail', 'signature.public_key differs from the issuer key named in the payload');
    else {
      signed = await o.verifyEd25519(issuerBytes, merchantSigningBytes(p), b64decode(env.signature.value));
      add('signature', signed ? 'pass' : 'fail', signed ? 'Ed25519 signature over the canonical payload verifies' : 'the signature does not match the payload (a field was changed after signing, or another key signed it)');
    }
  } catch { add('signature', 'fail', 'the signature or the issuer key is not canonical base64'); }
  if (!signed) return done();

  // fingerprints: the merchant key and the issuer key
  let merchantBytes = null;
  try { merchantBytes = b64decode(p.merchant.key.public_key); } catch { merchantBytes = null; }
  const issuerFp = fingerprintFromHex(await o.sha256Hex(issuerBytes));
  keyFp = merchantBytes ? fingerprintFromHex(await o.sha256Hex(merchantBytes)) : null;
  if (normFp(p.issuer.fingerprint) !== normFp(issuerFp)) add('key', 'fail', `issuer.fingerprint does not match the issuer key (${issuerFp})`);
  else if (!keyFp || normFp(p.merchant.key.fingerprint) !== normFp(keyFp)) add('key', 'fail', 'merchant.key.fingerprint does not match the merchant key');
  else if (p.issuer.role === 'owner' && p.issuer.public_key !== p.merchant.key.public_key) add('key', 'fail', 'an issuer with role owner must be the merchant key itself');
  else add('key', 'pass', p.issuer.role === 'owner' ? `signed by the merchant key ${keyFp}` : `signed by issuer key ${issuerFp} for merchant key ${keyFp}`);

  // the key document (rotation and revocation): signed by the merchant key; required for an issuer key
  if (doc.keys == null) {
    if (p.issuer.role === 'issuer') add('keys', 'fail', 'an issuer key needs the merchant\'s key document (keys) listing it');
    else add('keys', 'skip', 'no key document: the merchant key signs directly; nothing is rotated or revoked');
  } else {
    const r = await verifyKeyDocument(doc.keys, { now, pinnedKey: p.merchant.key.public_key, verifyEd25519: o.verifyEd25519, sha256Hex: o.sha256Hex });
    if (!r.ok) add('keys', 'fail', `the key document does not verify against the merchant key (${r.checks.filter((c) => c.status === 'fail').map((c) => c.id).join(', ')})`);
    else {
      const at = Date.parse(p.issued_at);
      const st = keyStatus(r.payload, p.issuer.public_key, { at, roles: p.issuer.role === 'owner' ? ['owner'] : ROLES });
      if (st.status === 'revoked') add('keys', 'fail', `the signing key was revoked at ${st.revoked.revoked_at}: nothing it signed counts`, 'revoked');
      else if (st.status === 'rotated-out') add('keys', 'fail', `the statement is dated after the signing key was rotated out (${st.key.valid_until})`, 'rotated_out');
      else if (st.status === 'valid' && st.key.valid_until && now > Date.parse(st.key.valid_until) + ROTATION_GRACE_SECONDS * 1000) add('keys', 'fail', `the signing key was rotated out more than ${ROTATION_GRACE_SECONDS / 86400} days ago: re-sign with the current key`, 'rotated_out');
      else if (st.status !== 'valid') add('keys', 'fail', `the key document lists the signing key as ${st.status}`);
      else add('keys', 'pass', `${st.key.role} key listed in the merchant's key document (${r.payload.keys.length} key(s), ${r.payload.revoked.length} revoked)`);
    }
  }

  // time: short-lived by design
  const iss = Date.parse(p.issued_at), exp = Date.parse(p.expires_at);
  if (iss > now + CLOCK_SKEW_SECONDS * 1000) add('time', 'fail', `issued in the future (${p.issued_at})`);
  else if (exp <= iss) add('time', 'fail', 'expires_at is not after issued_at');
  else if ((exp - iss) / 1000 > MAX_VALIDITY_SECONDS) add('time', 'fail', 'valid for more than 90 days');
  else if (now >= exp) add('time', 'fail', `expired at ${p.expires_at}`, 'expired');
  else add('time', 'pass', `valid until ${p.expires_at}`);

  // domain binding: the statement names the domain it was served on
  if (o.host == null) add('domain', 'skip', `not checked (no serving domain given); the statement names ${p.domain}`);
  else if (String(o.host).toLowerCase() !== p.domain) add('domain', 'fail', `served on ${String(o.host).toLowerCase().slice(0, 260)}, the statement names ${p.domain}`);
  else add('domain', 'pass', `served on the domain it names (${p.domain})`);

  // consistency: one entry per method and path, one per option
  const notes = [];
  const seen = new Set();
  for (const ep of p.endpoints) {
    const k = `${ep.method} ${ep.path}`;
    if (seen.has(k)) notes.push(`${k} is listed twice`);
    seen.add(k);
    const opts = new Set(ep.accepts.map((a) => `${a.scheme}|${a.network}|${canonAsset(a.asset)}|${canonPayTo(a.pay_to)}`));
    if (opts.size !== ep.accepts.length) notes.push(`${k} lists one option twice`);
  }
  add('consistency', notes.length ? 'fail' : 'pass', notes.length ? notes.slice(0, 4).join('; ') : `${p.endpoints.length} endpoint(s), no duplicates`);
  return done();
}

/** The one-line claim of a valid statement. */
export function summarizeMerchant(p, keyFp = null) {
  const opts = p.endpoints.reduce((n, e) => n + e.accepts.length, 0);
  return `Merchant statement ${p.id} for ${p.domain}${p.merchant.name ? ` (${p.merchant.name})` : ''}: ${p.endpoints.length} endpoint(s), ${opts} payment option(s), signed by key ${String(keyFp ?? p.merchant.key.fingerprint).slice(0, 23)}…, valid until ${p.expires_at}. What the merchant signed, not a certification.`;
}
