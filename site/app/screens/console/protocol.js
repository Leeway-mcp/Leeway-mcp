// Owner Console wire protocol v1 with pairing string v2 and pairing exchange v3, the phone's half (plus the machine-side helpers the demo and the tests use).
// Isomorphic: WebCrypto only (globalThis.crypto.subtle), so the Mini App and Node 20+ run this same file.
// Authority: owner-console/PROTOCOL.md v1 (console-core) and its reference server/src/ownerconsole/wire.js; where this
// file and those disagree, they win. Section numbers below are PROTOCOL.md's.
//
// 1    ECDSA P-256 / SHA-256 signatures (IEEE P1363, 64 bytes), ECDH P-256 (32-byte x), HKDF-SHA-256, AES-256-GCM,
//      PBKDF2-SHA-256 600 000; public keys raw uncompressed (65 bytes); base64url without padding; ids =
//      b64u(SHA-256(raw signing public)).slice(0, 22); canonical JSON (sorted keys, no whitespace).
// 1.1  envelope {t, v, kind, from, to, seq, iat, exp, n, epk, iv, ct, sig}; key = HKDF(ECDH(eph, receiver box),
//      salt = bytes(n), info = "leeway-console-v1/box\0<kind>\0<from>\0<to>"); AAD = canon(header);
//      sig = ECDSA("leeway-console-v1/env\n" + canon(envelope without sig)). Verify before decrypt.
// 2.2  pairing string v2 (2026-12-24, red team RT-C9): lc2_<b64u(0x02 | pair 16 | machine sign pub 65 | machine box pub
//      65)>, no secret (Telegram and the relay may see all of it). Exchange v3 (2026-12-25, hands-on review F1): a code
//      each way, and nothing secret leaves the phone before the owner typed the terminal's code into it:
//      1 pair-commit {pv 3, pair, signPub, boxPub, label, commit}, commit = b64u(SHA-256("leeway-console-pair-v3/commit\0"
//        + canon({pair, device: {id, signPub, boxPub, label}, nd}))), nd = 32 random bytes, sent with the claim;
//      2 pair-nonce {pv 3, pair, commit, nm} from the machine (signed with the key from the pairing string, for OUR commit);
//      3 pair-reveal {pv 3, pair, commit, nd}, sent only after 2 (no secret in it);
//      4 the phone shows code = base32*(SHA-256("leeway-console-pair-v3/code\0" + T))[0..10]; the owner types it in the
//        terminal, T = canon({pair, machine, device, commit, nm, nd});
//      5 the terminal then shows code2 = base32*(SHA-256("leeway-console-pair-v3/code2\0" + T))[0..10]; the owner types it
//        into the phone, which compares it with its own (a link from anyone but the owner's terminal never gets past this);
//      6 only then: the owner chooses the PIN and the phone sends pair-confirm {pv 3, pair, commit, confirm, pinKey},
//        confirm = b64u(HMAC-SHA-256(normCode(code2), "leeway-console-pair-v3/confirm\0" + T));
//      7 the machine answers result {kind: pair, ok, ref = the pair-confirm's n}; only that makes the phone a console.
//      pinKey = HMAC-SHA-256(pinSecret, "leeway-console-pin-v3\0" + id + "\0" || PBKDF2-SHA-256(PIN, "leeway-console-pin\0"
//      + id, 600 000)); pinSecret: a 256-bit non-extractable HMAC key made on this phone and kept in its keystore, so the
//      PIN key the machine stores cannot be searched offline for the PIN.
// 4.2  decision payload + "leeway-console-v1/decision\n" signature + PIN tag "leeway-console-v1/pin\n" (approve only).
// 5    stop payload + "leeway-console-v1/stop\n" signature, no PIN.
// All text inside a state was written by an agent or a merchant: the UI renders it with textContent only.

