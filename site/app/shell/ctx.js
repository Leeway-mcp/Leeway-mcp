// The `ctx` every screen gets (CONTRACT.md "Screen module contract"). Pure factories with injected fetch/storage, so
// node tests can drive them without a browser.
//
//   ctx.api(path, { method, body })  same-origin /app-api/<path> ('crew/me') with the Telegram session token; JSON
//                                    back, or throws { code, message, status }; one fresh sign-in on a 401
//                                    session_expired / no_session / bad_session
//   ctx.tg                           shell/tgx.js (ready, haptic, mainButton, backButton, theme, user, initData, inTelegram)
//   ctx.nav(path)                    hash routing; ctx.nav.back(), ctx.nav.current()
//   ctx.store                        sessionStorage namespace of this screen
//   ctx.t(key, vars)                 English copy: the screen's own `copy` export first, then shell/copy.js
// Additions (optional for screens): ctx.ui (toast, sheet, badge), ctx.route ({ id, sub, path }), ctx.sub (the first
// sub segment as a string, '' for none: #/crew/watch gives 'watch'), ctx.signal (aborted on unmount; ctx.api calls of
// the screen use it).

import { silentSound } from '../core/sound/index.js';
export const API_BASE = '/app-api';
export const API_TIMEOUT_MS = 15000;
const API_PATH = /^\/[A-Za-z0-9/_.-]{0,200}(?:\?[A-Za-z0-9_.~%=&+-]{0,400})?$/;

// a 401 with one of these codes means the session token is no good any more: sign in again (once) and retry
export const REAUTH_CODES = Object.freeze(['session_expired', 'no_session', 'bad_session']);

export class ApiError extends Error {
  constructor(code, message, status = 0) { super(message); this.name = 'ApiError'; this.code = code; this.status = status; }
}

/** 'crew/me', '/crew/me' or '/app-api/crew/me' to '/app-api/crew/me'; null for anything else (absolute URLs, '..', '//', odd characters). */
export function apiUrl(path) {
  if (typeof path !== 'string' || !path) return null;
  let p = path.startsWith(`${API_BASE}/`) ? path.slice(API_BASE.length) : path;
  if (/^[A-Za-z0-9_-]/.test(p)) p = `/${p}`; // relative to /app-api/ (a scheme like https: has a colon, refused below)
  if (!API_PATH.test(p) || p.includes('//') || /(?:^|\/)\.\.?(?:\/|$|\?)/.test(p)) return null;
  return `${API_BASE}${p}`;
}

const tokenOf = (j) => (j && typeof j === 'object' ? (typeof j.token === 'string' ? j.token : typeof j.session === 'string' ? j.session : '') : '');
const expiryOf = (j, now) => {
  if (Number.isFinite(j?.expiresIn)) return now + j.expiresIn * 1000;
  if (Number.isFinite(j?.expiresAt)) return j.expiresAt < 1e12 ? j.expiresAt * 1000 : j.expiresAt;
  if (typeof j?.expiresAt === 'string' && !Number.isNaN(Date.parse(j.expiresAt))) return Date.parse(j.expiresAt);
  return now + 55 * 60 * 1000; // the server's session lasts 1 h (CONTRACT.md); refresh a little before
};

/**
 * One session for the whole app. initData goes only to POST /app-api/auth; the token it returns is kept in memory
 * (never in storage) and sent as `Authorization: Bearer …` on every other call. A 401 drops it and signs in once more.
 */
