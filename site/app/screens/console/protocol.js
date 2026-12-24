// Owner Console wire protocol v1 with pairing v2, the phone's half (plus the machine-side helpers the demo and the tests use).
// Isomorphic: WebCrypto only (globalThis.crypto.subtle), so the Mini App and Node 20+ run this same file.
// Authority: owner-console/PROTOCOL.md v1 (console-core) and its reference server/src/ownerconsole/wire.js; where this
// file and those disagree, they win. Section numbers below are PROTOCOL.md's.
//
// 1    ECDSA P-256 / SHA-256 signatures (IEEE P1363, 64 bytes), ECDH P-256 (32-byte x), HKDF-SHA-256, AES-256-GCM,
//      PBKDF2-SHA-256 310 000; public keys raw uncompressed (65 bytes); base64url without padding; ids =
//      b64u(SHA-256(raw signing public)).slice(0, 22); canonical JSON (sorted keys, no whitespace).
// 1.1  envelope {t, v, kind, from, to, seq, iat, exp, n, epk, iv, ct, sig}; key = HKDF(ECDH(eph, receiver box),
//      salt = bytes(n), info = "leeway-console-v1/box\0<kind>\0<from>\0<to>"); AAD = canon(header);
//      sig = ECDSA("leeway-console-v1/env\n" + canon(envelope without sig)). Verify before decrypt.
// 2.2  pairing v2 (2026-12-24, red team RT-C9): pairing string lc2_<b64u(0x02 | pair 16 | machine sign pub 65 |
//      machine box pub 65)>, no secret (Telegram and the relay may see all of it). Commit, then reveal:
//      1 pair-commit {pv 2, pair, signPub, boxPub, label, commit}, commit = b64u(SHA-256("leeway-console-pair-v2/commit\0"
//        + canon({pair, device: {id, signPub, boxPub, label}, nd}))), nd = 32 random bytes, sent with the claim;
//      2 pair-nonce {pv 2, pair, commit, nm} from the machine (signed with the key from the pairing string, for OUR commit);
//      3 pair-reveal {pv 2, pair, commit, nd, pinKey}, sent only after 2; pinKey = PBKDF2(PIN, "leeway-console-pin\0" + id);
//      code = base32*(SHA-256("leeway-console-pair-v2/code\0" + canon({pair, machine, device, commit, nm, nd})))[0..10].
// 4.2  decision payload + "leeway-console-v1/decision\n" signature + PIN tag "leeway-console-v1/pin\n" (approve only).
// 5    stop payload + "leeway-console-v1/stop\n" signature, no PIN.
// All text inside a state was written by an agent or a merchant: the UI renders it with textContent only.

export const T = 'leeway-console';
export const V = 1;
export const PBKDF2_ITER = 310_000;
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
export async function openFromMachine(pairing, env, { lastStateSeq = 0, now = Date.now() } = {}) {
  if (!isEnv(env) || !['state', 'result'].includes(env.kind)) throw new ConsoleError('shape', 'The relay handed over something that is not a Leeway message.');
  if (env.from !== pairing.machine.id || env.to !== pairing.device.id) throw new ConsoleError('route', 'A message for another device or from another machine was refused.');
  if (!(await verifyEnv(pairing.machine.signPub, env))) throw new ConsoleError('signature', 'A message without a valid signature of your Leeway was refused.');
  if (!Number.isSafeInteger(env.exp) || now > env.exp + SKEW_MS) throw new ConsoleError('expired', 'An expired message from your Leeway was refused.');
  if (env.kind === 'state' && env.seq < lastStateSeq) throw new ConsoleError('rollback', 'The relay served an older state than the one already shown. It was refused.');
  return { kind: env.kind, seq: env.seq, body: await decrypt(pairing.device, env) };
}

