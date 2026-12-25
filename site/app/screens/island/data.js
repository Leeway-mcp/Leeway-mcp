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
 * The Home feed (screens/home/feed.js loadHome, SCHEMA.md layer 2) as the island's inputs: the account sections in
 * the shape the windows read (DATA.md `home`), the Console's relay facts and its fresh summary, burns and release.
 * Section states 'error' become errors (the window says "No signal" and offers a retry); 'signed-out' is the gate.
 * -> { signedIn, at, home, err, console: { pairings, summary }, burns, release, fallback: ['crew'|'alerts'] }
 */
export function fromHomeFeed(f) {
  if (!f || typeof f !== 'object') return null;
  const ok = (x) => x && (x.state === 'ok' || x.state === 'empty');
  const fin = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const at = fin(f.at) ?? Date.now();
  const home = { now: at };
  const err = {};
  const fallback = [];
  const c = f.crew;
  if (ok(c)) {
    const pass = typeof c.pass === 'string' ? c.pass : 'none';
    home.crew = { open: c.open !== false, preview: Boolean(c.preview), state: pass, crew: pass === 'active' || pass === 'grace', granted: c.granted ? { until: null } : null, activeAt: fin(c.activeAt), graceEnds: fin(c.graceEnds) };
  } else if (c?.state === 'error') { err.home = { code: 'error' }; fallback.push('crew'); }
  const a = f.alerts;
  if (ok(a)) home.watch = { alerts7d: fin(a.count) ?? 0, lastAlertAt: fin(a.latest?.[0]?.created), watchesActive: fin(a.watchesActive) };
  else if (a?.state === 'error') { err.home = { code: 'error' }; fallback.push('alerts'); }
  const d = f.daily;
  if (ok(d) && typeof d.day === 'string') home.daily = { day: d.day, number: fin(d.number), title: typeof d.scenario?.title === 'string' ? d.scenario.title : undefined, players: fin(d.you?.players) ?? undefined };
  const k = f.console;
  let pairings = null, summary = null;
  if (ok(k)) {
    pairings = fin(k.paired);
    // pending is a number only while the Console's own summary is fresh (feed.js, 10 minutes); online is the relay's
    const pending = Number.isInteger(k.pending) && k.pending >= 0 ? k.pending : null;
    const online = typeof k.online === 'boolean' ? k.online : null;
    if (pending !== null) summary = { at: fin(k.lastStateAt) ?? at, pending, stopped: null, online };
  } else if (k?.state === 'error') err.console = { code: 'error' };
  const b = f.burns, r = f.release;
  return {
    signedIn: Boolean(f.signedIn), at, home, err, fallback,
    console: { pairings, summary },
    burns: b && b.state === 'ok' ? b : null,
    release: r && r.state === 'ok' && typeof r.version === 'string' ? r : null,
  };
}

/**
 * createIslandData({ api, inTelegram, now, session, local, idb, getBurns, getRelease, onChange, feed })
 * feed: the Home screen's feed mode (the island as Home's hero). The account, the Console's relay facts, burns and
 * release then come from the Home feed (useFeed), with no call of its own; the crew routes are asked only for a section
 * the feed could not read (the fallback). Without feed the island reads /app-api/home itself, as a screen of its own.
 * -> { state, refresh(), destroy() }. state is the windowModel input (model.js). onChange(state) after every answer.
 */
export function createIslandData(o) {
  const now = () => (typeof o.now === 'function' ? o.now() : Date.now());
  const st = { inTelegram: !!o.inTelegram, now: now(), home: null, me: null, alerts: null, check: [], daily: null, console: { pairings: null, summary: null }, burns: null, release: null, busy: new Set(), err: {} };
  let alive = true, skew = 0, fed = false;
  const changed = () => { if (alive) { st.now = now() + skew; o.onChange?.(st); } };
  const task = async (key, fn) => {
    st.busy.add(key);
    try { const v = await fn(); if (!alive) return; delete st.err[key]; return v; } catch (e) { if (alive) st.err[key] = { code: e?.code || 'error' }; return undefined; } finally { st.busy.delete(key); changed(); }
  };

  function readLocalDevice() {
    st.check = parseCheckHistory(safe(() => o.session?.getItem(CHECK_KEY)));
    st.daily = parseDaily(safe(() => o.local?.getItem(DAILY_KEY)));
  }
  function readLocal() {
    readLocalDevice();
    // hero mode: the Console summary comes only with the Home feed (feed.js applies the same 10-minute rule)
    if (!o.feed) st.console.summary = parseConsoleSummary(safe(() => o.session?.getItem(CONSOLE_KEY)), now());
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

  /** A new Home feed (hero mode): the account and public sections from it; the crew routes only where it failed. */
  async function useFeed(f) {
    const m = fromHomeFeed(f);
    if (!m || !alive) return;
    fed = true;
    st.inTelegram = m.signedIn;
    skew = m.at - now();
    st.home = m.home;
    for (const k of ['home', 'console', 'me', 'alerts']) delete st.err[k];
    Object.assign(st.err, m.err);
    if (m.console.pairings !== null) st.console.pairings = m.console.pairings;
    st.console.summary = m.console.summary; // the feed's: the Console's own summary while fresh (10 min), else none
    if (m.burns) st.burns = m.burns;
    if (m.release) st.release = m.release;
    readLocalDevice();
    changed();
    if (m.signedIn && typeof o.api === 'function' && m.fallback.length) {
      await Promise.all([
        m.fallback.includes('crew') ? task('me', async () => { const r = await o.api('crew/me'); if (Number.isFinite(r?.now)) skew = r.now - now(); st.me = r; delete st.err.home; }) : null,
        m.fallback.includes('alerts') ? task('alerts', async () => { const r = await o.api('crew/alerts'); st.alerts = Array.isArray(r?.items) ? r.items : []; delete st.err.home; }) : null,
      ]);
    }
  }

  async function refresh() {
    readLocal(); changed();
    if (o.feed) {
      // hero mode: the public sections and the account come with the Home feed; until it is in, burns and release
      // are read from core/data.js (cached there, the feed reads the same files)
      if (o.feed() && !fed) await useFeed(o.feed());
      if (fed) { await task('console', async () => { const n = await consolePairings(o.idb); if (n !== null && st.console.pairings === null) st.console.pairings = n; }); return; }
      await Promise.all([
        task('burns', async () => { if (o.getBurns) st.burns = await o.getBurns(); }),
        task('release', async () => { if (o.getRelease) st.release = await o.getRelease(); }),
        task('console', async () => { const n = await consolePairings(o.idb); if (n !== null) st.console.pairings = n; }),
      ]);
      return;
    }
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
    useFeed,
    /** Re-read this device's records (another screen may have written them) without new requests. */
    reread() { readLocal(); changed(); },
    tick() { changed(); },
    destroy() { alive = false; },
  };
}
