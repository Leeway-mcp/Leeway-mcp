// Leeway Mini App auth: Telegram initData -> a short-lived signed session token. Node built-ins only.
//
// Spec: core.telegram.org/bots/webapps, "Validating data received via the Mini App".
//   data_check_string = every field of initData except `hash`, as "key=value" (value URL-decoded), sorted by key,
//                       joined with "\n" (a `signature` field, when Telegram sends one, stays in the string)
//   secret_key        = HMAC_SHA256(key = "WebAppData", message = bot_token)
//   valid             = hex(HMAC_SHA256(key = secret_key, message = data_check_string)) == hash
//
// What this module adds around the spec (community/crew/README.md, "Mini App API"):
//   - constant-time compare of the hash; a hash that is not 64 hex characters, a duplicated field, a missing or
//     malformed user, a bot account or an oversized string is refused before any HMAC is computed;
//   - auth_date freshness: older than maxAgeSec (24 h) or more than futureSkewSec (5 min) ahead is refused;
//   - replay window: one initData (its hash) can be exchanged for a session at most maxExchanges times while it is
//     fresh (Telegram hands the same initData to every reload of one launch, so "once" would break reloads; a leaked
//     string cannot be farmed for sessions forever);
//   - the session token: "lw1.<payload>.<mac>", payload = base64url JSON { v, sub (Telegram user id), iat, exp, sid,
//     lbl (the account label for join links, from the verified user) }, mac = HMAC-SHA256(session secret,
//     "leeway-miniapp-session.v1." + payload). 1 hour. The session secret comes from the environment
//     (CREW_MINIAPP_SESSION_SECRET, at least 32 characters), never from the bot token, and never reaches the browser.
//   - nothing here logs initData, a token, a hash or a Telegram id.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { accountLabel } from '../link.mjs';

export const AUTH_LIMITS = Object.freeze({
  initDataMaxChars: 4096,
  maxAgeSec: 24 * 3600,
  futureSkewSec: 300,
  maxExchanges: 20,
  sessionTtlMs: 3600_000,
  replayMaxEntries: 100_000,
  sessionSecretMinChars: 32,
});
const TOKEN_PREFIX = 'lw1';
const MAC_CONTEXT = 'leeway-miniapp-session.v1.';
const TOKEN_RE = /^lw1\.([A-Za-z0-9_-]{16,1024})\.([A-Za-z0-9_-]{43})$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const BOT_TOKEN_RE = /^\d{1,20}:[A-Za-z0-9_-]{20,100}$/;
const TG_ID_RE = /^[1-9]\d{0,15}$/;

export class AuthError extends Error {
  /** status: HTTP status; code: machine code for the client. message: for people, never names a secret. */
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new AuthError(status, code, message); };
const b64u = (buf) => Buffer.from(buf).toString('base64url');

/** The Telegram secret key for a bot token (HMAC_SHA256 keyed with "WebAppData"). */
export const webAppSecret = (botToken) => createHmac('sha256', 'WebAppData').update(String(botToken)).digest();

/** Sorted "key=value" lines of every field except hash. fields: Map key -> value. */
export function dataCheckString(fields) {
  return [...fields.keys()].filter((k) => k !== 'hash').sort().map((k) => `${k}=${fields.get(k)}`).join('\n');
}

/**
 * Validates Telegram Mini App initData. Throws AuthError; never returns a partly checked result.
 * -> { user: { id (string), username, firstName, lastName, languageCode, isPremium }, authDate (s), hash, queryId,
 *      chatType, startParam }
 */
export function validateInitData(initData, botToken, { now = Date.now, maxAgeSec = AUTH_LIMITS.maxAgeSec, futureSkewSec = AUTH_LIMITS.futureSkewSec, maxChars = AUTH_LIMITS.initDataMaxChars } = {}) {
  if (!BOT_TOKEN_RE.test(String(botToken ?? ''))) fail(503, 'auth_off', 'Sign-in is not available right now.');
  if (typeof initData !== 'string' || initData.length === 0) fail(400, 'no_init_data', 'Open this app from Telegram.');
  if (initData.length > maxChars) fail(413, 'too_large', 'The sign-in data is too large.');
  const fields = new Map();
  let params;
  try { params = new URLSearchParams(initData); } catch { fail(400, 'bad_init_data', 'The sign-in data is not valid.'); }
  for (const [k, v] of params) {
    if (fields.has(k)) fail(400, 'bad_init_data', 'The sign-in data is not valid.');
    if (!/^[A-Za-z0-9_]{1,64}$/.test(k)) fail(400, 'bad_init_data', 'The sign-in data is not valid.');
    fields.set(k, v);
  }
  const hash = fields.get('hash');
  if (!hash || !HASH_RE.test(hash)) fail(401, 'bad_hash', 'The sign-in data is not valid.');
  if (!fields.has('auth_date') || !/^\d{1,12}$/.test(fields.get('auth_date'))) fail(401, 'bad_init_data', 'The sign-in data is not valid.');
  // the signature first: nothing below is believed before it matches
  const want = createHmac('sha256', webAppSecret(botToken)).update(dataCheckString(fields)).digest();
  const got = Buffer.from(hash, 'hex');
  if (got.length !== want.length || !timingSafeEqual(got, want)) fail(401, 'bad_hash', 'The sign-in data is not valid.');
  const authDate = Number(fields.get('auth_date'));
  const age = Math.floor(now() / 1000) - authDate;
  if (age > maxAgeSec) fail(401, 'stale', 'This session is too old. Close the app and open it again from Telegram.');
  if (age < -futureSkewSec) fail(401, 'future', 'The sign-in data is not valid.');
  let u;
  try { u = JSON.parse(fields.get('user') ?? 'null'); } catch { u = null; }
  if (!u || typeof u !== 'object' || Array.isArray(u)) fail(401, 'no_user', 'Open this app from a private chat with the bot.');
  if (!Number.isSafeInteger(u.id) || u.id <= 0) fail(401, 'no_user', 'Open this app from a private chat with the bot.');
  if (u.is_bot === true) fail(403, 'bot_user', 'Bots cannot sign in.');
  const str = (v, max) => (typeof v === 'string' ? [...v].slice(0, max).join('') : null);
  return {
    user: { id: String(u.id), username: str(u.username, 32), firstName: str(u.first_name, 64), lastName: str(u.last_name, 64), languageCode: str(u.language_code, 16), isPremium: u.is_premium === true },
    authDate, hash, queryId: str(fields.get('query_id'), 128), chatType: str(fields.get('chat_type'), 16), startParam: str(fields.get('start_param'), 64),
  };
}

