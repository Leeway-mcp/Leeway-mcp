// dev.html: mounts the Owner Console with a stub ctx (CONTRACT.md) until the shell lands, and for the browser shots.
// ?api=1 talks to a relay on this origin with "Authorization: Bearer dev-<user>" (test relays only); #/console/demo
// opens the demo. A fake Telegram can be injected before load (window.Telegram.WebApp): haptics and Back go there.
import { mount } from '../index.js';

const q = new URLSearchParams(location.search);
const W = window.Telegram?.WebApp || null;
const calls = [];
let backFn = null;
const tg = {
  inTelegram: Boolean(W), initData: W?.initData || '', platform: W?.platform || 'web',
  haptic: (k) => { calls.push(['haptic', k]); try { W?.HapticFeedback?.impactOccurred?.('light'); } catch { /* */ } return true; },
  backButton: (fn) => { backFn = fn; calls.push(['back', Boolean(fn)]); return { native: false }; },
  mainButton: (o) => { calls.push(['main', o?.show ?? o?.visible ?? true]); return { native: false }; },
  copy: async (t) => { calls.push(['copy', String(t).slice(0, 40)]); },
};
const user = q.get('user') || '1001';
async function api(path, { method = 'GET', body } = {}) {
  if (!q.get('api')) { const e = new Error('Open this in Telegram to sign in.'); e.code = 'no_telegram'; e.status = 0; throw e; }
  const url = `/app-api${path.startsWith('/') ? path : `/${path}`}`;
  let res;
  try { res = await fetch(url, { method, headers: { authorization: `Bearer dev-${user}`, ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) }); }
  catch { const e = new Error('No connection to leeway.icu.'); e.code = 'network'; e.status = 0; throw e; }
  const j = await res.json().catch(() => null);
  if (!res.ok) { const e = new Error(j?.message || `HTTP ${res.status}`); e.code = j?.error || `http_${res.status}`; e.status = res.status; throw e; }
  return j;
}
const mem = new Map();
const store = { get: (k, d = null) => (mem.has(k) ? mem.get(k) : d), set: (k, v) => mem.set(k, v), remove: (k) => mem.delete(k) };
const sub = location.hash.replace(/^#\/?/, '').split('/').slice(1).filter(Boolean);
// ?pairwait=<ms>: a shorter wait for Leeway's pairing nonce (the browser shots' timeout checks); the app uses 2 minutes
const timing = Number(q.get('pairwait')) > 0 ? { pairNonceMs: Number(q.get('pairwait')) } : undefined;
const ctrl = mount(document.getElementById('root'), { api, tg, store, nav: (p, o) => { calls.push(['nav', p, o || null]); return true; }, t: (k) => k, route: { id: 'console', sub }, signedIn: Boolean(q.get('api')), ...(timing && { timing }) });
addEventListener('keydown', (e) => { if (e.key === 'Escape' && backFn) backFn(); });
window.__console = { ctrl, calls, back: () => backFn?.() };