export const T = 'leeway-console';
export const V = 1;
export const PBKDF2_ITER = 600_000; // OWASP 2023 for PBKDF2-SHA-256 (310 000 until pairing exchange v3)
export const PIN_MIN = 6, PIN_MAX = 12;
export const CMD_TTL_MS = 240_000; // exp - iat for commands: at most 300 000 (1.1); 4 minutes leaves room for skew
export const STALE_MS = 120_000; // a state older than this is shown as stale (1.2)
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const te = new TextEncoder(), td = new TextDecoder();
const C = () => { const c = globalThis.crypto; if (!c?.subtle) throw new Error('WebCrypto is not available here'); return c; };
const S = () => C().subtle;
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' };
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };

export const b64u = (bytes) => {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const unb64u = (s) => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('not base64url');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out;
};
export const random = (n) => C().getRandomValues(new Uint8Array(n));
export const randomB64u = (n = 16) => b64u(random(n));
const utf8 = (s) => te.encode(s);

/** Canonical JSON (1): keys sorted by UTF-16 code unit order, no whitespace, undefined keys omitted. */
export function canon(v) {
  if (v === null || typeof v !== 'object') { if (v === undefined) throw new Error('canon: undefined'); return JSON.stringify(v); }
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
}

export async function idOf(signPubB64u) { return b64u(new Uint8Array(await S().digest('SHA-256', unb64u(signPubB64u)))).slice(0, 22); }

/** Can this WebView hold console keys? -> {ok, missing} */
export async function support() {
  const missing = [];
  try { if (!globalThis.crypto?.subtle) throw new Error(); await S().generateKey(ECDSA, false, ['sign', 'verify']); await S().generateKey(ECDH, false, ['deriveBits']); } catch { missing.push('WebCrypto P-256'); }
  if (!globalThis.indexedDB) missing.push('IndexedDB');
  return { ok: !missing.length, missing };
}

/** A key set: {sign, box (CryptoKeyPairs), signPub, boxPub, id}. Devices: extractable false (never leaves WebCrypto). */
export async function newKeys({ extractable = false } = {}) {
  const sign = await S().generateKey(ECDSA, extractable, ['sign', 'verify']);
  const box = await S().generateKey(ECDH, extractable, ['deriveBits']);
  const signPub = b64u(new Uint8Array(await S().exportKey('raw', sign.publicKey)));
  const boxPub = b64u(new Uint8Array(await S().exportKey('raw', box.publicKey)));
  return { sign, box, signPub, boxPub, id: await idOf(signPub) };
}

const signPubKey = (b) => S().importKey('raw', unb64u(b), ECDSA, false, ['verify']);
const boxPubKey = (b) => S().importKey('raw', unb64u(b), ECDH, false, []);
export async function sign(keys, text) { return b64u(new Uint8Array(await S().sign(SIGN, keys.sign.privateKey, utf8(text)))); }
export async function verify(signPub, text, sig) { try { return await S().verify(SIGN, await signPubKey(signPub), unb64u(sig), utf8(text)); } catch { return false; } }

async function aesKey(privateKey, publicKey, n, kind, from, to) {
  const secret = await S().deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256);
  const ikm = await S().importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return S().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: unb64u(n), info: utf8(`leeway-console-v1/box\0${kind}\0${from}\0${to}`) }, ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const envText = (env) => { const { sig, ...rest } = env; return `leeway-console-v1/env\n${canon(rest)}`; };

/** Seal `body` as an envelope of `kind` from `me` ({id, sign}) to `to` ({id, boxPub}). */
export async function seal(me, to, kind, body, { seq, iat = Date.now(), exp = iat + CMD_TTL_MS, n = randomB64u(16) }) {
  const eph = await S().generateKey(ECDH, false, ['deriveBits']);
  const epk = b64u(new Uint8Array(await S().exportKey('raw', eph.publicKey)));
  const iv = randomB64u(12);
  const header = { t: T, v: V, kind, from: me.id, to: to.id, seq, iat, exp, n, epk, iv };
  const key = await aesKey(eph.privateKey, await boxPubKey(to.boxPub), n, kind, me.id, to.id);
  const ct = b64u(new Uint8Array(await S().encrypt({ name: 'AES-GCM', iv: unb64u(iv), additionalData: utf8(canon(header)) }, key, utf8(canon(body)))));
  const env = { ...header, ct };
  return { ...env, sig: await sign(me, envText(env)) };
}

