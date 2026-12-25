import { validIconPaths } from './icons.js';

// Screen registry: every screen the shell can show, keyed by id in a Map (never a plain object, so no id can reach
// Object.prototype). Pure: no DOM.
//
// A screen module (site/app/screens/<name>/index.js) exports:
//   meta = { id, title, icon, order, needs, tab?, parent?, keep?, css? }
//     id      [a-z][a-z0-9-]{0,31}, unique, not a name Object.prototype has (constructor, toString, __proto__ …)
//     title   short English label (tab bar, aria-label)
//     icon    an icon name from shell/icons.js (unknown names fall back to a dot)
//     iconPaths  optional: SVG path data (24px grid, stroked) drawn instead of the named icon, e.g. ['M12 3 5 6v5…']
//     order   number; sorts the tab bar and the More list
//     needs   [] | ['auth'] (a Telegram session: the shell signs in before mount) | ['telegram'] (opened inside Telegram)
//     tab     true for a tab root (Console, Check, Crew, Play, More)
//     parent  for a screen that is not a tab: the tab it lives under (Back returns there, that tab stays lit)
//     keep    true: mounted once and kept while hidden (a running game); default false: unmounted on leave
//     css     false when the screen has no screens/<id>/<id>.css (the shell loads that file before the first mount)
//   mount(root, ctx) -> { unmount(), onRoute?(route), show?(), hide?() }

export const ID = /^[a-z][a-z0-9-]{0,31}$/;
export const NEEDS = Object.freeze(['auth', 'telegram', 'crew']);

/** A reason the module cannot be registered, or '' when it can. */
export function invalidScreen(mod) {
  if (!mod || typeof mod !== 'object') return 'not a module';
  const m = mod.meta;
  if (!m || typeof m !== 'object') return 'no meta';
  if (typeof m.id !== 'string' || !ID.test(m.id)) return `bad id ${JSON.stringify(String(m.id)).slice(0, 40)}`;
  if (m.id in Object.prototype || m.id === '__proto__') return `reserved id ${m.id}`;
  if (typeof mod.mount !== 'function') return `${m.id}: no mount()`;
  if (typeof m.title !== 'string' || !m.title.trim() || m.title.length > 40) return `${m.id}: bad title`;
  if (m.needs != null && (!Array.isArray(m.needs) || m.needs.some((n) => !NEEDS.includes(n)))) return `${m.id}: bad needs`;
  if (m.parent != null && (typeof m.parent !== 'string' || !ID.test(m.parent))) return `${m.id}: bad parent`;
  if (m.tab && m.parent) return `${m.id}: a tab has no parent`;
  if (m.order != null && !Number.isFinite(m.order)) return `${m.id}: bad order`;
  if (m.iconPaths != null && !validIconPaths(m.iconPaths)) return `${m.id}: bad iconPaths (path data only, at most 8 paths)`;
  return '';
}

export function createRegistry(mods = []) {
  const byId = new Map();
  const reg = {
    /** Adds a screen module; throws on a bad or duplicate one (a broken screen fails loudly in tests, not at run time). */
    add(mod) {
      const why = invalidScreen(mod);
      if (why) throw new TypeError(`screen not registered: ${why}`);
      const m = mod.meta;
      if (byId.has(m.id)) throw new TypeError(`screen not registered: duplicate id ${m.id}`);
      const meta = Object.freeze({
        id: m.id, title: m.title.trim(), icon: typeof m.icon === 'string' ? m.icon : 'dot', iconPaths: m.iconPaths ? Object.freeze([...m.iconPaths]) : null, order: Number.isFinite(m.order) ? m.order : 100,
        needs: Object.freeze([...(m.needs || [])]), tab: Boolean(m.tab), parent: m.parent || null, keep: Boolean(m.keep), css: m.css !== false,
        kicker: typeof m.kicker === 'string' ? m.kicker : '', tail: Boolean(m.tail),
      });
      byId.set(m.id, Object.freeze({ meta, mount: mod.mount, copy: mod.copy && typeof mod.copy === 'object' ? mod.copy : null }));
      return reg;
    },
    has: (id) => typeof id === 'string' && byId.has(id),
    get: (id) => (typeof id === 'string' ? byId.get(id) ?? null : null),
    ids: () => [...byId.keys()],
    list: () => [...byId.values()].sort((a, b) => a.meta.order - b.meta.order || (a.meta.id < b.meta.id ? -1 : 1)),
    tabs: () => reg.list().filter((s) => s.meta.tab),
    /** Screens listed under a tab (the More hub lists its children). */
    children: (tabId) => reg.list().filter((s) => s.meta.parent === tabId),
    /** The tab a screen lives under: itself for a tab, its parent otherwise (unknown parent: null). */
    tabOf(id) {
      const s = reg.get(id);
      if (!s) return null;
      if (s.meta.tab) return s.meta.id;
      const p = reg.get(s.meta.parent);
      return p && p.meta.tab ? p.meta.id : null;
    },
    /** Route depth for transitions: a tab root is 0, a child screen 1, plus its sub path. */
    depth: (route) => (route ? (reg.get(route.id)?.meta.tab ? 0 : 1) + route.sub.length : 0),
  };
  for (const m of mods) reg.add(m);
  return reg;
}

/** What the shell must do before mounting: 'ok', 'telegram' (show "open in Telegram") or 'auth' (sign in first). */
export function access(meta, { inTelegram = false, signedIn = false } = {}) {
  const needs = meta?.needs || [];
  if ((needs.includes('auth') || needs.includes('telegram') || needs.includes('crew')) && !inTelegram) return 'telegram';
  if ((needs.includes('auth') || needs.includes('crew')) && !signedIn) return 'auth';
  return 'ok';
}