/**
 * The auth service: initData exchange, session tokens, the middleware.
 * @param {object} o
 * @param {string} o.botToken        CREW_BOT_TOKEN (server only). Empty = auth answers 503.
 * @param {string} o.sessionSecret   CREW_MINIAPP_SESSION_SECRET (>= 32 chars). Empty or short = auth answers 503.
 */
export function createMiniAppAuth({ botToken = '', sessionSecret = '', now = Date.now, limits = {} } = {}) {
  const L = { ...AUTH_LIMITS, ...limits };
  const secretOk = typeof sessionSecret === 'string' && sessionSecret.length >= L.sessionSecretMinChars;
  const enabled = secretOk && BOT_TOKEN_RE.test(String(botToken ?? ''));
  const key = secretOk ? createHmac('sha256', 'leeway-miniapp-session-key').update(sessionSecret).digest() : null;
  const mac = (payload) => createHmac('sha256', key).update(MAC_CONTEXT + payload).digest();
  // replay window: hash -> { n, until (ms) }; bounded, oldest dropped first (Map keeps insertion order)
  const seen = new Map();
  function noteExchange(hash, authDate) {
    const t = now();
    if (seen.size >= L.replayMaxEntries && !seen.has(hash)) {
      for (const [h, v] of seen) if (v.until <= t) seen.delete(h);
      for (const h of seen.keys()) { if (seen.size < L.replayMaxEntries * 0.9) break; seen.delete(h); }
    }
    const e = seen.get(hash) || { n: 0, until: (authDate + L.maxAgeSec) * 1000 };
    if (e.n >= L.maxExchanges) fail(429, 'replayed', 'Too many sign-ins with this launch. Close the app and open it again from Telegram.');
    e.n++;
    seen.set(hash, e);
  }

  function issue(sub, lbl = null) {
    if (!enabled) fail(503, 'auth_off', 'Sign-in is not available right now.');
    if (!TG_ID_RE.test(String(sub))) fail(400, 'bad_user', 'Bad user.');
    const iat = now(); const exp = iat + L.sessionTtlMs;
    const payload = b64u(JSON.stringify({ v: 1, sub: String(sub), iat, exp, sid: randomBytes(9).toString('base64url'), lbl: lbl ?? null }));
    return { token: `${TOKEN_PREFIX}.${payload}.${b64u(mac(payload))}`, expiresAt: exp };
  }

  /** POST /app-api/auth body -> { token, expiresAt, user: { firstName, username } } */
  function exchange(initData) {
    if (!enabled) fail(503, 'auth_off', 'Sign-in is not available right now.');
    const v = validateInitData(initData, botToken, { now, maxAgeSec: L.maxAgeSec, futureSkewSec: L.futureSkewSec, maxChars: L.initDataMaxChars });
    noteExchange(v.hash, v.authDate);
    const lbl = accountLabel({ username: v.user.username, first_name: v.user.firstName });
    const s = issue(v.user.id, lbl);
    return { ...s, user: { firstName: v.user.firstName, username: v.user.username } };
  }

  /** A token string -> the session { sub, iat, exp, sid, lbl }. Throws AuthError 401. */
  function verify(token) {
    if (!enabled) fail(503, 'auth_off', 'Sign-in is not available right now.');
    const m = TOKEN_RE.exec(String(token ?? ''));
    if (!m) fail(401, 'no_session', 'Please sign in again.');
    const want = mac(m[1]); const got = Buffer.from(m[2], 'base64url');
    if (got.length !== want.length || !timingSafeEqual(got, want)) fail(401, 'bad_session', 'Please sign in again.');
    let p;
    try { p = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch { p = null; }
    if (!p || p.v !== 1 || !TG_ID_RE.test(String(p.sub)) || !Number.isSafeInteger(p.iat) || !Number.isSafeInteger(p.exp)) fail(401, 'bad_session', 'Please sign in again.');
    const t = now();
    if (p.exp <= t) fail(401, 'session_expired', 'Your session ended. Signing in again.');
    if (p.iat > t + 60_000 || p.exp - p.iat > L.sessionTtlMs) fail(401, 'bad_session', 'Please sign in again.');
    return { sub: String(p.sub), iat: p.iat, exp: p.exp, sid: String(p.sid ?? ''), lbl: typeof p.lbl === 'string' ? p.lbl : null };
  }

  /**
   * The middleware every other /app-api route uses: the session from "Authorization: Bearer <token>" (never a query
   * string or a cookie). -> session; throws AuthError 401 (or 503 while auth is off).
   */
  function requireSession(req) {
    const h = String(req?.headers?.authorization ?? '');
    const m = /^Bearer ([A-Za-z0-9._-]{1,1200})$/.exec(h);
    if (!m) fail(401, 'no_session', 'Please sign in again.');
    return verify(m[1]);
  }

  return { enabled, exchange, verify, requireSession, issue, replaySize: () => seen.size };
}