/** Decrypt an envelope addressed to `me` ({id, box}); the caller has checked the signature (verifyEnv) first. */
export async function decrypt(me, env) {
  const { ct, sig, ...header } = env;
  const key = await aesKey(me.box.privateKey, await boxPubKey(env.epk), env.n, env.kind, env.from, env.to);
  let pt;
  try { pt = await S().decrypt({ name: 'AES-GCM', iv: unb64u(env.iv), additionalData: utf8(canon(header)) }, key, unb64u(ct)); } catch { throw new ConsoleError('decrypt', 'This message does not decrypt with this device key.'); }
  return JSON.parse(td.decode(pt));
}
export const verifyEnv = (signPub, env) => verify(signPub, envText(env), env.sig);

export class ConsoleError extends Error { constructor(code, message) { super(message); this.code = code; } }
const isEnv = (e) => e && typeof e === 'object' && e.t === T && e.v === V && typeof e.kind === 'string' && typeof e.sig === 'string' && typeof e.ct === 'string';

/**
 * The phone's checks on an envelope from Leeway (1.2, phone side). pairing = {machine: {id, signPub}, device: {id, box}};
 * lastStateSeq: the last state seq accepted. -> {kind, seq, body}; throws ConsoleError(code) with a reason for people.
 */
export const SKEW_MS = 120_000; // phone clocks drift; Leeway allows the same skew (wire.js SKEW_MS)
const keysChecked = new WeakMap(); // pairing.machine / pairing.device object -> the signPub its id was checked against
async function idMatches(o) {
  if (!o || typeof o.signPub !== 'string' || typeof o.id !== 'string') return false;
  if (keysChecked.get(o) === o.signPub) return true;
  let ok = false; try { ok = (await idOf(o.signPub)) === o.id; } catch { ok = false; }
  if (ok) keysChecked.set(o, o.signPub);
  return ok;
}
/** Hands-on review F9: a stored pairing whose ids are not the hashes of its keys (an edited keystore record) -> a reason. */
export async function recordProblem(rec) {
  if (!rec || typeof rec !== 'object' || !rec.machine || !rec.device) return 'not a pairing record';
  if (rec.machineId !== rec.machine.id) return 'the record\'s machine id is not its machine\'s';
  if (!(await idMatches(rec.machine))) return 'the machine id is not the hash of the stored machine key';
  if (!(await idMatches(rec.device))) return 'the device id is not the hash of the stored device key';
  return null;
}
export async function openFromMachine(pairing, env, { lastStateSeq = 0, now = Date.now() } = {}) {
  if (!isEnv(env) || !['state', 'result'].includes(env.kind)) throw new ConsoleError('shape', 'The relay handed over something that is not a Leeway message.');
  if (!(await idMatches(pairing.machine)) || !(await idMatches(pairing.device))) throw new ConsoleError('keystore', 'This pairing\'s stored keys do not match its ids (the record was changed). Forget it and pair again.');
  if (env.from !== pairing.machine.id || env.to !== pairing.device.id) throw new ConsoleError('route', 'A message for another device or from another machine was refused.');
  if (!(await verifyEnv(pairing.machine.signPub, env))) throw new ConsoleError('signature', 'A message without a valid signature of your Leeway was refused.');
  if (!Number.isSafeInteger(env.exp) || now > env.exp + SKEW_MS) throw new ConsoleError('expired', 'An expired message from your Leeway was refused.');
  if (env.kind === 'state' && env.seq < lastStateSeq) throw new ConsoleError('rollback', 'The relay served an older state than the one already shown. It was refused.');
  return { kind: env.kind, seq: env.seq, iat: env.iat, n: env.n, body: await decrypt(pairing.device, env) };
}