export function createSession({ fetch: f, initData = '', now = () => Date.now(), timeoutMs = API_TIMEOUT_MS } = {}) {
  let token = '', until = 0, pending = null;
  const listeners = new Set();
  const emit = () => { for (const l of listeners) { try { l(Boolean(token)); } catch { /* a listener's own problem */ } } };

  async function request(url, { method = 'GET', body, headers = {}, signal } = {}) {
    if (typeof f !== 'function') throw new ApiError('no_fetch', 'No network in this context.');
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const onAbort = () => ac?.abort();
    if (signal) { if (signal.aborted) throw new ApiError('aborted', 'Cancelled.'); signal.addEventListener?.('abort', onAbort, { once: true }); }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ac?.abort(); }, timeoutMs);
    let res;
    try {
      res = await f(url, {
        method, cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: ac?.signal,
        headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      if (timedOut) throw new ApiError('timeout', 'The server took too long to answer.');
      if (signal?.aborted) throw new ApiError('aborted', 'Cancelled.');
      throw new ApiError('network', 'No connection to leeway.icu.');
    } finally { clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); }
    if (res.status === 204) return { res, json: null };
    let json = null;
    const text = await res.text().catch(() => '');
    if (text) { try { json = JSON.parse(text); } catch { if (res.ok) throw new ApiError('bad_response', 'The server sent something that is not JSON.', res.status); } }
    if (!res.ok) {
      const e = json && typeof json === 'object' ? (json.error && typeof json.error === 'object' ? json.error : json) : {};
      // { code } (check module), or { error: '<code>' } (index.mjs, the crew and console routes)
      const raw = typeof e.code === 'string' ? e.code : typeof e.error === 'string' ? e.error : '';
      const code = /^[a-z0-9_]{1,40}$/i.test(raw) ? raw : `http_${res.status}`;
      const message = typeof e.message === 'string' ? e.message.slice(0, 240) : res.status === 401 ? 'Sign-in expired.' : `The server answered ${res.status}.`;
      throw new ApiError(code, message, res.status);
    }
    return { res, json };
  }

  async function signIn() {
    if (!initData) throw new ApiError('no_telegram', 'Open this in Telegram to sign in.');
    pending ??= (async () => {
      try {
        const { json } = await request(`${API_BASE}/auth`, { method: 'POST', body: { initData } });
        const t = tokenOf(json);
        if (!t || t.length > 4096) throw new ApiError('auth_failed', 'Sign-in gave no session.');
        token = t; until = expiryOf(json, now()); emit();
        return token;
      } catch (e) {
        token = ''; until = 0; emit();
        if (e instanceof ApiError && e.code !== 'network' && e.code !== 'timeout') throw new ApiError(e.status === 401 || e.status === 403 ? 'auth_failed' : e.code, e.status === 401 || e.status === 403 ? 'Telegram sign-in was not accepted.' : e.message, e.status);
        throw e;
      } finally { pending = null; }
    })();
    return pending;
  }

  const fresh = () => Boolean(token) && now() < until;
  async function api(path, { method = 'GET', body, signal } = {}) {
    const url = apiUrl(path);
    if (!url) throw new ApiError('bad_path', 'Not an app API path.');
    if (url === `${API_BASE}/auth` || url.startsWith(`${API_BASE}/auth?`) || url.startsWith(`${API_BASE}/auth/`)) throw new ApiError('bad_path', 'Sign-in is the shell\'s job.');
    if (!/^(GET|POST|PUT|PATCH|DELETE)$/.test(method)) throw new ApiError('bad_method', `Method ${String(method).slice(0, 10)} is not allowed.`);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!fresh()) await signIn();
      try {
        return (await request(url, { method, body, signal, headers: { Authorization: `Bearer ${token}` } })).json;
      } catch (e) {
        if (attempt === 0 && e instanceof ApiError && e.status === 401 && REAUTH_CODES.includes(e.code)) { token = ''; until = 0; continue; }
        throw e;
      }
    }
    throw new ApiError('auth_failed', 'Sign-in expired.');
  }

  return {
    api, signIn,
    get signedIn() { return fresh(); },
    signOut() { token = ''; until = 0; emit(); },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

/** A sessionStorage namespace (`lw:<screen>:<key>`), JSON values, memory fallback when storage throws (private mode). */
export function createStore(ns, storage = null) {
  if (typeof ns !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(ns)) throw new TypeError('bad store namespace');
  const prefix = `lw:${ns}:`;
  const mem = new Map();
  const key = (k) => { if (typeof k !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(k)) throw new TypeError('bad store key'); return prefix + k; };
  const s = () => { try { return storage && typeof storage.getItem === 'function' ? storage : null; } catch { return null; } };
  return {
    get(k, fallback = null) {
      const kk = key(k);
      let raw = null;
      try { raw = s() ? s().getItem(kk) : null; } catch { raw = null; }
      if (raw == null) raw = mem.has(kk) ? mem.get(kk) : null;
      if (raw == null) return fallback;
      try { return JSON.parse(raw); } catch { return fallback; }
    },
    set(k, v) {
      const kk = key(k), raw = JSON.stringify(v === undefined ? null : v);
      if (raw.length > 100_000) throw new RangeError('store value too large');
      mem.set(kk, raw);
      try { s()?.setItem(kk, raw); } catch { /* quota or private mode: memory copy only */ }
    },
    remove(k) { const kk = key(k); mem.delete(kk); try { s()?.removeItem(kk); } catch { /* ignore */ } },
    keys() {
      const out = new Set([...mem.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)));
      try { const st = s(); if (st) for (let i = 0; i < st.length; i++) { const k = st.key(i); if (k && k.startsWith(prefix)) out.add(k.slice(prefix.length)); } } catch { /* ignore */ }
      return [...out];
    },
    clear() { for (const k of this.keys()) this.remove(k); },
  };
}

/** t(key, vars): screen copy, then shared copy, then the key itself (so a missing string shows, it does not break). */
export function createT(...tables) {
  const own = (o, k) => o && Object.prototype.hasOwnProperty.call(o, k) && typeof o[k] === 'string';
  return (key, vars) => {
    if (typeof key !== 'string') return '';
    const tbl = tables.find((t) => own(t, key));
    const s = tbl ? tbl[key] : key;
    if (!vars || typeof vars !== 'object') return s;
    return s.replace(/\{([A-Za-z0-9_]{1,32})\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m));
  };
}

/** Builds the frozen ctx a screen's mount() receives. */
export function createCtx({ screen, route, session, tg, nav, ui = null, storage = null, copy = {}, screenCopy = null, signal = null, preview = false, sound = null }) {
  const api = (path, opts = {}) => session.api(path, { ...opts, signal: opts.signal || signal });
  return Object.freeze({
    // preview: the local ?demo=1 run (shell/demo.js), where the sample session answers as if signed in inside Telegram
    preview: Boolean(preview), sound: sound || silentSound(), api, tg, nav, ui, signal, route: Object.freeze({ ...route, sub: Object.freeze([...(route?.sub || [])]) }),
    sub: typeof route?.sub?.[0] === 'string' ? route.sub[0] : '',
    screen, store: createStore(screen, storage), t: createT(screenCopy, copy),
  });
}
