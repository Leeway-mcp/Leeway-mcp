// Island dev page: the screen on a stub ctx. Query: ?tg=1 (inside Telegram) &fx=full|empty|nohome|error &tier=3d|2d|still
// &seed=n &nogov=1 &q=<dpr step> &open=<lighthouse id>. Fixture data stands in for the Mini App API; burns and the release are read
// live from this server's own /token/burns.json and homepage (core/data.js).
import { mount } from '../index.js';

const q = new URLSearchParams(location.search);
const inTelegram = q.get('tg') === '1';
const fx = q.get('fx') || 'full';
const NOW = Date.now();
const H = 3600_000, D = 24 * H;

const FIX = {
  full: {
    home: null, // the home feed is not deployed yet: the crew routes answer
    me: { ok: true, now: NOW, open: true, launched: true, preview: false, pass: { state: 'pending', crew: false, granted: null, activeAt: NOW + 19 * H + 12 * 60_000, graceEnds: null }, counts: { watches: 2, watchesActive: 2, profiles: 0 } },
    alerts: { ok: true, keepDays: 7, items: [{ id: 3, created: NOW - 2 * H }, { id: 2, created: NOW - 2 * D }, { id: 1, created: NOW - 5 * D }] },
    local: true,
  },
  homefeed: {
    home: { ok: true, now: NOW, crew: { open: true, preview: false, state: 'active', crew: true }, watch: { alerts7d: 0, watchesActive: 3, lastAlertAt: null }, daily: { day: new Date(NOW).toISOString().slice(0, 10), number: 1, title: 'The polite drainer', players: 14 }, console: { mailboxes: 1 } },
    local: true,
  },
  empty: { home: null, me: { ok: true, now: NOW, open: true, preview: false, pass: { state: 'none' }, counts: { watches: 0, watchesActive: 0 } }, alerts: { ok: true, items: [] }, local: false },
  error: { home: 'error', me: 'error', alerts: 'error', local: false },
};
const F = FIX[fx] || FIX.full;

function seedLocal() {
  const day = new Date(NOW).toISOString().slice(0, 10);
  const yday = new Date(NOW - D).toISOString().slice(0, 10);
  sessionStorage.setItem('lw:check:history', JSON.stringify(JSON.stringify([{ input: '0xabc', verdict: 'careful', title: '0x833589fc…54bda02913', at: NOW - 40 * 60_000 }, { input: 'x', verdict: 'ok', title: 'api.example.com', at: NOW - 3 * H }])));
  localStorage.setItem('leeway.daily.v1', JSON.stringify({ v: 1, last: yday, streak: 4, longest: 6, best: { [yday]: { points: 820, outUsd: 40, moves: 5, perfect: false } }, played: 9 }));
  sessionStorage.setItem('lw:console:summary', JSON.stringify({ at: NOW - 3 * 60_000, pending: 2, stopped: false, online: true }));
  void day;
}
async function seedConsole() {
  // one pairing record in the Console's own IndexedDB store (dev origin only), so the island can count it
  await new Promise((res) => {
    const r = indexedDB.open('leeway-console', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('pairings', { keyPath: 'machineId' });
    r.onsuccess = () => { const db = r.result; const t = db.transaction('pairings', 'readwrite'); t.objectStore('pairings').put({ machineId: 'dev-machine', label: 'dev' }); t.oncomplete = () => { db.close(); res(); }; t.onerror = () => { db.close(); res(); }; };
    r.onerror = () => res();
  });
}
async function clearLocal() {
  for (const k of ['lw:check:history', 'lw:console:summary']) sessionStorage.removeItem(k);
  localStorage.removeItem('leeway.daily.v1');
  await new Promise((res) => { const r = indexedDB.deleteDatabase('leeway-console'); r.onsuccess = r.onerror = r.onblocked = () => res(); });
}

const bar = document.getElementById('devbar');
const log = (m) => { bar.hidden = false; bar.textContent = m; clearTimeout(log.t); log.t = setTimeout(() => { bar.hidden = true; }, 2600); };
window.__navs = [];
const api = async (path) => {
  const key = { home: 'home', 'crew/me': 'me', 'crew/alerts': 'alerts' }[path];
  await new Promise((r) => setTimeout(r, 250));
  const v = key ? F[key] : undefined;
  if (key === 'home' && v === null) throw Object.assign(new Error('Not found.'), { status: 404, code: 'not_found' });
  if (v === 'error' || v === undefined) throw Object.assign(new Error('Could not load.'), { status: 502, code: 'http_502' });
  return JSON.parse(JSON.stringify(v));
};

(async () => {
  if (F.local) { seedLocal(); await seedConsole(); } else await clearLocal();
  const tabs = document.createElement('nav'); tabs.className = 'devtabs';
  for (const [t, on] of [['Home', 1], ['Console'], ['Check'], ['Crew'], ['More']]) { const s = document.createElement(on ? 'b' : 'span'); s.textContent = t; tabs.append(s); }
  document.body.append(tabs);
  const root = document.getElementById('app');
  const ctx = {
    api: inTelegram ? api : async () => { throw Object.assign(new Error('Open in Telegram'), { code: 'no_telegram' }); },
    tg: { inTelegram, haptic: (k) => (window.__haptics = (window.__haptics || []).concat(k)), backButton: (fn) => { window.__back = fn; }, openLink: (u) => log(`openLink ${u}`), openTelegramLink: (u) => log(`openTelegramLink ${u}`) },
    nav: (p) => { window.__navs.push(p); log(`nav → #/${p}`); return true; },
    sound: { play: (k) => (window.__sounds = (window.__sounds || []).concat(k)) },
    island: { tier: q.get('tier') || undefined, seed: Number(q.get('seed') || 7), noGovern: q.get('nogov') === '1', quality: q.get('q') ? Number(q.get('q')) : undefined },
  };
  // ?below=1: the island starts below the fold (review 18ba F11: three.js waits until it is on screen)
  if (q.get('below') === '1') { const sp = document.createElement('div'); sp.className = 'dev-below'; sp.style.height = '2400px'; root.before(sp); }
  const scr = mount(root, ctx);
  window.__scr = scr; window.__root = root;
  if (q.get('open')) setTimeout(() => scr.onRoute([q.get('open')]), 600);
})();
