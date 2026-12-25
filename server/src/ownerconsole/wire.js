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
// pairing v2 (2026-12-24, red team RT-C9): pair-commit and pair-reveal from the phone, pair-nonce from the machine. The v1
// pair-hello is gone: a v1 phone's hello is an unknown kind here (dropped), a v2 phone refuses a v1 pairing string.
// pairing exchange v3 (2026-12-25, hands-on review F1): pair-confirm from the phone, sent only after the owner typed the
// terminal's second code into the phone; it alone carries the PIN key
export const KINDS_TO_MACHINE = ['pair-commit', 'pair-reveal', 'pair-confirm', 'decision', 'stop', 'ping'];
export const KINDS_TO_DEVICE = ['state', 'result', 'pair-nonce'];
export const COMMAND_MAX_MS = 5 * 60_000; // exp - iat of a command
export const NOTE_MAX_MS = 24 * 3600_000; // exp - iat of a state or result
export const SKEW_MS = 2 * 60_000; // how far ahead of this clock an iat may be
// a STOP is honoured with an iat this far behind or ahead of this clock (hands-on review F5: a phone whose clock offset was
// poisoned, or is simply wrong, must still stop spending; a STOP only takes power away). Its nonce is kept as long, so a
// copy is never honoured twice. The phone bounds its own offset estimate to the same 7 days
export const STOP_WINDOW_MS = 7 * 24 * 3600_000;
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
/**
 * Freshness of a STOP (hands-on review F5): the lifetime rule of every command, but the iat may be up to STOP_WINDOW_MS
 * behind or ahead of this clock. Null or why not. Deny-safe: a late STOP stops spending; it never loosens anything.
 */
