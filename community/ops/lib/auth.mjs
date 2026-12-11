// Owner authentication for the /ops/ dashboard: password (scrypt hash in OPS_ADMIN_HASH) + TOTP (RFC 6238, secret in
// OPS_TOTP_SECRET), server-side sessions (only a SHA-256 of the cookie value is stored), per-session CSRF tokens,
// login throttling. No dependency: node:crypto only.
import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/* ---------- password: "scrypt:N:r:p:<salt b64url>:<key b64url>" (no "$", so env files need no quoting) ---------- */
export const SCRYPT = Object.freeze({ N: 32768, r: 8, p: 1, keylen: 32 });
const maxmem = (N, r) => 256 * N * r + 1024 * 1024;

export function hashPassword(password, salt = randomBytes(16), o = SCRYPT) {
  if (typeof password !== 'string' || password.length < 12) throw new Error('password must be at least 12 characters');
  // A line break cannot be typed into the sign-in field, so a hash of a password with one could never be used.
  if (/[\r\n]/.test(password)) throw new Error('password must not contain a line break');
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
/**
 * perPrefix failures from one /24 (IPv4) or /48 (IPv6) within windowMs lock that network out. global failures from all
 * networks together do NOT lock anyone out: they switch on "guarded" sign-in, where the authenticator code is checked
 * first and only a valid, unused code gets the password checked (cheap refusals, and the owner still gets in).
 */
export const THROTTLE = Object.freeze({ windowMs: 15 * 60_000, perPrefix: 5, global: 20 });
/** Owner alerts on Telegram, at most one per kind per cooldown (the audit log keeps every event). */
export const ALERT_COOLDOWN_MS = 10 * 60_000;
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
 * @param {Function} [o.alert]   (kind, text) => void: owner alert (Telegram). The text never carries a password or code.
 */
export function createAuth({ store, adminHash, totpSecret, now, alert = () => {} }) {
  const configured = !!parseHash(adminHash) && !!totpSecret;
  const totpKey = totpSecret ? base32Decode(totpSecret) : null;
  if (totpKey && totpKey.length < 16) throw new Error('OPS_TOTP_SECRET is too short (need at least 128 bits; run scripts/setup-totp.mjs)');
  const when = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

  /**
   * -> { ok, session?, reason, retryMs? }; reason:
   *   locked          this network has THROTTLE.perPrefix failures in the window (retryMs: until the lock lifts)
   *   guarded         sign-in is guarded (many failures from many networks) and the sign-in failed: the same answer
   *                   whether the code or the password was wrong, so a guessed code is not confirmed (red team J L7)
   *   bad             wrong password or code
   *   not-configured
   */
  function login({ password, code, ipPrefix }) {
    const t = now();
    if (!configured) return { ok: false, reason: 'not-configured' };
    const since = t - THROTTLE.windowMs;
    if (store.loginFail.count(since, ipPrefix) >= THROTTLE.perPrefix) {
      store.auditNoise(t, 'login.throttled', 'network locked', ipPrefix);
      return { ok: false, reason: 'locked', retryMs: Math.max(1000, store.loginFail.nthNewest(since, ipPrefix, THROTTLE.perPrefix) + THROTTLE.windowMs - t) };
    }
    const total = store.loginFail.count(since);
    const guarded = total >= THROTTLE.global;
    const lastStep = Number(store.meta.get('totp_last_step') ?? -1);
    const cleanCode = String(code ?? '').replace(/\s/g, '');
    const fail = (detail, reason) => {
      store.loginFail.add(t, ipPrefix);
      store.auditNoise(t, 'login.fail', detail, ipPrefix);
      if (!guarded && total + 1 >= THROTTLE.global) {
        const nets = store.loginFail.byPrefix(since).length;
        store.audit(t, 'login.guarded', null, `${total + 1} failed attempts from ${nets} network(s) in 15 min`, null);
        alert('guarded', `Leeway Ops: ${total + 1} failed sign-in attempts from ${nets} network(s) in the last 15 minutes. Sign-in is now guarded: only a current authenticator code gets the password checked, so you can still sign in. Details: Audit log. Recovery: docs/OPS-DEPLOY.md, "Locked out".`);
      }
      return { ok: false, reason };
    };
    let step;
    if (guarded) {
      // Many failures from many networks: check the cheap second factor first. Attempts without a valid, unused code
      // are refused without running scrypt (no CPU cost, one uniform answer); the owner, who has the code, gets in.
      step = verifyTotp(totpKey, cleanCode, t, lastStep);
      if (step === null) return fail('guarded: bad or reused code', 'guarded');
      // the code verified: it is spent now, whatever the password, so one guessed code buys one password guess only
      store.meta.set('totp_last_step', step);
      if (!verifyPassword(String(password ?? ''), adminHash)) {
        alert('code-ok-password-bad', `Leeway Ops: a valid authenticator code was entered with a wrong dashboard password (network ${ipPrefix || 'unknown'}, ${when(t)}). If that was not you, your authenticator secret may be exposed: rotate OPS_TOTP_SECRET (docs/OPS-DEPLOY.md).`);
        return fail('guarded: valid code, bad password', 'guarded');
      }
    } else {
      const passOk = verifyPassword(String(password ?? ''), adminHash); // always run scrypt: no timing hint for a bad code
      if (!passOk) return fail('bad password', 'bad');
      step = verifyTotp(totpKey, cleanCode, t, lastStep);
      if (step === null) {
        alert('password-ok-code-bad', `Leeway Ops: the correct dashboard password was entered with a wrong or already used authenticator code (network ${ipPrefix || 'unknown'}, ${when(t)}). If that was not you, change the password now (docs/OPS-DEPLOY.md, "Rotate the password or TOTP secret").`);
        return fail('correct password, bad or reused code', 'bad');
      }
    }
    store.meta.set('totp_last_step', step);
    store.loginFail.clear(ipPrefix);
    const token = newToken(); const csrf = newToken();
    store.sessions.create({ idHash: sha256(token), created: t, expires: t + SESSION.absoluteMs, csrf, ipPrefix });
    store.audit(t, 'login.ok', null, guarded ? `while sign-in was guarded (${total} failed attempts in 15 min)` : null, ipPrefix);
    return { ok: true, session: { token, csrf } };
  }

  /**
   * Session from the request cookie, or null (expired: absolute 8 h, idle 60 min). Touches last_seen unless
   * touch is false (background polling such as the live tile must not keep an unattended session alive).
   */
  function sessionFrom(cookieHeader, { touch = true } = {}) {
    const token = parseCookies(cookieHeader)[SESSION.cookie];
    if (!token || !/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
    const idHash = sha256(token);
    const s = store.sessions.get(idHash);
    const t = now();
    if (!s) return null;
    if (s.expires < t || t - s.last_seen > SESSION.idleMs) { store.sessions.delete(idHash); return null; }
    if (touch) store.sessions.touch(idHash, t);
    return { idHash, csrf: s.csrf, created: s.created };
  }
  const logout = (s, ipPrefix) => { store.sessions.delete(s.idHash); store.audit(now(), 'logout', null, null, ipPrefix); };
  /** Sign out everywhere: every session row is deleted, this one included. */
  const logoutAll = (ipPrefix) => { const n = store.sessions.deleteAll().changes; store.audit(now(), 'logout.all', null, `${n} session(s)`, ipPrefix); return n; };
  return { configured, login, sessionFrom, logout, logoutAll };
}