/* ---------------- pairing (2.2, pairing v2: commit, then reveal) ---------------- */
export const PAIR_PREFIX = 'lc2_';
export const PAIR_V = 2;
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
export async function pinKeyOf(pin, deviceId) {
  const k = await S().importKey('raw', utf8(String(pin).normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await S().deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: utf8(`leeway-console-pin\0${deviceId}`), iterations: PBKDF2_ITER }, k, 256));
}
export const validPin = (pin) => new RegExp(`^\\d{${PIN_MIN},${PIN_MAX}}$`).test(String(pin));
// the label Leeway accepts (link.js LABEL_RE: letters, digits, spaces, ._'()-, 1-40). It is part of the commitment: Leeway
// refuses a commitment whose label it would not accept
export const LABEL_RE = /^[\p{L}\p{N} ._'()-]{1,40}$/u;
export const cleanLabel = (s) => String(s ?? '').normalize('NFC').replace(/[\u2018\u2019]/g, "'").replace(/[^\p{L}\p{N} ._'()-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40).trim() || 'Phone';

const sha256 = async (text) => new Uint8Array(await S().digest('SHA-256', utf8(text)));
const devView = (d) => ({ id: d.id, signPub: d.signPub, boxPub: d.boxPub, label: d.label });
/** The commitment to (pair, device keys, label, nd). */
export async function pairCommit({ pair, device, nd }) { return b64u(await sha256(`leeway-console-pair-v2/commit\0${canon({ pair, device: devView(device), nd })}`)); }

/**
 * Device side, step 1: the pair-commit envelope (seq 1) for /pair/claim. -> {env, pending}; keep `pending` in memory
 * only (it holds nd and the PIN key until the reveal; the PIN itself is not kept).
 */
export async function makeCommit(device, parsed, { label, pin }) {
  if (!validPin(pin)) throw new ConsoleError('pin', `The PIN is ${PIN_MIN} to ${PIN_MAX} digits.`);
  const lbl = cleanLabel(label);
  const nd = randomB64u(32);
  const dv = { id: device.id, signPub: device.signPub, boxPub: device.boxPub, label: lbl };
  const commit = await pairCommit({ pair: parsed.pair, device: dv, nd });
  const iat = Date.now();
  const env = await seal(device, parsed.machine, 'pair-commit', { pv: PAIR_V, pair: parsed.pair, signPub: device.signPub, boxPub: device.boxPub, label: lbl, commit }, { seq: 1, iat, exp: iat + CMD_TTL_MS });
  return { env, pending: { nd, commit, label: lbl, pinKey: b64u(await pinKeyOf(pin, device.id)) } };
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
  if (!body || body.pv !== PAIR_V || body.pair !== parsed.pair || body.commit !== pending.commit || typeof body.nm !== 'string' || unb64u(body.nm).length !== 32) throw new ConsoleError('pair', 'A pairing nonce for another commitment was refused.');
  return body.nm;
}
/** Device side, step 3 (only after openNonce): the pair-reveal envelope (seq 2) and the code to show. */
export async function makeReveal(device, parsed, pending, nm) {
  if (typeof nm !== 'string' || !nm) throw new ConsoleError('pair', 'No pairing nonce from your Leeway yet: nothing is revealed before it.');
  const iat = Date.now();
  const env = await seal(device, parsed.machine, 'pair-reveal', { pv: PAIR_V, pair: parsed.pair, commit: pending.commit, nd: pending.nd, pinKey: pending.pinKey }, { seq: 2, iat, exp: iat + CMD_TTL_MS });
  const code = await confirmationCode(parsed, { id: device.id, signPub: device.signPub, boxPub: device.boxPub, label: pending.label }, { commit: pending.commit, nm, nd: pending.nd });
  return { env, code };
}
/** 2.2: XXXXX-XXXXX over both sides' keys as this side saw them and both nonces. */
export async function confirmationCode({ pair, machine }, device, { commit, nm, nd }) {
  const h = await sha256(`leeway-console-pair-v2/code\0${canon({ pair, machine: { id: machine.id, signPub: machine.signPub, boxPub: machine.boxPub }, device: devView(device), commit, nm, nd })}`);
  const s = [...h.slice(0, 10)].map((b) => CODE_ALPHABET[b % 32]).join('');
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

/**
 * The clock offset to Leeway (red team UI note): Leeway signs `generated_at` into every state; on a state that came while
 * the relay saw Leeway online, generated_at - (local time it arrived) is the offset minus a delay of a few seconds. The
 * largest such value is the best estimate (a delay only makes it smaller; a replayed old state cannot raise it, and the
 * relay cannot forge generated_at). Commands then use local time + offset for iat, so a phone whose clock is minutes off
 * does not get every STOP refused as expired. -> the new estimate (null: none yet)
 */
export function noteClock(prev, generatedAt, arrivedAt = Date.now()) {
  const g = Number(generatedAt);
  if (!Number.isSafeInteger(g) || g <= 0) return prev ?? null;
  const o = g - arrivedAt;
  if (Math.abs(o) > 7 * 86_400_000) return prev ?? null;
  return prev == null ? o : Math.max(prev, o);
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
    body.pin = await pinTag(await pinKeyOf(pin, pairing.device.id), d);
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
    if (body?.pv !== PAIR_V || (await idOf(body.signPub)) !== env.from || body.pair !== pair || !(await verifyEnv(body.signPub, env))) throw new ConsoleError('hello', 'bad commitment');
    return { kind: env.kind, body };
  }
  if (env.kind === 'pair-reveal') {
    const c = devices.get(env.from); // the committed device: {id, signPub, boxPub, label, commit}
    if (!c || !(await verifyEnv(c.signPub, env))) throw new ConsoleError('hello', 'not the committed device');
    const body = await decrypt(machine, env);
    if (body?.pv !== PAIR_V || body.pair !== pair || body.commit !== c.commit || (await pairCommit({ pair, device: c, nd: body.nd })) !== c.commit) throw new ConsoleError('hello', 'the reveal does not open the commitment');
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
