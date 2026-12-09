// Minimal WebAuthn verifier for passkey approvals (preview, passkeys.js). No dependency: node:crypto only.
//
// Scope, on purpose small:
//   - algorithms: ES256 (COSE -7, P-256 + SHA-256, DER signature) and EdDSA (COSE -8, Ed25519). Everything else
//     (RS256, ES384, PS256, ...) is refused at registration, so it can never be used later.
//   - attestation: none is trusted. The page asks for attestation "none"; whatever statement comes back is not read, so
//     nothing here claims which authenticator model made the key. The fmt is recorded for the owner, never relied on.
//   - CBOR: definite lengths only, major types 0-5 and the simple values false / true / null, nesting and size bounded.
//     That is all a COSE key and an attestation object need; anything else is refused.
//   - one exact origin and one RP ID per call: no wildcard, no list, no cross-origin iframe (crossOrigin / topOrigin
//     refused), no Android or iOS app origins.
//   - user presence AND user verification are required (PIN or biometric on the authenticator).
//
// Why not @simplewebauthn/server: it is the usual choice and well maintained, but 14.x needs Node 22 (13.x Node 20)
// while leeway-mcp supports Node 18.17, and it brings 25 packages (about 5.6 MB) for attestation formats and
// algorithms this feature refuses anyway. See docs/design/passkey-approvals.md, "Dependency".
import crypto from 'node:crypto';

const MAX_CBOR_BYTES = 16 * 1024, MAX_DEPTH = 6, MAX_ITEMS = 64;
const COSE = { kty: 1, alg: 3, crv: -1, x: -2, y: -3 };
export const ALGS = { ES256: -7, EdDSA: -8 };
const FLAG = { UP: 0x01, UV: 0x04, BE: 0x08, BS: 0x10, AT: 0x40, ED: 0x80 };

export const b64u = (b) => Buffer.from(b).toString('base64url');
const B64U_RE = /^[A-Za-z0-9_-]*$/;
/** Strict base64url (no padding, canonical) to a Buffer, or throws. */
export function fromB64u(s, what = 'value', max = 4096) {
  const t = String(s ?? '');
  if (!t || t.length > max || !B64U_RE.test(t)) throw new Error(`${what} is not base64url`);
  const b = Buffer.from(t, 'base64url');
  if (b.toString('base64url') !== t) throw new Error(`${what} is not canonical base64url`);
  return b;
}
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

/* ---------------- CBOR (the subset WebAuthn needs) ---------------- */

/** Decodes one CBOR item at `pos`. Returns [value, nextPos]. Maps come back as Map, byte strings as Buffer. */
export function cborDecode(buf, pos = 0, depth = 0) {
  if (buf.length > MAX_CBOR_BYTES) throw new Error('CBOR too large');
  if (depth > MAX_DEPTH) throw new Error('CBOR nested too deep');
  if (pos >= buf.length) throw new Error('CBOR truncated');
  const ib = buf[pos++];
  const major = ib >> 5, info = ib & 0x1f;
  let n;
  if (info < 24) n = info;
  // every length and integer in its shortest form (red team AH-5): one byte string has one encoding
  else if (info === 24) { need(buf, pos, 1); n = buf[pos]; pos += 1; if (n < 24) throw nonMinimal(); }
  else if (info === 25) { need(buf, pos, 2); n = buf.readUInt16BE(pos); pos += 2; if (n < 0x100) throw nonMinimal(); }
  else if (info === 26) { need(buf, pos, 4); n = buf.readUInt32BE(pos); pos += 4; if (n < 0x10000) throw nonMinimal(); }
  else if (info === 27) { need(buf, pos, 8); const big = buf.readBigUInt64BE(pos); pos += 8; if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CBOR integer too large'); n = Number(big); if (n < 0x100000000) throw nonMinimal(); }
  else throw new Error('CBOR indefinite length or reserved value refused');
  switch (major) {
    case 0: return [n, pos];
    case 1: return [-1 - n, pos];
    case 2: need(buf, pos, n); return [Buffer.from(buf.subarray(pos, pos + n)), pos + n];
    case 3: {
      need(buf, pos, n);
      let t;
      try { t = UTF8.decode(buf.subarray(pos, pos + n)); } catch { throw new Error('CBOR text is not valid UTF-8'); }
      return [t, pos + n];
    }
    case 4: {
      if (n > MAX_ITEMS) throw new Error('CBOR array too long');
      const out = [];
      for (let i = 0; i < n; i++) { let v; [v, pos] = cborDecode(buf, pos, depth + 1); out.push(v); }
      return [out, pos];
    }
    case 5: {
      if (n > MAX_ITEMS) throw new Error('CBOR map too long');
      const m = new Map();
      for (let i = 0; i < n; i++) {
        let k, v;
        [k, pos] = cborDecode(buf, pos, depth + 1);
        if (typeof k !== 'number' && typeof k !== 'string') throw new Error('CBOR map key must be an integer or text');
        if (m.has(k)) throw new Error('CBOR map has a duplicate key');
        [v, pos] = cborDecode(buf, pos, depth + 1);
        m.set(k, v);
      }
      return [m, pos];
    }
    case 7:
      if (info === 20) return [false, pos];
      if (info === 21) return [true, pos];
      if (info === 22) return [null, pos];
      throw new Error('CBOR simple value or float refused');
    default: throw new Error('CBOR tag refused');
  }
}
function need(buf, pos, n) { if (pos + n > buf.length) throw new Error('CBOR truncated'); }
const nonMinimal = () => new Error('CBOR integer or length not in its shortest form');
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/* ---------------- COSE keys ---------------- */

// Ed25519 public keys of small order (red team AH-2): with such a key, one fixed "signature" (R = the point, S = 0)
// verifies over every message. The eight small-order points have y in {0, 1, p-1, Y8, p-Y8}; any sign bit. A y that
// is not reduced mod p (a non-canonical encoding) is refused too.
const ED_P = (1n << 255n) - 19n;
const leInt = (b) => { let n = 0n; for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]); return n; };
const Y8 = leInt(Buffer.from('26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05', 'hex'));
const SMALL_Y = new Set([0n, 1n, ED_P - 1n, Y8, ED_P - Y8]);
/** Why a 32-byte Ed25519 public key encoding is refused, or null. Exported for tests. */
export function ed25519KeyProblem(x) {
  if (!Buffer.isBuffer(x) || x.length !== 32) return 'EdDSA key is not 32 bytes';
  const b = Buffer.from(x); b[31] &= 0x7f;
  const y = leInt(b);
  if (y >= ED_P) return 'EdDSA key is not canonically encoded';
  if (SMALL_Y.has(y)) return 'EdDSA key is a small-order point (it would accept a forged signature)';
  return null;
}