/* ---------------- pairing (2.2: string v2; exchange v3: commit, reveal, a code each way, confirm) ---------------- */
export const PAIR_PREFIX = 'lc2_';
/** The pairing STRING layout version (lc2_, byte 0x02). */
export const PAIR_V = 2;
/** The pairing EXCHANGE version: `pv` in every pairing body. A record paired before v3 is not used live. */
export const PAIR_PV = 3;
const PAIR_RE = /lc2_[A-Za-z0-9_-]{196}/; // 147 bytes: words pasted after it (spaces are dropped for wrapped lines) stay out
/** The pairing string -> {pair, machine: {id, signPub, boxPub}} or null. Takes the bare string or a t.me ?startapp= link. */
export async function parsePairing(text) {
  const s = String(text ?? '').trim().replace(/\s+/g, '');
  const m = PAIR_RE.exec(s);
  if (!m) return null;
  let raw; try { raw = unb64u(m[0].slice(4)); } catch { return null; }
  if (raw.length !== 147 || raw[0] !== PAIR_V || raw[17] !== 4 || raw[82] !== 4) return null;
  const signPub = b64u(raw.slice(17, 82)), boxPub = b64u(raw.slice(82, 147));
  return { pair: b64u(raw.slice(1, 17)), machine: { id: await idOf(signPub), signPub, boxPub } };
}
/** True when the text holds a pairing string of the old v1 protocol (an older leeway-mcp): the screen says to update. */
export const isOldPairing = (text) => /lc1_[A-Za-z0-9_-]{218}/.test(String(text ?? '').replace(/\s+/g, ''));
/** Machine side (tests, demo): the pairing string for these keys. */
export function pairingString({ pair, machine }) {
  const out = new Uint8Array(147); out[0] = PAIR_V; out.set(unb64u(pair), 1); out.set(unb64u(machine.signPub), 17); out.set(unb64u(machine.boxPub), 82);
  return PAIR_PREFIX + b64u(out);
}
/**
 * The key fingerprint in the terminal's format (wire.js fingerprint: the first 8 bytes of SHA-256(raw public key), hex,
 * colon-separated): `leeway-mcp console pair` prints the machine's, so the owner can compare it with what the phone shows.
 */