export function stopFreshnessProblem(e, now = Date.now()) {
  if (!(e.exp > e.iat) || e.exp - e.iat > COMMAND_MAX_MS) return 'bad lifetime';
  if (e.iat > now + STOP_WINDOW_MS) return 'issued more than 7 days in the future';
  if (e.iat < now - STOP_WINDOW_MS) return 'issued more than 7 days ago';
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

/* ---------------- pairing (string v2; exchange v3: commit, reveal, then a code each way) ---------------- */
// The pairing string carries no secret: only the pair id and the machine's public keys, so Telegram (start_param) and the
// relay (which most likely sees initData) may read all of it (red team RT-C9). The confirmation codes are computed from two
// random nonces that are revealed in an order neither side can exploit (a short authenticated string, as in Bluetooth
// numeric comparison / MANA IV):
//   1. phone -> machine  pair-commit  {pv, pair, signPub, boxPub, label, commit}, commit = H(pair, device keys, label, nd)
//   2. machine -> phone  pair-nonce   {pv, pair, commit, nm}  (nm drawn only after a commit was accepted; one per pairing;
//                          signed by the machine key from the pairing string, bound to that commit)
//   3. phone -> machine  pair-reveal  {pv, pair, commit, nd}  (only after a pair-nonce for its own commitment; no secret)
//   4. code  (phone -> owner -> terminal): the phone shows it, the owner types it into the terminal
//   5. code2 (terminal -> owner -> phone): the terminal shows it only after code matched; the owner types it into the phone
//   6. phone -> machine  pair-confirm {pv, pair, commit, confirm, pinKey}  (only after code2 matched on the phone)
//   code  = base32(SHA-256("leeway-console-pair-v3/code\0"  + T))[0..10],  T = canon({pair, machine, device, commit, nm, nd})
//   code2 = base32(SHA-256("leeway-console-pair-v3/code2\0" + T))[0..10]
//   confirm = base64url(HMAC-SHA-256(key = normCode(code2), "leeway-console-pair-v3/confirm\0" + T))
// A man in the middle (the relay, Telegram, both) must fix his device's nd in a commitment before he learns nm, and nm is
// fixed before he learns the phone's nd: whatever he computes, his code matches the phone's with probability 2^-50.
// code2 is the other direction (hands-on review F1): a forged pairing string (a phishing startapp link) names a machine
// that is not the owner's; that machine can show the phone anything, but it cannot make the owner's own terminal print
// code2 for the phone's transcript. Until code2 matched, the phone sends nothing secret (no PIN key) and does not go live.

export const PAIR_PREFIX = 'lc2_';
/** The pairing STRING layout version (lc2_, byte 0x02): unchanged since pairing v2. */
export const PAIR_V = 2;
/** The pairing EXCHANGE version (`pv` in every pairing body): 3 since the two-way codes (hands-on review F1). */
export const PAIR_PV = 3;
const PAIR_BYTES = 1 + 16 + 65 + 65;
/** The pairing string the terminal shows: lc2_ + base64url(0x02 | pair 16 | machine sign pub 65 | machine box pub 65). */
export function pairingString({ pair, signPub, boxPub }) {
  return PAIR_PREFIX + b64u(Buffer.concat([Buffer.from([PAIR_V]), unb64u(pair, 16), unb64u(signPub, 65), unb64u(boxPub, 65)]));
}
export function parsePairing(s) {
  const str = String(s ?? '').trim();
  if (str.startsWith('lc1_')) throw new Error('this pairing string is from an older Leeway (pairing v1): update leeway-mcp and the Mini App, then run `leeway-mcp console pair` again');
  if (!str.startsWith(PAIR_PREFIX)) throw new Error('not a Leeway pairing string');
  const b = unb64u(str.slice(PAIR_PREFIX.length), PAIR_BYTES, 'pairing string');
  if (b[0] !== PAIR_V) throw new Error('unknown pairing string version');
  const signPub = b64u(b.subarray(17, 82));
  return { pair: b64u(b.subarray(1, 17)), signPub, boxPub: b64u(b.subarray(82, 147)), machine: idOf(signPub) };
}
const devView = (d) => ({ id: d.id, signPub: d.signPub, boxPub: d.boxPub, label: d.label });
/** The phone's commitment: base64url(SHA-256("leeway-console-pair-v3/commit\0" + canon({pair, device, nd}))). */
export const pairCommit = ({ pair, device, nd }) => b64u(sha256(Buffer.from(`leeway-console-pair-v3/commit\0${canon({ pair, device: devView(device), nd })}`, 'utf8')));
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** The pairing transcript both codes and the confirmation are computed over (as one side saw it). */
export const pairTranscript = ({ pair, machine, device, commit, nm, nd }) => canon({ pair, machine: { id: machine.id, signPub: machine.signPub, boxPub: machine.boxPub }, device: devView(device), commit, nm, nd });
const codeOf = (which, t) => { const h = sha256(Buffer.from(`leeway-console-pair-v3/${which}\0${pairTranscript(t)}`, 'utf8')); const s = [...h.subarray(0, 10)].map((x) => CODE_ALPHABET[x % 32]).join(''); return `${s.slice(0, 5)}-${s.slice(5)}`; };
/** The phone's code (XXXXX-XXXXX, 50 bits): the phone shows it, the owner types it into the terminal. */
export const pairCode = (t) => codeOf('code', t);
/** The terminal's code (XXXXX-XXXXX, 50 bits): shown only after pairCode matched; the owner types it into the phone. */
export const pairCode2 = (t) => codeOf('code2', t);
export const normCode = (c) => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
/** The phone's proof that the owner typed code2 into it: HMAC keyed by the normalised code2 over the transcript. */
export const pairConfirm = (t, code2) => b64u(crypto.createHmac('sha256', Buffer.from(normCode(code2), 'utf8')).update(Buffer.from(`leeway-console-pair-v3/confirm\0${pairTranscript(t)}`, 'utf8')).digest());

/* ---------------- PIN ---------------- */

// hands-on review F1: the PIN key the machine stores (and the phone sends once, in pair-confirm) is keyed by a 256-bit
// secret that never leaves the phone (a non-extractable HMAC key in its keystore). Whoever reads pinKey (devices.json, or a
// machine that tricked a phone) cannot test a PIN guess offline without that secret: 2^256 work, not 10^6 PBKDF2 runs.
// PBKDF2 stays in front (600 000 iterations, OWASP 2023 for PBKDF2-HMAC-SHA-256) for the case where both leak.
export const PIN_ITER = 600_000;
export const PIN_RE = /^[0-9]{6,12}$/;
/**
 * pinKey = HMAC-SHA-256(pinSecret, "leeway-console-pin-v3\0" + device id + "\0" || PBKDF2-SHA-256(PIN, "leeway-console-pin\0"
 * + device id, 600000, 32 bytes)). `pinSecret`: the phone's 32-byte PIN secret (tests; the phone keeps it non-extractable).
 */
export const pinKeyOf = (pin, dev, pinSecret) => {
  const stretched = crypto.pbkdf2Sync(Buffer.from(String(pin).normalize('NFKC'), 'utf8'), Buffer.from(`leeway-console-pin\0${dev}`, 'utf8'), PIN_ITER, 32, 'sha256');
  return crypto.createHmac('sha256', Buffer.from(pinSecret)).update(Buffer.concat([Buffer.from(`leeway-console-pin-v3\0${dev}\0`, 'utf8'), stretched])).digest();
};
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
