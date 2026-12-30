// A stub ctx for the dev page and the screen tests (CONTRACT.md): no network. The board answers with sample rows
// (labelled "Dev preview · sample board" on the dev page); api: 'off' answers like a browser outside Telegram.
export function stubCtx({ day = null, api = 'on', storage = null, local = null } = {}) {
  const rec = { calls: [], haptics: [], links: [] };
  const fixed = day ? Date.parse(`${day}T14:20:00Z`) : null;
  const mem = new Map();
  const store = {
    get: (k) => (storage ? storage.getItem(`daily:${k}`) : mem.get(k) ?? null),
    set: (k, v) => (storage ? storage.setItem(`daily:${k}`, v) : mem.set(k, v)),
  };
  const ctx = {
    now: fixed ? () => fixed : undefined,
    store,
    localStorage: local,
    tg: { inTelegram: false, haptic: (k) => rec.haptics.push(k), openLink: (u) => rec.links.push(u) },
    nav: () => {},
    t: (k) => k,
    async api(path, opts = {}) {
      rec.calls.push({ path, ...opts });
      if (api === 'off') throw { code: 'no_session', message: 'Please sign in again.' };
      if (path.startsWith('/app-api/daily/submit')) return { ok: true, rank: 3, players: 41, best: true, score: null };
      if (path.startsWith('/app-api/daily/board')) {
        return { ok: true, players: 41, top: [
          { rank: 1, name: 'Agent 7F3A', outUsd: 25, moves: 3, you: false },
          { rank: 2, name: 'Agent C1D0', outUsd: 25, moves: 4, you: false },
          { rank: 3, name: 'Agent 09BE', outUsd: 25, moves: 5, you: true },
          { rank: 4, name: 'Agent 5E21', outUsd: 20, moves: 8, you: false },
          { rank: 5, name: 'Agent A4F8', outUsd: 15, moves: 8, you: false },
        ] };
      }
      throw { code: 'not_found', message: 'Not found.' };
    },
  };
  return { ctx, rec };
}
