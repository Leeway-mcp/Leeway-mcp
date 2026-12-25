// The screen registry: one import per screen. Agents add or replace exactly one line here for their screen.
// Console, Check, Crew, Daily and Policy load on first open (lazyScreen below), so the first paint waits only for the shell.
import { ICONS as DAILY_ICONS } from './daily/dom.js';
import { ICONS as CREW_ICONS } from './crew/dom.js';
import { ICONS as POLICY_ICONS } from './policy/dom.js';
import { ICONS as EXPLORE_ICONS } from './merchants/dom.js';
import * as playScreen from './play/index.js';
import * as moreScreen from './more/index.js';
import * as burnsScreen from './burns/index.js';
import * as receiptsScreen from './receipts/index.js';
import * as aboutScreen from './about/index.js';
import * as insightsScreen from './insights/index.js';

/**
 * The Crew Pass screen (feat/miniapp-crew) was written against CONTRACT.md alone: no `tab` in its meta, the
 * initial sub page read from ctx.sub, and `show(sub)` to switch pages. The shell calls show() with no argument after
 * every entry and onRoute(route) when only the sub path changes, so this maps one onto the other. A module that
 * already declares itself a tab or a child (the placeholder, or a later crew screen that speaks the shell's
 * lifecycle) is used as it is.
 */
export function asShellTab(mod, { order, title } = {}) {
  if (!mod || !mod.meta || mod.meta.tab || mod.meta.parent) return mod;
  // title: the short tab-bar label (and document title); the screen's own header keeps its full name
  const meta = Object.freeze({ ...mod.meta, tab: true, ...(order != null ? { order } : {}), ...(title ? { title } : {}) });
  return Object.freeze({
    meta,
    mount(root, ctx) {
      const inst = mod.mount(root, ctx);
      const unmount = typeof inst === 'function' ? inst : () => inst?.unmount?.();
      const out = { unmount };
      // the module renders its own first page from ctx.sub on mount; a bare show() would reset it, so none is passed on
      if (typeof inst?.show === 'function') out.onRoute = (route) => inst.show(route?.sub?.[0]);
      if (typeof inst?.hide === 'function') out.hide = () => inst.hide();
      return out;
    },
  });
}

/**
 * A screen that is not a tab, written against CONTRACT.md alone (meta without tab or parent, mount(root, ctx) ->
 * { unmount }): listed under `parent` (More). tail: the screen takes a `#/<id>/<tag>.<payload>` link (router.js
 * routeArgs); routeAsHash: the module reads its link from ctx.route as a hash string, so it gets `#/<id>/<tail>`.
 */
export function asChild(mod, { parent = 'more', order, title, tail = false, routeAsHash = false } = {}) {
  if (!mod || !mod.meta || mod.meta.tab || mod.meta.parent) return mod;
  const meta = Object.freeze({ ...mod.meta, parent, ...(order != null ? { order } : {}), ...(title ? { title } : {}), ...(tail ? { tail: true } : {}) });
  return Object.freeze({
    meta,
    mount(root, ctx) {
      const c = routeAsHash ? Object.freeze({ ...ctx, route: ctx?.route?.tail ? `#/${meta.id}/${ctx.route.tail}` : '' }) : ctx;
      const inst = mod.mount(root, c);
      return { unmount: typeof inst === 'function' ? inst : () => inst?.unmount?.() };
    },
  });
}

/**
 * A screen whose module is imported on its first mount, so the first paint waits only for the shell. The meta is
 * declared here so the tab bar, More and the router work before the module loads; router.test.mjs checks, for every
 * entry of LAZY, that it equals what the module itself registers once adapted.
 * adapt: (module) => shell screen (asShellTab or asChild), or null for a module that speaks the shell's lifecycle.
 */
export function lazyScreen(meta, load, adapt = null) {
  let mod = null;
  return Object.freeze({
    meta,
    async mount(root, ctx) {
      mod ||= await load().then((m) => (adapt ? adapt(m) : m));
      return mod.mount(root, ctx);
    },
  });
}

