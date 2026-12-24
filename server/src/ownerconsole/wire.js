// Owner Console wire format (PREVIEW, LEEWAY_CONSOLE=preview): the envelopes Leeway and the owner's phone exchange
// through an untrusted relay. Normative text: docs/OWNER_CONSOLE.md and the protocol (PROTOCOL v1). Pure functions, no
// state, no network; node:crypto only. Everything here has an exact WebCrypto counterpart (the Mini App uses it), and
// test/owner-console.js runs a phone written with globalThis.crypto.subtle against it.
//
//   signatures   ECDSA P-256 / SHA-256, IEEE P1363 (r||s, 64 bytes), base64url
//   agreement    ECDH P-256 (32-byte x coordinate), HKDF-SHA-256, AES-256-GCM (16-byte tag appended)
//   public keys  raw uncompressed points (65 bytes), base64url; ids = base64url(SHA-256(raw signing key))[0..22]
// P-256 and not Ed25519/X25519: every Telegram WebView has P-256 in WebCrypto; older ones lack the 25519 curves.
import crypto from 'node:crypto';

export const T = 'leeway-console';
export const V = 1;
export const KINDS_TO_MACHINE = ['pair-hello', 'decision', 'stop', 'ping'];
export const KINDS_TO_DEVICE = ['state', 'result'];
export const COMMAND_MAX_MS = 5 * 60_000; // exp - iat of a command
export const NOTE_MAX_MS = 24 * 3600_000; // exp - iat of a state or result
export const SKEW_MS = 2 * 60_000; // how far ahead of this clock an iat may be
export const ENVELOPE_MAX = 64 * 1024;
export const STATE_MAX = 256 * 1024;
const B64U_RE = /^[A-Za-z0-9_-]*$/;
export const ID_RE = /^[A-Za-z0-9_-]{22}$/;