/** A COSE_Key (Map) to { key: KeyObject, alg }. ES256 on P-256 and EdDSA on Ed25519 only. */
export function coseToKey(m) {
  if (!(m instanceof Map)) throw new Error('credential public key is not a COSE map');
  const kty = m.get(COSE.kty), alg = m.get(COSE.alg), crv = m.get(COSE.crv), x = m.get(COSE.x), y = m.get(COSE.y);
  if (alg === ALGS.ES256) {
    if (kty !== 2 || crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw new Error('ES256 key is not an uncompressed P-256 point');
    return { key: crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(x), y: b64u(y) }, format: 'jwk' }), alg };
  }
  if (alg === ALGS.EdDSA) {
    if (kty !== 1 || crv !== 6 || !Buffer.isBuffer(x) || x.length !== 32) throw new Error('EdDSA key is not an Ed25519 key');
    const why = ed25519KeyProblem(x);
    if (why) throw new Error(why);
    return { key: crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64u(x) }, format: 'jwk' }), alg };
  }
  throw new Error(`credential algorithm ${alg} is not supported (ES256 or EdDSA only)`);
}

/** A stored SPKI (base64) and its COSE alg to a KeyObject, checked against the alg. */
export function spkiToKey(spkiB64, alg) {
  const key = crypto.createPublicKey({ key: Buffer.from(String(spkiB64), 'base64'), format: 'der', type: 'spki' });
  if (alg === ALGS.ES256 && key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1') return key;
  if (alg === ALGS.EdDSA && key.asymmetricKeyType === 'ed25519') {
    const why = ed25519KeyProblem(Buffer.from(key.export({ format: 'jwk' }).x, 'base64url'));
    if (why) throw new Error(why);
    return key;
  }
  throw new Error('stored passkey key does not match its algorithm');
}

/* ---------------- authenticator data ---------------- */

/** Parses authenticator data. Credential data is read when the AT flag is set; trailing bytes other than extensions refuse it. */
export function parseAuthData(ad) {
  if (!Buffer.isBuffer(ad) || ad.length < 37) throw new Error('authenticator data is too short');
  const flags = ad[32];
  const out = { rpIdHash: ad.subarray(0, 32), flags, up: !!(flags & FLAG.UP), uv: !!(flags & FLAG.UV), be: !!(flags & FLAG.BE), bs: !!(flags & FLAG.BS), signCount: ad.readUInt32BE(33) };
  let pos = 37;
  if (flags & FLAG.AT) {
    if (ad.length < pos + 18) throw new Error('attested credential data is truncated');
    out.aaguid = ad.subarray(pos, pos + 16).toString('hex'); pos += 16;
    const len = ad.readUInt16BE(pos); pos += 2;
    if (len < 16 || len > 1023 || ad.length < pos + len) throw new Error('credential id length is out of range');
    out.credId = Buffer.from(ad.subarray(pos, pos + len)); pos += len;
    let cose;
    [cose, pos] = cborDecode(ad, pos);
    out.cose = cose;
  }
  if (flags & FLAG.ED) { let ext; [ext, pos] = cborDecode(ad, pos); if (!(ext instanceof Map)) throw new Error('extensions are not a map'); }
  if (pos !== ad.length) throw new Error('authenticator data has trailing bytes');
  if (out.bs && !out.be) throw new Error('authenticator data flags are inconsistent (backed up but not backup eligible)');
  return out;
}

/* ---------------- client data ---------------- */

function checkClientData(cdjBuf, { type, challenge, origin }) {
  if (cdjBuf.length > 2048) throw new Error('client data is too large');
  let c;
  try { c = JSON.parse(cdjBuf.toString('utf8')); } catch { throw new Error('client data is not JSON'); }
  if (!c || typeof c !== 'object') throw new Error('client data is not an object');
  if (c.type !== type) throw new Error(`client data type is not ${type}`);
  if (typeof c.challenge !== 'string' || c.challenge !== b64u(challenge)) throw new Error('the challenge does not match');
  if (c.origin !== origin) throw new Error(`the origin ${String(c.origin).slice(0, 80)} is not ${origin}`);
  if (c.crossOrigin === true || c.topOrigin != null) throw new Error('a cross-origin (embedded) ceremony is refused');
  return c;
}

/* ---------------- ceremonies ---------------- */

/**
 * Verifies a registration (navigator.credentials.create) response.
 * @param {{attestationObject: Buffer, clientDataJSON: Buffer, challenge: Buffer, rpId: string, origin: string}} r
 * @returns {{credId: Buffer, publicKey: string, alg: number, signCount: number, uv: boolean, be: boolean, bs: boolean, aaguid: string, fmt: string}}
 */
export function verifyRegistration({ attestationObject, clientDataJSON, challenge, rpId, origin }) {
  checkClientData(clientDataJSON, { type: 'webauthn.create', challenge, origin });
  const [att, end] = cborDecode(attestationObject);
  if (end !== attestationObject.length) throw new Error('attestation object has trailing bytes');
  if (!(att instanceof Map) || typeof att.get('fmt') !== 'string' || !Buffer.isBuffer(att.get('authData')) || !(att.get('attStmt') instanceof Map)) throw new Error('attestation object is malformed');
  const ad = parseAuthData(att.get('authData'));
  if (!ad.rpIdHash.equals(sha256(Buffer.from(rpId)))) throw new Error('the RP ID does not match');
  if (!ad.up) throw new Error('user presence flag is not set');
  if (!ad.uv) throw new Error('user verification flag is not set (the authenticator must check a PIN or biometric)');
  if (!ad.credId) throw new Error('no attested credential data');
  const { key, alg } = coseToKey(ad.cose);
  return { credId: ad.credId, publicKey: key.export({ format: 'der', type: 'spki' }).toString('base64'), alg, signCount: ad.signCount, uv: ad.uv, be: ad.be, bs: ad.bs, aaguid: ad.aaguid, fmt: att.get('fmt').slice(0, 32) };
}

/**
 * Verifies an assertion (navigator.credentials.get) response against one stored credential.
 * `storedSignCount` null skips the counter rule (re-verification of a stored proof). Otherwise, when either counter is
 * non-zero the new one must be greater (a lower or equal counter is a replay or a cloned authenticator).
 * @returns {{signCount: number, uv: boolean, be: boolean, bs: boolean}}
 */
export function verifyAssertion({ authenticatorData, clientDataJSON, signature, challenge, rpId, origin, publicKey, alg, storedSignCount = null }) {
  checkClientData(clientDataJSON, { type: 'webauthn.get', challenge, origin });
  const ad = parseAuthData(authenticatorData);
  if (ad.credId) throw new Error('an assertion carries no attested credential data');
  if (!ad.rpIdHash.equals(sha256(Buffer.from(rpId)))) throw new Error('the RP ID does not match');
  if (!ad.up) throw new Error('user presence flag is not set');
  if (!ad.uv) throw new Error('user verification flag is not set (the authenticator must check a PIN or biometric)');
  const key = spkiToKey(publicKey, alg);
  const data = Buffer.concat([authenticatorData, sha256(clientDataJSON)]);
  let ok = false;
  try { ok = alg === ALGS.ES256 ? crypto.verify('sha256', data, { key, dsaEncoding: 'der' }, signature) : crypto.verify(null, data, key, signature); } catch { ok = false; }
  if (!ok) throw new Error('the passkey signature does not verify');
  if (storedSignCount != null && (storedSignCount > 0 || ad.signCount > 0) && !(ad.signCount > storedSignCount)) throw new Error(`the authenticator counter went backwards (${ad.signCount} after ${storedSignCount}): a replayed assertion or a cloned authenticator`);
  return { signCount: ad.signCount, uv: ad.uv, be: ad.be, bs: ad.bs };
}
