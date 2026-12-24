// Hash router for the Mini App shell. Pure: no DOM, no globals, so node tests can feed it any string.
//
// A route is `#/<screen>/<sub>/<sub>…`. Only ids the registry knows are routable: the lookup is a Map (registry.js), never
// an object property, so `#/constructor`, `#/__proto__` or `#/toString` are just unknown ids. Anything after the path
// (`?…`, `&…`: Telegram appends its tgWebApp* launch parameters to the hash) is ignored, and so is a hash that is only
// launch parameters (`#tgWebAppData=…`). Segments are limited to [A-Za-z0-9_-], 1-64 characters, at most 6 of them,
// so a route can be put back into the URL or into a selector without escaping.

export const MAX_HASH = 512;
export const MAX_SUB = 6;
const SEG = /^[A-Za-z0-9_-]{1,64}$/;

/** Splits a hash (with or without '#') into raw path segments, or null when it is not a path at all. */
export function splitHash(hash) {
  if (typeof hash !== 'string') return null;
  let h = hash.length > MAX_HASH ? hash.slice(0, MAX_HASH) : hash;
  h = h.replace(/^#/, '');
  if (!h.startsWith('/')) {
    // "#play" (old links) is a path; "#tgWebAppData=…" is not
    if (!/^[A-Za-z0-9_-]+(?:$|[/?&])/.test(h) || /^[^/?&]*=/.test(h)) return null;
  }
  const path = h.split(/[?&]/, 1)[0];
  const parts = path.split('/').filter((s) => s !== '');
  if (!parts.length) return [];
  const out = [];
  for (const p of parts) {
    let s;
    try { s = decodeURIComponent(p); } catch { return null; }
    if (!SEG.test(s)) return null;
    out.push(s);
  }
  return out;
}

/**
 * Resolves a hash against a registry: { id, sub, path } for a registered screen, else null.
 * `aliases` maps old ids (e.g. home) to current ones; it is read with Map semantics too.
 */
export function parseRoute(hash, registry, aliases = new Map()) {
  const { rest, tail, query } = routeArgs(hash);
  const parts = splitHash(rest);
  if (!parts || !parts.length) return null;
  let [id, ...sub] = parts;
  if (aliases instanceof Map && aliases.has(id)) id = aliases.get(id);
  if (!registry || typeof registry.has !== 'function' || !registry.has(id)) return null;
  if (sub.length > MAX_SUB) sub = sub.slice(0, MAX_SUB);
  // a tail is only for a screen that asks for one (meta.tail); elsewhere the dotted segment rejects the route as before
  if (tail && !registry.get?.(id)?.meta?.tail) return null;
  return { id, sub, path: formatRoute(id, sub), tail, query };
}

/**
 * The two things a link may carry past its path, kept out of `path` (so the address bar is put back without them):
 * - tail: one last segment of the form `<tag>.<payload>` (e.g. a Policy Builder setup, `#/policy/p1.<token>`), for a
 *   screen whose meta has `tail: true`. Tag [a-z][a-z0-9]{0,7}, payload [A-Za-z0-9_-]{1,6000}
 *   (a Policy Builder token is at most 6000 characters).
 * - query: `?key=value` pairs after the path (e.g. `#/check?url=…`), at most 8 keys of [A-Za-z0-9_]{1,32} and values up
 *   to 2048 characters. Telegram's own tgWebApp* launch parameters are dropped. A frozen object with no prototype.
 * rest is the hash without the tail and the query, for splitHash.
 */
export const MAX_ARGS_HASH = 8192;
const TAIL = /^([^?&]*)\/([a-z][a-z0-9]{0,7}\.[A-Za-z0-9_-]{1,6000})\/?(?=$|[?&])/;
export function routeArgs(hash) {
  const none = { rest: hash, tail: '', query: Object.freeze(Object.create(null)) };
  if (typeof hash !== 'string' || hash.length > MAX_ARGS_HASH) return none;
  let rest = hash, tail = '';
  const m = TAIL.exec(hash);
  if (m) { tail = m[2]; rest = m[1] + hash.slice(m[0].length); }
  const query = Object.create(null);
  const q = rest.indexOf('?');
  if (q >= 0) {
    let n = 0;
    for (const pair of rest.slice(q + 1).split('&')) {
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      let k, v;
      try { k = decodeURIComponent(pair.slice(0, eq)); v = decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, ' ')); } catch { continue; }
      if (!/^[A-Za-z0-9_]{1,32}$/.test(k) || /^(?:tgWebApp|__proto__$|constructor$|prototype$)/.test(k) || v.length > 2048 || k in query) continue;
      if (++n > 8) break;
      query[k] = v;
    }
  }
  return { rest, tail, query: Object.freeze(query) };
}

/** '#/<id>/<sub>…' for a valid id and sub list; throws on a segment the router would not accept back. */
export function formatRoute(id, sub = []) {
  const all = [id, ...sub];
  for (const s of all) if (typeof s !== 'string' || !SEG.test(s)) throw new TypeError(`bad route segment: ${String(s).slice(0, 40)}`);
  return `#/${all.join('/')}`;
}

/** Accepts '#/a/b', '/a/b', 'a/b' or ['a', 'b'] and returns the hash form, or null. */
export function normalizePath(path) {
  if (Array.isArray(path)) return path.length ? `#/${path.join('/')}` : null;
  if (typeof path !== 'string' || !path) return null;
  if (path.startsWith('#')) return path;
  return `#/${path.replace(/^\/+/, '')}`;
}

/**
 * Navigation kind between two routes, for the transition: 'tab' (between tab roots or across tabs), 'push' (deeper in
 * the same tab), 'pop' (back up), 'sub' (same screen, other sub path) or 'none'.
 * `tabOf(id)` returns the tab a screen lives under; `depth(route)` how deep it is (tab root = 0).
 */
export function navKind(from, to, { tabOf, depth }) {
  if (!to) return 'none';
  if (!from) return 'tab';
  if (from.id === to.id) return from.path === to.path ? 'none' : (to.sub.length >= from.sub.length ? 'push' : 'pop');
  if (tabOf(from.id) !== tabOf(to.id)) return 'tab';
  const a = depth(from), b = depth(to);
  if (b > a) return 'push';
  if (b < a) return 'pop';
  return 'tab';
}
