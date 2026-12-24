// A stub ctx for the dev pages and the screen tests (CONTRACT.md): no network, no Telegram. nav() records the route
// and calls the screen's onRoute, like the shell does; the store is the page's sessionStorage (or memory).
export function stubCtx({ storage = null, id = 'merchants' } = {}) {
  const rec = { navs: [], haptics: [], toasts: [] };
  const mem = new Map();
  let screen = null;
  const ctx = {
    tg: { inTelegram: false, haptic: (k) => rec.haptics.push(k), backButton: () => {} },
    store: {
      get: (k, d = null) => { const v = storage ? storage.getItem(`lw:${id}:${k}`) : mem.get(k); return v == null ? d : v; },
      set: (k, v) => (storage ? storage.setItem(`lw:${id}:${k}`, v) : mem.set(k, v)),
    },
    ui: { toast: (m) => rec.toasts.push(m) },
    t: (k) => k,
    nav(path) {
      rec.navs.push(path);
      const [first, ...rest] = String(path).split('?')[0].split('/');
      if (first === id && screen?.onRoute) screen.onRoute({ id, sub: rest });
      return true;
    },
    noNav: false,
  };
  return { ctx, rec, attach: (s) => { screen = s; } };
}