/** base64url without padding. */
export const b64u = (b) => Buffer.from(b).toString('base64url');
/** Decodes strict base64url (no padding, canonical); throws on anything else. `n`: the exact byte length wanted. */
export function unb64u(s, n = null, what = 'value') {
  if (typeof s !== 'string' || !B64U_RE.test(s)) throw new Error(`${what} is not base64url`);
  const b = Buffer.from(s, 'base64url');
  if (b.toString('base64url') !== s) throw new Error(`${what} is not canonical base64url`);
  if (n != null && b.length !== n) throw new Error(`${what} has ${b.length} bytes, not ${n}`);
  return b;
}
/** Canonical JSON: sorted keys, no whitespace. Refuses what has no single form (floats, undefined in arrays, non-plain values). */
export function canon(v) {
  if (v === null) return 'null';
  if (typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number') { if (!Number.isSafeInteger(v)) throw new Error('signed data holds only safe integers'); return JSON.stringify(v); }
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  throw new Error('canon: unsupported value');
}
/** JSON for bodies (encrypted, not signed field by field): any finite number allowed, same key order rule. */
export function bodyJson(v) {
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error('body: non-finite number'); return JSON.stringify(v); }
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : bodyJson(x))).join(',')}]`;
  if (typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${bodyJson(v[k])}`).join(',')}}`;
  throw new Error('body: unsupported value');
}
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

/* ---------------- keys ---------------- */

/** A new P-256 key pair for signing or for ECDH (node keys are usable for both). */
export const newKeyPair = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
/** Raw uncompressed public point (65 bytes) of a node public or private key. */
export function rawPublic(key) {
  const pub = key.type === 'private' ? crypto.createPublicKey(key) : key;
  const j = pub.export({ format: 'jwk' });
  if (j.crv !== 'P-256') throw new Error('not a P-256 key');
  return Buffer.concat([Buffer.from([4]), Buffer.from(j.x, 'base64url'), Buffer.from(j.y, 'base64url')]);
}
/** A node public key from a base64url raw P-256 point; throws when it is not one (point checked by node). */
export function publicFromB64u(s, what = 'public key') {
  const raw = unb64u(s, 65, what);
  if (raw[0] !== 4) throw new Error(`${what} is not an uncompressed point`);
  try { return crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) }, format: 'jwk' }); } catch { throw new Error(`${what} is not a P-256 point`); }
}
/** Id of a signing key: base64url(SHA-256(raw public)) cut to 22 characters (132 bits). */
export const idOf = (pubB64u) => b64u(sha256(unb64u(pubB64u, 65, 'public key'))).slice(0, 22);
export const privateToB64 = (k) => k.export({ format: 'der', type: 'pkcs8' }).toString('base64');
export const privateFromB64 = (s) => crypto.createPrivateKey({ key: Buffer.from(String(s), 'base64'), format: 'der', type: 'pkcs8' });
/** SHA-256 hex of a raw public key (what the ledger records). */
export const keyHashOf = (pubB64u) => sha256(unb64u(pubB64u, 65, 'public key')).toString('hex');
/** Colon-separated fingerprint (first 8 bytes of the key hash), for the terminal. */
export const fingerprint = (pubB64u) => keyHashOf(pubB64u).slice(0, 16).toUpperCase().match(/../g).join(':');

/* ---------------- signatures ---------------- */

const domain = (d, v) => Buffer.from(`leeway-console-v1/${d}\n${canon(v)}`, 'utf8');
export const signWith = (priv, d, v) => b64u(crypto.sign('sha256', domain(d, v), { key: priv, dsaEncoding: 'ieee-p1363' }));
export function verifyWith(pub, d, v, sig) {
  try {
    const s = unb64u(sig, 64, 'signature');
    return crypto.verify('sha256', domain(d, v), { key: pub, dsaEncoding: 'ieee-p1363' }, s);
  } catch { return false; }
}

/* ---------------- envelopes ---------------- */

const HEADER_KEYS = ['t', 'v', 'kind', 'from', 'to', 'seq', 'iat', 'exp', 'n', 'epk', 'iv'];
const headerOf = (e) => Object.fromEntries(HEADER_KEYS.map((k) => [k, e[k]]));
const boxKey = (secret, n, kind, from, to) => Buffer.from(crypto.hkdfSync('sha256', secret, unb64u(n, 16, 'nonce'), Buffer.from(`leeway-console-v1/box\0${kind}\0${from}\0${to}`, 'utf8'), 32));

/**
 * Seals a body: encrypted to `toBoxPub` (base64url raw), signed with `signPriv`. `now`, `ttlMs`, `seq` and `n` (tests)
 * are optional.
 */
export function seal({ kind, from, to, seq, body, signPriv, toBoxPub, now = Date.now(), ttlMs = COMMAND_MAX_MS, n = null }) {
  const eph = newKeyPair();
  const head = { t: T, v: V, kind, from, to, seq, iat: now, exp: now + ttlMs, n: n ?? b64u(crypto.randomBytes(16)), epk: b64u(rawPublic(eph.publicKey)), iv: b64u(crypto.randomBytes(12)) };
  const secret = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: publicFromB64u(toBoxPub, 'receiver box key') });
  const c = crypto.createCipheriv('aes-256-gcm', boxKey(secret, head.n, kind, from, to), unb64u(head.iv, 12, 'iv'));
  c.setAAD(Buffer.from(canon(head), 'utf8'));
  const ct = Buffer.concat([c.update(Buffer.from(bodyJson(body), 'utf8')), c.final(), c.getAuthTag()]);
  const env = { ...head, ct: b64u(ct) };
  return { ...env, sig: signWith(signPriv, 'env', env) };
}

/** Shape check of an envelope (no crypto). Returns null or why it is malformed. */
export function shapeProblem(e, { maxBytes = ENVELOPE_MAX } = {}) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return 'not an object';
  let size;
  try { size = Buffer.byteLength(JSON.stringify(e)); } catch { return 'not serialisable'; }
  if (size > maxBytes) return `larger than ${maxBytes} bytes`;
  const keys = Object.keys(e).sort().join(',');
  if (keys !== [...HEADER_KEYS, 'ct', 'sig'].sort().join(',')) return 'unexpected or missing fields';
  if (e.t !== T || e.v !== V) return 'not a leeway-console v1 envelope';
  if (typeof e.kind !== 'string' || ![...KINDS_TO_MACHINE, ...KINDS_TO_DEVICE].includes(e.kind)) return 'unknown kind';
  if (!ID_RE.test(String(e.from)) || !ID_RE.test(String(e.to))) return 'bad from/to';
  for (const k of ['seq', 'iat', 'exp']) if (!Number.isSafeInteger(e[k]) || e[k] < 0) return `bad ${k}`;
  for (const k of ['n', 'epk', 'iv', 'ct', 'sig']) if (typeof e[k] !== 'string' || !B64U_RE.test(e[k])) return `bad ${k}`;
  if (e.n.length !== 22 || e.iv.length !== 16 || e.epk.length !== 87 || e.sig.length !== 86) return 'bad field length';
  return null;
}
/** Freshness of a command (to the machine) or a note (to the device) at `now`: null or why not. */
export function freshnessProblem(e, now = Date.now()) {
  const max = KINDS_TO_DEVICE.includes(e.kind) ? NOTE_MAX_MS : COMMAND_MAX_MS;
  if (!(e.exp > e.iat) || e.exp - e.iat > max) return 'bad lifetime';
  if (e.iat > now + SKEW_MS) return 'issued in the future';
  if (!(now <= e.exp)) return 'expired';
  return null;
}
/** True when the envelope signature verifies with `signPub` (node key). */
export const envelopeSigned = (e, signPub) => verifyWith(signPub, 'env', Object.fromEntries(Object.entries(e).filter(([k]) => k !== 'sig')), e.sig);
/** Decrypts an envelope with the receiver's box private key; returns the parsed body or throws. */
export function openBody(e, boxPriv) {
  const secret = crypto.diffieHellman({ privateKey: boxPriv, publicKey: publicFromB64u(e.epk, 'ephemeral key') });
  const ct = unb64u(e.ct, null, 'ciphertext');
  if (ct.length < 17) throw new Error('ciphertext too short');
  const d = crypto.createDecipheriv('aes-256-gcm', boxKey(secret, e.n, e.kind, e.from, e.to), unb64u(e.iv, 12, 'iv'));
  d.setAAD(Buffer.from(canon(headerOf(e)), 'utf8'));
  d.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  return JSON.parse(pt.toString('utf8'));
}

/* ---------------- pairing ---------------- */

export const PAIR_PREFIX = 'lc1_';
/** The pairing string the terminal shows: lc1_ + base64url(0x01 | pair 16 | secret 16 | machine sign pub 65 | machine box pub 65). */
export function pairingString({ pair, secret, signPub, boxPub }) {
  return PAIR_PREFIX + b64u(Buffer.concat([Buffer.from([1]), unb64u(pair, 16), unb64u(secret, 16), unb64u(signPub, 65), unb64u(boxPub, 65)]));
}
export function parsePairing(s) {
  const str = String(s ?? '').trim();
  if (!str.startsWith(PAIR_PREFIX)) throw new Error('not a Leeway pairing string');
  const b = unb64u(str.slice(PAIR_PREFIX.length), 163, 'pairing string');
  if (b[0] !== 1) throw new Error('unknown pairing string version');
  const signPub = b64u(b.subarray(33, 98));
  return { pair: b64u(b.subarray(1, 17)), secret: b64u(b.subarray(17, 33)), signPub, boxPub: b64u(b.subarray(98, 163)), machine: idOf(signPub) };
}
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** The confirmation code: HMAC(P) over both sides' keys as one side saw them; XXXXX-XXXXX. */
export function pairCode({ secret, pair, machine, device }) {
  const h = crypto.createHmac('sha256', unb64u(secret, 16, 'pairing secret')).update(`leeway-console-pair-v1\0${canon({ pair, machine: { id: machine.id, signPub: machine.signPub, boxPub: machine.boxPub }, device: { id: device.id, signPub: device.signPub, boxPub: device.boxPub, label: device.label } })}`, 'utf8').digest();
  const s = [...h.subarray(0, 10)].map((x) => CODE_ALPHABET[x % 32]).join('');
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}
export const normCode = (c) => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/* ---------------- PIN ---------------- */

export const PIN_ITER = 310_000;
export const PIN_RE = /^[0-9]{6,12}$/;
/** pinKey = PBKDF2-SHA-256(PIN, "leeway-console-pin\0" + device id, 310000, 32 bytes). The phone derives it; tests too. */
export const pinKeyOf = (pin, dev) => crypto.pbkdf2Sync(Buffer.from(String(pin).normalize('NFKC'), 'utf8'), Buffer.from(`leeway-console-pin\0${dev}`, 'utf8'), PIN_ITER, 32, 'sha256');
export const pinTag = (pinKey, payload) => b64u(crypto.createHmac('sha256', pinKey).update(domain('pin', payload)).digest());
export function pinOk(pinKey, payload, tag) {
  if (typeof tag !== 'string' || !B64U_RE.test(tag) || tag.length !== 43) return false;
  const want = Buffer.from(pinTag(pinKey, payload)), got = Buffer.from(tag);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/* ---------------- command payloads ---------------- */

/** The approve/deny payload the device signs ('decision' domain). */
export const decisionPayloadOf = ({ machine, dev, approval, decision, paramsHash, c, useBy, n, iat, exp }) => ({ t: 'leeway-console-decision', v: 1, machine, dev, approval, decision, paramsHash, c, ...(decision === 'approve' && { useBy }), n, iat, exp });
/** The stop payload the device signs ('stop' domain). */
export const stopPayloadOf = ({ machine, dev, reason = '', n, iat, exp }) => ({ t: 'leeway-console-stop', v: 1, machine, dev, ...(reason && { reason }), n, iat, exp });
