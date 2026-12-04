// Owner authentication for the /ops/ dashboard: password (scrypt hash in OPS_ADMIN_HASH) + TOTP (RFC 6238, secret in
// OPS_TOTP_SECRET), server-side sessions (only a SHA-256 of the cookie value is stored), per-session CSRF tokens,
// login throttling. No dependency: node:crypto only.
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/* ---------- password: "scrypt:N:r:p:<salt b64url>:<key b64url>" (no "$", so env files need no quoting) ---------- */
export const SCRYPT = Object.freeze({ N: 32768, r: 8, p: 1, keylen: 32 });
const maxmem = (N, r) => 256 * N * r + 1024 * 1024;

export function hashPassword(password, salt = randomBytes(16), o = SCRYPT) {
  if (typeof password !== 'string' || password.length < 12) throw new Error('password must be at least 12 characters');
  const key = scryptSync(password.normalize('NFKC'), salt, o.keylen, { N: o.N, r: o.r, p: o.p, maxmem: maxmem(o.N, o.r) });
  return ['scrypt', o.N, o.r, o.p, salt.toString('base64url'), key.toString('base64url')].join(':');
}
export function parseHash(h) {
  const m = /^scrypt:(\d+):(\d+):(\d+):([A-Za-z0-9_-]{16,}):([A-Za-z0-9_-]{32,})$/.exec(String(h ?? '').trim());
  if (!m) return null;
  const N = Number(m[1]), r = Number(m[2]), p = Number(m[3]);
  if (N < 16384 || (N & (N - 1)) !== 0 || r < 8 || p < 1 || p > 16) return null;
  return { N, r, p, salt: Buffer.from(m[4], 'base64url'), key: Buffer.from(m[5], 'base64url') };
}
export function verifyPassword(password, hash) {
  const h = parseHash(hash);
  if (!h || typeof password !== 'string' || password.length > 1024) return false;
  const got = scryptSync(password.normalize('NFKC'), h.salt, h.key.length, { N: h.N, r: h.r, p: h.p, maxmem: maxmem(h.N, h.r) });
  return timingSafeEqual(got, h.key);
}

/* ---------- TOTP (RFC 6238 / RFC 4226), SHA-1, 6 digits, 30 s ---------- */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf) {
  let bits = 0, v = 0, out = '';
  for (const b of buf) { v = (v << 8) | b; bits += 8; while (bits >= 5) { out += B32[(v >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(v << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s) {
  const c = String(s ?? '').toUpperCase().replace(/[\s=-]/g, '');
  if (!/^[A-Z2-7]+$/.test(c)) throw new Error('TOTP secret must be base32');
  let bits = 0, v = 0; const out = [];
  for (const ch of c) { v = (v << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
export const TOTP_STEP = 30;
export function hotp(key, counter, digits = 6) {
  const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', key).update(c).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** digits).padStart(digits, '0');
}
export const totp = (key, t = Date.now()) => hotp(key, Math.floor(t / 1000 / TOTP_STEP));
/**
 * -> the accepted time step, or null. Accepts the current step ±1 (clock drift) and only steps after lastStep, so a
 * code that was already used (or an older one) cannot be replayed.
 */
export function verifyTotp(key, code, t = Date.now(), lastStep = -1) {
  if (!/^\d{6}$/.test(String(code ?? ''))) return null;
  const now = Math.floor(t / 1000 / TOTP_STEP);
  for (const s of [now, now - 1, now + 1]) {
    if (s <= lastStep) continue;
    if (timingSafeEqual(Buffer.from(hotp(key, s)), Buffer.from(String(code)))) return s;
  }
  return null;
}
export const otpauthUri = (secretB32, { issuer = 'Leeway Ops', account = 'owner' } = {}) =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=${TOTP_STEP}`;

/* ---------- sessions, CSRF, throttling ---------- */
export const SESSION = Object.freeze({ cookie: '__Host-leeway_ops', absoluteMs: 8 * 3600_000, idleMs: 60 * 60_000 });
export const THROTTLE = Object.freeze({ windowMs: 15 * 60_000, perPrefix: 5, global: 20 });
export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const newToken = () => randomBytes(32).toString('base64url');
export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}
export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) { const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim(); }
  return out;
}
export const sessionCookie = (value, maxAgeSec) => `${SESSION.cookie}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSec}`;
/** Pre-login CSRF cookie (double submit) for the login form itself. */
export const LOGIN_CSRF_COOKIE = '__Host-leeway_ops_login';
export const loginCsrfCookie = (value) => `${LOGIN_CSRF_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=1800`;

/**
 * Auth service bound to the store.
 * @param {object} o
 * @param {object} o.store       db.mjs store
 * @param {string} o.adminHash   OPS_ADMIN_HASH
 * @param {string} o.totpSecret  OPS_TOTP_SECRET (base32)
 * @param {Function} o.now
 */
export function createAuth({ store, adminHash, totpSecret, now }) {
  const configured = !!parseHash(adminHash) && !!totpSecret;
  const totpKey = totpSecret ? base32Decode(totpSecret) : null;
  if (totpKey && totpKey.length < 16) throw new Error('OPS_TOTP_SECRET is too short (need at least 128 bits; run scripts/setup-totp.mjs)');

  /** -> { ok, session?, reason } ; reason: throttled | bad | not-configured */
  function login({ password, code, ipPrefix }) {
    const t = now();
    if (!configured) return { ok: false, reason: 'not-configured' };
    const since = t - THROTTLE.windowMs;
    if (store.loginFail.count(since, ipPrefix) >= THROTTLE.perPrefix || store.loginFail.count(since) >= THROTTLE.global) {
      store.audit(t, 'login.throttled', null, null, ipPrefix);
      return { ok: false, reason: 'throttled' };
    }
    const passOk = verifyPassword(String(password ?? ''), adminHash); // always run scrypt: no timing hint for a bad code
    const lastStep = Number(store.meta.get('totp_last_step') ?? -1);
    const step = passOk ? verifyTotp(totpKey, String(code ?? '').replace(/\s/g, ''), t, lastStep) : null;
    if (!passOk || step === null) {
      store.loginFail.add(t, ipPrefix);
      store.audit(t, 'login.fail', null, passOk ? 'bad or reused code' : 'bad password', ipPrefix);
      return { ok: false, reason: 'bad' };
    }
    store.meta.set('totp_last_step', step);
    store.loginFail.clear(ipPrefix);
    const token = newToken(); const csrf = newToken();
    store.sessions.create({ idHash: sha256(token), created: t, expires: t + SESSION.absoluteMs, csrf, ipPrefix });
    store.audit(t, 'login.ok', null, null, ipPrefix);
    return { ok: true, session: { token, csrf } };
  }

  /** Session from the request cookie, or null (expired: absolute 8 h, idle 60 min). Touches last_seen. */
  function sessionFrom(cookieHeader) {
    const token = parseCookies(cookieHeader)[SESSION.cookie];
    if (!token || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
    const idHash = sha256(token);
    const s = store.sessions.get(idHash);
    const t = now();
    if (!s) return null;
    if (s.expires < t || t - s.last_seen > SESSION.idleMs) { store.sessions.delete(idHash); return null; }
    store.sessions.touch(idHash, t);
    return { idHash, csrf: s.csrf, created: s.created };
  }
  const logout = (s, ipPrefix) => { store.sessions.delete(s.idHash); store.audit(now(), 'logout', null, null, ipPrefix); };
  return { configured, login, sessionFrom, logout };
}
