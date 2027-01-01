// A simulated Owner Console phone for the tests, written ONLY with WebCrypto (globalThis.crypto.subtle), TextEncoder,
// btoa/atob: the same calls a Telegram Mini App makes. It is the reference client for the protocol (Owner Console
// PROTOCOL v1, pairing string v2, exchange v3: commit, reveal, a code each way, then confirm): the Mini App can port it
// line by line. No node:crypto, no Buffer.
// Node 18 has no global crypto (a browser, a Mini App and Node 19+ do): the same WebCrypto object from node:crypto
const webcrypto = globalThis.crypto ?? (await import('node:crypto')).webcrypto;
const subtle = webcrypto.subtle;
const enc = new TextEncoder(), dec = new TextDecoder();

export const b64u = (bytes) => { let s = ''; const b = new Uint8Array(bytes); for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
export const unb64u = (s) => { const t = String(s).replace(/-/g, '+').replace(/_/g, '/'); const bin = atob(t + '='.repeat((4 - (t.length % 4)) % 4)); const out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
export const rand = (n) => webcrypto.getRandomValues(new Uint8Array(n));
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

/** Parses a pairing string (lc2_...: version 2, pair id and the machine's public keys, no secret). */
export async function parsePairing(s) {
  if (!s.startsWith('lc2_')) throw new Error('not a v2 pairing string');
  const b = unb64u(s.slice(4));
  if (b.length !== 147 || b[0] !== 2) throw new Error('bad pairing string');
  const signPub = b.slice(17, 82), boxPub = b.slice(82, 147);
  return { pair: b64u(b.slice(1, 17)), signPubRaw: signPub, boxPubRaw: boxPub, signPub: b64u(signPub), boxPub: b64u(boxPub), machine: await idOf(signPub) };
}
const A32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const devView = (p) => ({ id: p.id, signPub: p.signPub, boxPub: p.boxPub, label: p.label });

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
    // the PIN secret (exchange v3, hands-on review F1): a non-extractable HMAC key that never leaves the phone; the PIN key
    // the machine stores is keyed by it, so nobody holding that PIN key can test PIN guesses offline
    p.pinSecret = await subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
    p.pinKeys = new Map();
    return p;
  }
  /** pinKey = HMAC(pinSecret, "leeway-console-pin-v3\0" + id + "\0" || PBKDF2-SHA-256(PIN, "leeway-console-pin\0" + id, 600000)). */
  async pinKey(pin = this.pin) {
    const key = String(pin);
    if (this.pinKeys.has(key)) return this.pinKeys.get(key); // tests only: one PBKDF2 run per PIN
    const k = await subtle.importKey('raw', enc.encode(key.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
    const stretched = new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(`leeway-console-pin\0${this.id}`), iterations: 600_000 }, k, 256));
    const out = new Uint8Array(await subtle.sign('HMAC', this.pinSecret, cat(enc.encode(`leeway-console-pin-v3\0${this.id}\0`), stretched)));
    this.pinKeys.set(key, out);
    return out;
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
  /** Pairing step 1: a fresh device nonce nd and the commitment to (pair, device keys, label, nd). */
  async commit(opts = {}) {
    this.nd = b64u(rand(32)); this.nm = null; this.code2ok = false;
    this.commitment = b64u(await sha256(enc.encode(`leeway-console-pair-v3/commit\0${canon({ pair: this.m.pair, device: devView(this), nd: this.nd })}`)));
    return this.seal('pair-commit', { pv: 3, pair: this.m.pair, signPub: this.signPub, boxPub: this.boxPub, label: this.label, commit: this.commitment }, opts);
  }
  /** Pairing step 2: the machine's nonce, signed by the machine key from the pairing string and bound to OUR commitment. */
  async takeNonce(env) {
    const body = await this.open(env, { kinds: ['pair-nonce'] });
    if (body.pv !== 3 || body.pair !== this.m.pair || body.commit !== this.commitment || typeof body.nm !== 'string' || unb64u(body.nm).length !== 32) throw new Error('a nonce for another commitment');
    this.nm = body.nm;
    return body;
  }
  /** Pairing step 3: only after a nonce for our commitment: reveal nd (nothing secret: the PIN key waits for code2). */
  async reveal(opts = {}) {
    if (!this.nm) throw new Error('no machine nonce yet: never reveal before it');
    return this.seal('pair-reveal', { pv: 3, pair: this.m.pair, commit: this.commitment, nd: this.nd }, opts);
  }
  transcript() { return canon({ pair: this.m.pair, machine: { id: this.m.machine, signPub: this.m.signPub, boxPub: this.m.boxPub }, device: devView(this), commit: this.commitment, nm: this.nm, nd: this.nd }); }
  async codeOf(which) {
    if (!this.nm) throw new Error('no machine nonce yet');
    const h = await sha256(enc.encode(`leeway-console-pair-v3/${which}\0${this.transcript()}`));
    const s = [...h.slice(0, 10)].map((x) => A32[x % 32]).join('');
    return `${s.slice(0, 5)}-${s.slice(5)}`;
  }
  /** The confirmation code this phone shows (after the reveal); the owner types it into the terminal. */
  code() { return this.codeOf('code'); }
  /** The code the terminal should show next (code2); the owner types it into this phone, which compares. */
  code2() { return this.codeOf('code2'); }
  /**
   * Pairing step 6: the owner typed `typed` (what the terminal showed) into this phone. Only when it is this phone's own
   * code2 does the phone send pair-confirm, the proof of code2 and, for the first time, its PIN key. Throws otherwise.
   */
  async confirm(typed, opts = {}) {
    const norm = (c) => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (norm(typed) !== norm(await this.code2())) throw new Error('the code typed into the phone is not the terminal\'s code for this pairing');
    this.code2ok = true;
    const k = await subtle.importKey('raw', enc.encode(norm(typed)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const confirm = b64u(await subtle.sign('HMAC', k, enc.encode(`leeway-console-pair-v3/confirm\0${this.transcript()}`)));
    return this.seal('pair-confirm', { pv: 3, pair: this.m.pair, commit: this.commitment, confirm, pinKey: b64u(await this.pinKey()) }, opts);
  }
  /**
   * The whole phone side of a pairing through a relay client `rc` ({ claim(pair, env), outbox(mbox), send(mbox, env) }):
   * commit (claim), wait for the nonce bound to our commitment in the outbox, reveal. Returns { mbox, code }.
   */
  async pairThrough(rc, { timeoutMs = 20_000, commitEnv = null } = {}) {
    const claimed = await rc.claim(this.m.pair, commitEnv ?? await this.commit());
    if (!claimed?.mbox) throw new Error(`the claim was refused (${JSON.stringify(claimed).slice(0, 80)})`);
    const until = Date.now() + timeoutMs;
    for (;;) {
      for (const e of await rc.outbox(claimed.mbox)) {
        if (e?.kind !== 'pair-nonce' || e.to !== this.id) continue;
        try { await this.takeNonce(e); } catch { continue; }
        await rc.send(claimed.mbox, await this.reveal());
        return { mbox: claimed.mbox, code: await this.code() };
      }
      if (Date.now() > until) throw new Error('no machine nonce for this commitment');
      await new Promise((ok) => setTimeout(ok, 50));
    }
  }
  /** After pairThrough: the owner typed the terminal's code2 into the phone; the phone sends its confirmation. */
  async confirmThrough(rc, mbox, typed) {
    const env = await this.confirm(typed);
    await rc.send(mbox, env);
    return env;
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
  async open(env, { now = Date.now(), kinds = ['state', 'result'] } = {}) {
    if (env.t !== 'leeway-console' || env.v !== 1 || !kinds.includes(env.kind)) throw new Error('not for the phone');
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

/**
 * A whole honest pairing (exchange v3) for the tests: `link` (ownerconsole/link.js), a phone, a relay client rc ({claim,
 * outbox, send}), the owner key `signer`. `typed`: what the owner types into the terminal (default: the phone's code).
 * Returns { hello, rec, code, code2, mbox }.
 */
export async function pairAll(link, phone, rc, signer, { typed = null, approve, label = null, openOpts = {}, waitS = 1 } = {}) {
  const o = await link.openPairing({ label, ...openOpts });
  await phone.takePairing(o.pairing);
  const hp = link.awaitHello({ waitS });
  hp.catch(() => {});
  const { mbox, code } = await phone.pairThrough(rc);
  const hello = await hp;
  const code2 = link.confirmCode(hello, typed ?? code);
  const cp = link.awaitConfirm(hello, { waitS });
  cp.catch(() => {});
  await phone.confirmThrough(rc, mbox, code2);
  await cp;
  const rec = await link.completePairing(hello, { signer, ...(approve !== undefined && { approve }) });
  phone.mbox = mbox;
  return { o, hello, rec, code, code2, mbox };
}