const freeze = (o) => Object.freeze({ ...o, needs: Object.freeze([...(o.needs || [])]) });
const tab = (opts) => (m) => asShellTab(m, opts);
const child = (opts) => (m) => asChild(m, opts);

// The lazy screens: meta (as the module registers it once adapted), loader, adapter.
//  console  feat/miniapp-console, already a tab
//  check, crew, daily  CONTRACT.md modules (feat/miniapp-check, -crew, -daily) made tabs with the short tab-bar title;
//    Daily's model pulls in the 1.5 MB engine bundle (site/app/engine/leeway-engine.js)
//  policy  feat/miniapp-policy, under More; its share links are #/policy/p1.<token>
//  merchants, verify  feat/miniapp-explore, under More, already shell screens; Verify's bundle is large (ledger-tools.js)
//  lab  feat/miniapp-policy-lab, under More, a shell screen; it pulls in the engine bundle; drafts come as #/lab/p1.<token>
export const LAZY = Object.freeze([
  { meta: freeze({ id: 'console', title: 'Console', icon: 'console', order: 10, needs: [], tab: true, kicker: 'Owner console' }), load: () => import('./console/index.js'), adapt: null },
  { meta: freeze({ id: 'check', title: 'Check', icon: 'shield', order: 20, needs: ['auth'], tab: true }), load: () => import('./check/index.js'), adapt: tab({ order: 20, title: 'Check' }) },
  { meta: freeze({ id: 'daily', title: 'Daily', icon: 'bolt', iconPaths: DAILY_ICONS.bolt, order: 25, needs: [], tab: true }), load: () => import('./daily/index.js'), adapt: tab({ order: 25, title: 'Daily' }) },
  { meta: freeze({ id: 'crew', title: 'Crew', icon: 'shield', iconPaths: CREW_ICONS.shield, order: 30, needs: ['auth'], tab: true }), load: () => import('./crew/index.js'), adapt: tab({ order: 30, title: 'Crew' }) },
  { meta: freeze({ id: 'policy', title: 'Policy Builder', icon: 'logo', iconPaths: POLICY_ICONS.logo, order: 15, needs: [], parent: 'more', tail: true }), load: () => import('./policy/index.js'), adapt: child({ parent: 'more', tail: true, routeAsHash: true }) },
  { meta: Object.freeze({ id: 'merchants', title: 'Merchants', icon: 'store', iconPaths: Object.freeze([...EXPLORE_ICONS.store]), order: 30, needs: Object.freeze([]), parent: 'more', kicker: 'x402 index' }), load: () => import('./merchants/index.js'), adapt: null },
  { meta: Object.freeze({ id: 'verify', title: 'Verify', icon: 'seal', iconPaths: Object.freeze([...EXPLORE_ICONS.seal]), order: 40, needs: Object.freeze([]), parent: 'more', kicker: 'Ledger and receipts' }), load: () => import('./verify/index.js'), adapt: null },
  { meta: Object.freeze({ id: 'lab', title: 'Policy Lab', icon: 'check', order: 16, needs: Object.freeze([]), parent: 'more', tail: true, kicker: 'Policy Lab', iconPaths: Object.freeze(['M9 3h6', 'M10 3v6l-5 9a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-9V3', 'M7.5 15h9']) }), load: () => import('./lab/index.js'), adapt: null },
].map((e) => Object.freeze(e)));
const lazy = Object.fromEntries(LAZY.map((e) => [e.meta.id, lazyScreen(e.meta, e.load, e.adapt)]));

export const SCREENS = [lazy.console, lazy.check, lazy.daily, lazy.crew, playScreen, moreScreen, lazy.policy, lazy.merchants, lazy.verify, lazy.lab, burnsScreen, receiptsScreen, aboutScreen, insightsScreen];

// The first screen when a link names none, and old ids that still open something.
export const DEFAULT_SCREEN = 'console';
export const ALIASES = new Map([['home', 'console'], ['game', 'play']]);
