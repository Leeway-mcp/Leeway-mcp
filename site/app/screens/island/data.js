// Island (Home hero): live data for the lighthouse windows. Everything is read, nothing is made up:
//   - /app-api/home (agent miniapp-home) when it is there, else the crew routes that exist (crew/me, crew/alerts);
//   - this device's own records of other screens (Check history, Daily Break streak, Console pairings), read only;
//   - the public ledger and release (core/data.js: /token/burns.json and the homepage badge).
// See D:/leeway-review/miniapp-island/DATA.md for the fields.
import { CHECK_KEY, DAILY_KEY, CONSOLE_KEY, parseCheckHistory, parseDaily, parseConsoleSummary } from './model.js';

const safe = (fn, fallback = null) => { try { return fn(); } catch { return fallback; } };

/**
 * The Console's pairings on this device: the number of records in its IndexedDB store, or null when that cannot be
 * known. The database is opened only if it already exists (indexedDB.databases()), so this never creates it: creating
 * it here at version 1 without its store would break the Console's own first open.
 */
export async function consolePairings(idb) {
  if (!idb || typeof idb.databases !== 'function') return null;
  let list;
  try { list = await idb.databases(); } catch { return null; }
  if (!Array.isArray(list)) return null;
  if (!list.some((x) => x && x.name === 'leeway-console')) return 0;
  return new Promise((resolve) => {
    let req;
    try { req = idb.open('leeway-console'); } catch { resolve(null); return; }
    req.onupgradeneeded = () => { try { req.transaction.abort(); } catch { /* nothing */ } resolve(null); };
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
    req.onsuccess = () => {
      const db = req.result;
      try {
        if (!db.objectStoreNames.contains('pairings')) { db.close(); resolve(0); return; }
        const c = db.transaction('pairings', 'readonly').objectStore('pairings').count();
        c.onsuccess = () => { db.close(); resolve(Number(c.result) || 0); };
        c.onerror = () => { db.close(); resolve(null); };
      } catch { try { db.close(); } catch { /* closed */ } resolve(null); }
    };
  });
}

/**
 * createIslandData({ api, inTelegram, now, session, local, idb, getBurns, getRelease, onChange })
 * -> { state, refresh(), destroy() }. state is the windowModel input (model.js). onChange(state) after every answer.
 */
export function createIslandData(o) {
  const now = () => (typeof o.now === 'function' ? o.now() : Date.now());
  const st = { inTelegram: !!o.inTelegram, now: now(), home: null, me: null, alerts: null, check: [], daily: null, console: { pairings: null, summary: null }, burns: null, release: null, busy: new Set(), err: {} };
  let alive = true, skew = 0;
  const changed = () => { if (alive) { st.now = now() + skew; o.onChange?.(st); } };
  const task = async (key, fn) => {
    st.busy.add(key);
    try { const v = await fn(); if (!alive) return; delete st.err[key]; return v; } catch (e) { if (alive) st.err[key] = { code: e?.code || 'error' }; return undefined; } finally { st.busy.delete(key); changed(); }
  };

  function readLocal() {
    st.check = parseCheckHistory(safe(() => o.session?.getItem(CHECK_KEY)));
    st.daily = parseDaily(safe(() => o.local?.getItem(DAILY_KEY)));
    st.console.summary = parseConsoleSummary(safe(() => o.session?.getItem(CONSOLE_KEY)), now());
  }

  async function account() {
    if (!st.inTelegram || typeof o.api !== 'function') return;
    let home;
    try {
      home = await o.api('home');
    } catch (e) {
      // 404 = the home feed is not deployed yet: fall back to the crew routes; anything else is an error for home
      if (!(e && (e.status === 404 || e.code === 'not_found' || e.code === 'http_404'))) st.err.home = { code: e?.code || 'error' };
    }
    if (!alive) return;
    if (home && typeof home === 'object') {
      st.home = home; delete st.err.home;
      if (Number.isFinite(home.now)) skew = home.now - now();
      if (Number.isFinite(home.console?.mailboxes) && st.console.pairings === null) st.console.pairings = home.console.mailboxes;
      changed();
      if (home.crew && home.watch) return;
    }
    await Promise.all([
      task('me', async () => { const r = await o.api('crew/me'); if (Number.isFinite(r?.now)) skew = r.now - now(); st.me = r; }),
      task('alerts', async () => { const r = await o.api('crew/alerts'); st.alerts = Array.isArray(r?.items) ? r.items : []; }),
    ]);
  }

  async function refresh() {
    readLocal(); changed();
    const jobs = [
      task('burns', async () => { if (o.getBurns) st.burns = await o.getBurns(); }),
      task('release', async () => { if (o.getRelease) st.release = await o.getRelease(); }),
      task('console', async () => { const n = await consolePairings(o.idb); if (n !== null) st.console.pairings = n; }),
      account(),
    ];
    await Promise.all(jobs);
  }

  return {
    state: st,
    refresh,
    /** Re-read this device's records (another screen may have written them) without new requests. */
    reread() { readLocal(); changed(); },
    tick() { changed(); },
    destroy() { alive = false; },
  };
}
