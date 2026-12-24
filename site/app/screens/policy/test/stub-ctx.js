// A stub ctx for the dev page and the screen tests (CONTRACT.md): no network, no Telegram. The Policy Builder needs no
// API: everything runs on this device.
export function stubCtx({ storage = null, route = '', inTelegram = false } = {}) {
  const rec = { haptics: [], main: [], navs: [] };
  const mem = new Map();
  const store = {
    get: (k) => (storage ? storage.getItem(`policy:${k}`) : mem.get(k) ?? null),
    set: (k, v) => (storage ? storage.setItem(`policy:${k}`, v) : mem.set(k, v)),
  };
  const ctx = {
    store, route,
    tg: { inTelegram, haptic: (k) => rec.haptics.push(k), mainButton: (o) => rec.main.push(o) },
    nav: (p) => rec.navs.push(p),
    t: (k) => k,
    async api() { throw { code: 'not_found', message: 'The Policy Builder calls no API.' }; },
  };
  return { ctx, rec };
}