export async function fingerprintOf(signPubB64u) {
  const h = new Uint8Array(await S().digest('SHA-256', unb64u(signPubB64u)));
  return [...h.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
}
/** The phone's PIN secret (exchange v3): a 256-bit HMAC key, non-extractable, kept with the pairing in the keystore. */
export const newPinSecret = () => S().generateKey({ name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
const cat = (...xs) => { const o = new Uint8Array(xs.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of xs) { o.set(x, i); i += x.length; } return o; };
/**
 * pinKey = HMAC-SHA-256(pinSecret, "leeway-console-pin-v3\0" + device id + "\0" || PBKDF2-SHA-256(PIN, "leeway-console-pin\0"
 * + device id, 600 000)). Without the phone's pinSecret nobody can test a PIN against it (2^256, not 10^6 PBKDF2 runs).
 */
export async function pinKeyOf(pin, deviceId, pinSecret) {
  if (!pinSecret || typeof pinSecret !== 'object') throw new ConsoleError('pin', 'This pairing has no PIN secret (paired before pairing v3): pair again.');
  const k = await S().importKey('raw', utf8(String(pin).normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const stretched = new Uint8Array(await S().deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: utf8(`leeway-console-pin\0${deviceId}`), iterations: PBKDF2_ITER }, k, 256));
  return new Uint8Array(await S().sign('HMAC', pinSecret, cat(utf8(`leeway-console-pin-v3\0${deviceId}\0`), stretched)));
}
export const validPin = (pin) => new RegExp(`^\\d{${PIN_MIN},${PIN_MAX}}$`).test(String(pin));
// the label Leeway accepts (link.js LABEL_RE: letters, digits, spaces, ._'()-, 1-40). It is part of the commitment: Leeway
// refuses a commitment whose label it would not accept
export const LABEL_RE = /^[\p{L}\p{N} ._'()-]{1,40}$/u;
export const cleanLabel = (s) => String(s ?? '').normalize('NFC').replace(/[\u2018\u2019]/g, "'").replace(/[^\p{L}\p{N} ._'()-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40).trim() || 'Phone';

const sha256 = async (text) => new Uint8Array(await S().digest('SHA-256', utf8(text)));
const devView = (d) => ({ id: d.id, signPub: d.signPub, boxPub: d.boxPub, label: d.label });
/** The commitment to (pair, device keys, label, nd). */
export async function pairCommit({ pair, device, nd }) { return b64u(await sha256(`leeway-console-pair-v3/commit\0${canon({ pair, device: devView(device), nd })}`)); }
/** The transcript both codes and the confirmation are computed over, as this side saw it. */
export const pairTranscript = ({ pair, machine }, device, { commit, nm, nd }) => canon({ pair, machine: { id: machine.id, signPub: machine.signPub, boxPub: machine.boxPub }, device: devView(device), commit, nm, nd });
const codeOf = async (which, t) => { const h = await sha256(`leeway-console-pair-v3/${which}\0${t}`); const s = [...h.slice(0, 10)].map((b) => CODE_ALPHABET[b % 32]).join(''); return `${s.slice(0, 5)}-${s.slice(5)}`; };
/** What the owner typed, compared: case, spaces and dashes do not count. */
export const normCode = (c) => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/**
 * Device side, step 1: the pair-commit envelope (seq 1) for /pair/claim. -> {env, pending}; keep `pending` in memory
 * only (it holds nd until the reveal). Nothing secret is in either: the PIN is chosen after both codes matched.
 */
export async function makeCommit(device, parsed, { label }) {
  const lbl = cleanLabel(label);
  const nd = randomB64u(32);
  const dv = { id: device.id, signPub: device.signPub, boxPub: device.boxPub, label: lbl };
  const commit = await pairCommit({ pair: parsed.pair, device: dv, nd });
  const iat = Date.now();
  const env = await seal(device, parsed.machine, 'pair-commit', { pv: PAIR_PV, pair: parsed.pair, signPub: device.signPub, boxPub: device.boxPub, label: lbl, commit }, { seq: 1, iat, exp: iat + CMD_TTL_MS });
  return { env, pending: { nd, commit, label: lbl, nm: null } };
}
/**
 * Device side, step 2: the machine's nonce. Signed by the machine key from the pairing string, addressed to this device,
 * and for OUR commitment; anything else throws (the screen keeps waiting). -> nm
 */
export async function openNonce(parsed, device, env, pending) {
  if (!isEnv(env) || env.kind !== 'pair-nonce') throw new ConsoleError('shape', 'not a pairing nonce');
  if (env.from !== parsed.machine.id || env.to !== device.id) throw new ConsoleError('route', 'A pairing message for another device or from another machine was refused.');
  if (!(await verifyEnv(parsed.machine.signPub, env))) throw new ConsoleError('signature', 'A pairing message without a valid signature of your Leeway was refused.');
  const body = await decrypt(device, env);
  if (!body || body.pv !== PAIR_PV || body.pair !== parsed.pair || body.commit !== pending.commit || typeof body.nm !== 'string' || unb64u(body.nm).length !== 32) throw new ConsoleError('pair', 'A pairing nonce for another commitment (or from an older leeway-mcp) was refused.');
  return body.nm;
}
/** Device side, step 3 (only after openNonce): the pair-reveal envelope (seq 2, no secret) and the code to show. */
export async function makeReveal(device, parsed, pending, nm) {
  if (typeof nm !== 'string' || !nm) throw new ConsoleError('pair', 'No pairing nonce from your Leeway yet: nothing is revealed before it.');
  const iat = Date.now();
  const env = await seal(device, parsed.machine, 'pair-reveal', { pv: PAIR_PV, pair: parsed.pair, commit: pending.commit, nd: pending.nd }, { seq: 2, iat, exp: iat + CMD_TTL_MS });
  pending.nm = nm;
  const code = await confirmationCode(parsed, { id: device.id, signPub: device.signPub, boxPub: device.boxPub, label: pending.label }, { commit: pending.commit, nm, nd: pending.nd });
  return { env, code };
}
/** 2.2 step 4: the phone's code, XXXXX-XXXXX over both sides' keys as this side saw them and both nonces. */
export const confirmationCode = (parsed, device, nonces) => codeOf('code', pairTranscript(parsed, device, nonces));
/** 2.2 step 5: the code the owner's terminal shows once it accepted the phone's code (code2). */
export const terminalCode = (parsed, device, nonces) => codeOf('code2', pairTranscript(parsed, device, nonces));
/** The HMAC that says "the owner typed code2 into this phone" over the transcript (step 6). */
export async function confirmTag(code2, transcript) {
  const k = await S().importKey('raw', utf8(normCode(code2)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(new Uint8Array(await S().sign('HMAC', k, utf8(`leeway-console-pair-v3/confirm\0${transcript}`))));
}
const pendingDevice = (device, pending) => ({ id: device.id, signPub: device.signPub, boxPub: device.boxPub, label: pending.label });
/** Step 5 on the phone: is `typed` the terminal's code2 for this pairing? */
export async function terminalCodeOk(device, parsed, pending, typed) {
  if (!pending?.nm) return false;
  const want = normCode(await terminalCode(parsed, pendingDevice(device, pending), pending));
  const got = normCode(typed);
  return got.length === want.length && got === want;
}
/**
 * Device side, step 6 (only after the owner typed the terminal's code2 and it matched): the pair-confirm envelope (seq 3)
 * with the confirmation and the PIN key. -> {env, n}. Throws ConsoleError 'code2' for a code that is not the terminal's.
 */
export async function makeConfirm(device, parsed, pending, { code2, pin, pinSecret }) {
  if (!(await terminalCodeOk(device, parsed, pending, code2))) throw new ConsoleError('code2', 'That is not the code your terminal shows for this pairing.');
  if (!validPin(pin)) throw new ConsoleError('pin', `The PIN is ${PIN_MIN} to ${PIN_MAX} digits.`);
  const t = pairTranscript(parsed, pendingDevice(device, pending), pending);
  const body = { pv: PAIR_PV, pair: parsed.pair, commit: pending.commit, confirm: await confirmTag(code2, t), pinKey: b64u(await pinKeyOf(pin, device.id, pinSecret)) };
  const iat = Date.now(), n = randomB64u(16);
  return { env: await seal(device, parsed.machine, 'pair-confirm', body, { seq: 3, iat, exp: iat + CMD_TTL_MS, n }), n };
}

/*
 * The clock offset to Leeway (hands-on review F5). Commands carry iat on Leeway's clock (local time + offset), so a phone
 * whose clock is minutes off does not get every decision refused as expired. Two kinds of sample, both signed by Leeway:
 *  - a result that answers a command of this phone: Leeway's iat on it minus the middle of the round trip (error at most
 *    half the round trip; a relay can only delay it, which this bounds). Only round trips under 30 s count.
 *  - a state, only when it is newer (seq) than every state sampled before and came while the relay saw Leeway online:
 *    generated_at minus its arrival. A held-back or replayed state is not newer, and one stale state among fresh ones is
 *    outvoted: the estimate is the median of the last 5, used only once 3 agree.
 * Round-trip samples win when there are any. The offset is bounded to 7 days. A STOP is honoured by Leeway with an iat up to
 * 7 days off its clock, so a wrong offset can never get a STOP refused; the screen resends one answered "expired" on the
 * phone's own clock.
 */
const CLOCK_MAX = 7 * 86_400_000, RTT_MAX = 30_000, KEEP = 5;
export const newClock = () => ({ rtt: [], st: [], lastSeq: 0 });
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
/** A state sample: {generatedAt, arrivedAt, seq, online}. -> the clock (changed in place). */
export function noteStateClock(clock, { generatedAt, arrivedAt = Date.now(), seq, online }) {
  const c = clock ?? newClock();
  const g = Number(generatedAt);
  if (online !== true || !Number.isSafeInteger(g) || g <= 0 || !Number.isSafeInteger(seq) || seq <= c.lastSeq) return c;
  const o = g - arrivedAt;
  if (Math.abs(o) > CLOCK_MAX) return c;
  c.lastSeq = seq;
  c.st = [...c.st, o].slice(-KEEP);
  return c;
}
/** A round-trip sample: Leeway's iat on the result, and when this phone sent the command and got the answer. */
export function noteRttClock(clock, { machineAt, sentAt, arrivedAt = Date.now() }) {
  const c = clock ?? newClock();
  const m = Number(machineAt), rtt = arrivedAt - sentAt;
  if (!Number.isSafeInteger(m) || !(rtt >= 0 && rtt <= RTT_MAX)) return c;
  const o = m - (sentAt + rtt / 2);
  if (Math.abs(o) > CLOCK_MAX) return c;
  c.rtt = [...c.rtt, o].slice(-KEEP);
  return c;
}
/** The offset to add to local time for Leeway's clock (0 until there is a trustworthy estimate). */
export function clockOffset(clock) {
  if (!clock) return 0;
  if (clock.rtt?.length) return Math.round(median(clock.rtt));
  if ((clock.st?.length ?? 0) >= 3) {
    const m = median(clock.st);
    // at least 3 of the last samples within a minute of the median
    if (clock.st.filter((x) => Math.abs(x - m) <= 60_000).length >= 3) return Math.round(m);
  }
  return 0;
}

/* ---------------- commands (4.2, 5) ---------------- */
async function pinTag(pinKey, payload) {
  const k = await S().importKey('raw', pinKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(new Uint8Array(await S().sign('HMAC', k, utf8(`leeway-console-v1/pin\n${canon(payload)}`))));
}
/**
 * Device side: the decision envelope. a = the pending item of the state (id, params_hash, c); useMin = state.console.use_min.
 * pin is asked fresh for every approve and never kept.
 */
export async function makeDecision(pairing, { a, decision, pin = null, useMin = 15, seq, iat = Date.now() }) {
  if (decision !== 'approve' && decision !== 'deny') throw new ConsoleError('decision', 'approve or deny');
  const n = randomB64u(16), exp = iat + CMD_TTL_MS;
  const d = { t: 'leeway-console-decision', v: 1, machine: pairing.machine.id, dev: pairing.device.id, approval: String(a.id), decision, paramsHash: String(a.params_hash ?? ''), c: String(a.c ?? ''), n, iat, exp };
  if (decision === 'approve') d.useBy = new Date(iat + useMin * 60_000).toISOString();
  const body = { d, s: await sign(pairing.device, `leeway-console-v1/decision\n${canon(d)}`) };
  if (decision === 'approve') {
    if (!validPin(pin)) throw new ConsoleError('pin', 'Enter your device PIN to approve.');
    body.pin = await pinTag(await pinKeyOf(pin, pairing.device.id, pairing.device.pinSecret ?? pairing.pinSecret), d);
  }
  return { env: await seal(pairing.device, pairing.machine, 'decision', body, { seq, iat, exp, n }), n };
}
export async function makeStop(pairing, { reason = '', seq, iat = Date.now() }) {
  const n = randomB64u(16), exp = iat + CMD_TTL_MS;
  const d = { t: 'leeway-console-stop', v: 1, machine: pairing.machine.id, dev: pairing.device.id, n, iat, exp };
  const r = String(reason).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
  if (r) d.reason = r;
  return { env: await seal(pairing.device, pairing.machine, 'stop', { d, s: await sign(pairing.device, `leeway-console-v1/stop\n${canon(d)}`) }, { seq, iat, exp, n }), n };
}

/** A ping (no PIN, changes nothing): Leeway answers result {kind: ping, ok, message: pong}. Tests the whole path. */
export async function makePing(pairing, { seq, iat = Date.now() }) {
  const n = randomB64u(16);
  return { env: await seal(pairing.device, pairing.machine, 'ping', { t: 'leeway-console-ping', v: 1 }, { seq, iat, exp: iat + CMD_TTL_MS, n }), n };
}

/* ---------------- machine side (demo + tests only; the real one is leeway-mcp's wire.js) ---------------- */
/** Open a phone's envelope: signature first (the commitment is the exception, 2.3). devices: id -> {signPub, pinKey}. */
export async function machineOpen(machine, env, { devices = new Map(), pair = null } = {}) {
  if (!isEnv(env) || env.to !== machine.id) throw new ConsoleError('shape', 'not for this machine');
  if (env.kind === 'pair-commit') {
    const body = await decrypt(machine, env);
    if (body?.pv !== PAIR_PV || (await idOf(body.signPub)) !== env.from || body.pair !== pair || !(await verifyEnv(body.signPub, env))) throw new ConsoleError('hello', 'bad commitment');
    return { kind: env.kind, body };
  }
  if (env.kind === 'pair-reveal' || env.kind === 'pair-confirm') {
    const c = devices.get(env.from); // the committed device: {id, signPub, boxPub, label, commit}
    if (!c || !(await verifyEnv(c.signPub, env))) throw new ConsoleError('hello', 'not the committed device');
    const body = await decrypt(machine, env);
    if (body?.pv !== PAIR_PV || body.pair !== pair || body.commit !== c.commit) throw new ConsoleError('hello', 'not for this pairing');
    if (env.kind === 'pair-reveal' && ('pinKey' in body || (await pairCommit({ pair, device: c, nd: body.nd })) !== c.commit)) throw new ConsoleError('hello', 'the reveal does not open the commitment');
    if (env.kind === 'pair-confirm' && (typeof body.confirm !== 'string' || typeof body.pinKey !== 'string')) throw new ConsoleError('hello', 'a malformed confirmation');
    return { kind: env.kind, body };
  }
  const dev = devices.get(env.from);
  if (!dev) throw new ConsoleError('unknown-device', 'unknown device');
  if (!(await verifyEnv(dev.signPub, env))) throw new ConsoleError('bad-signature', 'bad signature');
  return { kind: env.kind, body: await decrypt(machine, env), dev };
}
/** Machine side: check a decision body as 4.3 does (signature and PIN; the request checks are the caller's). */
export async function machineCheckDecision(dev, env, body) {
  const d = body?.d;
  if (!d || d.dev !== env.from || d.n !== env.n || d.iat !== env.iat || d.exp !== env.exp) return 'bad-signature';
  if (!(await verify(dev.signPub, `leeway-console-v1/decision\n${canon(d)}`, body.s))) return 'bad-signature';
  if (d.decision === 'approve') { const want = await pinTag(unb64u(dev.pinKey), d); if (want !== body.pin) return 'pin'; }
  return 'ok';
}
export async function machineCheckStop(dev, env, body) {
  const d = body?.d;
  if (!d || d.dev !== env.from || d.n !== env.n) return 'bad-signature';
  return (await verify(dev.signPub, `leeway-console-v1/stop\n${canon(d)}`, body.s)) ? 'ok' : 'bad-signature';
}
