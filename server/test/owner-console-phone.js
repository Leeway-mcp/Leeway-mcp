// A simulated Owner Console phone for the tests, written ONLY with WebCrypto (globalThis.crypto.subtle), TextEncoder,
// btoa/atob: the same calls a Telegram Mini App makes. It is the reference client for the protocol (Owner Console
// PROTOCOL v1): the Mini App can port it line by line. No node:crypto, no Buffer.
const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder(), dec = new TextDecoder();

export const b64u = (bytes) => { let s = ''; const b = new Uint8Array(bytes); for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
export const unb64u = (s) => { const t = String(s).replace(/-/g, '+').replace(/_/g, '/'); const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4)); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
export const rand = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
export function canon(v) {
  if (v === null) return 'null';
  if (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'number') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
}
const cat = (...xs) => { const n = xs.reduce((a, x) => a + x.length, 0); const o = new Uint8Array(n); let i = 0; for (const x of xs) { o.set(x, i); i += x.length; } return o; };
const sha256 = async (b) => new Uint8Array(await subtle.digest('SHA-256', b));
export const idOf = async (rawPub) => b64u(await sha256(rawPub)).slice(0, 22);
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' }, ECDH = { name: 'ECDH', namedCurve: 'P-256' }, SIG = { name: 'ECDSA', hash: 'SHA-256' };
const domain = (d, v) => enc.encode(`leeway-console-v1/${d}\n${canon(v)}`);

/** Parses a pairing string (lc1_...). */
export async function parsePairing(s) {
  if (!s.startsWith('lc1_')) throw new Error('not a pairing string');
  const b = unb64u(s.slice(4));
  if (b.length !== 163 || b[0] !== 1) throw new Error('bad pairing string');
  const signPub = b.slice(33, 98), boxPub = b.slice(98, 163);
  return { pair: b64u(b.slice(1, 17)), secret: b.slice(17, 33), signPubRaw: signPub, boxPubRaw: boxPub, signPub: b64u(signPub), boxPub: b64u(boxPub), machine: await idOf(signPub) };
}

export class Phone {
  /** Creates the device keys (non-extractable private keys, as the Mini App keeps them in IndexedDB). */
  static async create({ label = 'phone', pin = '246810' } = {}) {
    const p = new Phone();
    p.sign = await subtle.generateKey(ECDSA, false, ['sign', 'verify']);
    p.box = await subtle.generateKey(ECDH, false, ['deriveBits']);
    p.signPubRaw = new Uint8Array(await subtle.exportKey('raw', p.sign.publicKey));
    p.boxPubRaw = new Uint8Array(await subtle.exportKey('raw', p.box.publicKey));
    p.signPub = b64u(p.signPubRaw); p.boxPub = b64u(p.boxPubRaw);
    p.id = await idOf(p.signPubRaw);
    p.label = label; p.pin = pin; p.seq = 0; p.lastStateSeq = 0;
    return p;
  }
  async pinKey(pin = this.pin) {
    const k = await subtle.importKey('raw', enc.encode(String(pin).normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
    return new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(`leeway-console-pin\0${this.id}`), iterations: 310_000 }, k, 256));
  }
  async pinTag(payload, pin = this.pin) {
    const k = await subtle.importKey('raw', await this.pinKey(pin), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return b64u(await subtle.sign('HMAC', k, domain('pin', payload)));
  }
  async signDomain(d, v, key = this.sign.privateKey) { return b64u(await subtle.sign(SIG, key, domain(d, v))); }
  /** Takes a pairing string: remembers the machine keys. */
  async takePairing(s) {
    this.m = await parsePairing(s);
    this.mSign = await subtle.importKey('raw', this.m.signPubRaw, ECDSA, true, ['verify']);
    this.mBox = await subtle.importKey('raw', this.m.boxPubRaw, ECDH, true, []);
    return this.m;
  }
  /** The confirmation code this phone shows. */
  async code() {
    const k = await subtle.importKey('raw', this.m.secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const h = new Uint8Array(await subtle.sign('HMAC', k, enc.encode(`leeway-console-pair-v1\0${canon({ pair: this.m.pair, machine: { id: this.m.machine, signPub: this.m.signPub, boxPub: this.m.boxPub }, device: { id: this.id, signPub: this.signPub, boxPub: this.boxPub, label: this.label } })}`)));
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const s = [...h.slice(0, 10)].map((x) => A[x % 32]).join('');
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  }
  /** Seals an envelope to the machine. `opts`: { now, ttlMs, n, signKey } (tests forge with them). */
  async seal(kind, body, { now = Date.now(), ttlMs = 300_000, n = b64u(rand(16)), signKey = this.sign.privateKey, from = this.id, to = this.m.machine } = {}) {
    const eph = await subtle.generateKey(ECDH, false, ['deriveBits']);
    const head = { t: 'leeway-console', v: 1, kind, from, to, seq: ++this.seq, iat: now, exp: now + ttlMs, n, epk: b64u(new Uint8Array(await subtle.exportKey('raw', eph.publicKey))), iv: b64u(rand(12)) };
    const secret = await subtle.deriveBits({ name: 'ECDH', public: this.mBox }, eph.privateKey, 256);
    const hk = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
    const key = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: unb64u(n), info: enc.encode(`leeway-console-v1/box\0${kind}\0${from}\0${to}`) }, hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: unb64u(head.iv), additionalData: enc.encode(canon(head)) }, key, enc.encode(JSON.stringify(body))));
    const env = { ...head, ct: b64u(ct) };
    return { ...env, sig: await this.signDomain('env', env, signKey) };
  }
  async hello(opts = {}) { return this.seal('pair-hello', { pair: this.m.pair, signPub: this.signPub, boxPub: this.boxPub, label: this.label, pinKey: b64u(await this.pinKey()) }, opts); }
  /** An approve or deny of pending item `item` (from a state), PIN tag included for an approve. */
  async decision(item, decision, { pin = this.pin, useMin = 15, now = Date.now(), ...opts } = {}) {
    const n = opts.n ?? b64u(rand(16)), ttlMs = opts.ttlMs ?? 300_000;
    const d = { t: 'leeway-console-decision', v: 1, machine: this.m.machine, dev: this.id, approval: item.id, decision, paramsHash: item.params_hash, c: item.c, ...(decision === 'approve' && { useBy: new Date(now + useMin * 60_000).toISOString() }), n, iat: now, exp: now + ttlMs };
    const body = { d, s: await this.signDomain('decision', d, opts.signKey), ...(decision === 'approve' && pin != null && { pin: await this.pinTag(d, pin) }) };
    return this.seal('decision', body, { ...opts, n, now, ttlMs });
  }
  async stop(reason = '', { now = Date.now(), ...opts } = {}) {
    const n = opts.n ?? b64u(rand(16)), ttlMs = opts.ttlMs ?? 300_000;
    const d = { t: 'leeway-console-stop', v: 1, machine: this.m.machine, dev: this.id, ...(reason && { reason }), n, iat: now, exp: now + ttlMs };
    return this.seal('stop', { d, s: await this.signDomain('stop', d, opts.signKey) }, { ...opts, n, now, ttlMs });
  }
  /** Verifies and opens an envelope from the machine (state or result). Throws on anything the phone must refuse. */
  async open(env, { now = Date.now() } = {}) {
    if (env.t !== 'leeway-console' || env.v !== 1 || !['state', 'result'].includes(env.kind)) throw new Error('not for the phone');
    if (env.from !== this.m.machine || env.to !== this.id) throw new Error('wrong machine or device');
    const { sig, ...rest } = env;
    if (!(await subtle.verify(SIG, this.mSign, unb64u(sig), domain('env', rest)))) throw new Error('bad machine signature');
    if (!(now <= env.exp)) throw new Error('expired');
    if (env.kind === 'state') { if (env.seq < this.lastStateSeq) throw new Error('older state (rollback)'); this.lastStateSeq = env.seq; }
    const epk = await subtle.importKey('raw', unb64u(env.epk), ECDH, true, []);
    const secret = await subtle.deriveBits({ name: 'ECDH', public: epk }, this.box.privateKey, 256);
    const hk = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
    const key = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: unb64u(env.n), info: enc.encode(`leeway-console-v1/box\0${env.kind}\0${env.from}\0${env.to}`) }, hk, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const head = Object.fromEntries(['t', 'v', 'kind', 'from', 'to', 'seq', 'iat', 'exp', 'n', 'epk', 'iv'].map((k) => [k, env[k]]));
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: unb64u(env.iv), additionalData: enc.encode(canon(head)) }, key, unb64u(env.ct));
    return JSON.parse(dec.decode(pt));
  }
}
