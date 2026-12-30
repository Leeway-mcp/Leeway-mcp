// The screen registry: one import per screen. Agents add or replace exactly one line here for their screen.
// Console, Check, Crew, Daily and Policy load on first open (lazyScreen below), so the first paint waits only for the shell.
import { ICONS as DAILY_ICONS } from './daily/dom.js';
import { ICONS as CREW_ICONS } from './crew/dom.js';
import { ICONS as POLICY_ICONS } from './policy/dom.js';
import { ICONS as EXPLORE_ICONS } from './merchants/dom.js';
import { ICON_PATHS as HOME_ICONS } from './home/dom.js';
// the Guard's shield with a keyhole (screens/allowances/index.js ICON_PATHS; repeated here so it stays lazy)
const ALLOWANCE_ICONS = Object.freeze(['M12 3 5 6v5.5c0 4.3 3 7.9 7 9.5 4-1.6 7-5.2 7-9.5V6Z', 'M13.7 10.3a1.7 1.7 0 1 1-3.4 0 1.7 1.7 0 0 1 3.4 0Z', 'M12 12v3.4']);
import * as playScreen from './play/index.js';
import * as moreScreen from './more/index.js';
import * as burnsScreen from './burns/index.js';
import * as receiptsScreen from './receipts/index.js';
import * as aboutScreen from './about/index.js';
import * as setupScreen from './setup/index.js';
import * as healthScreen from './health/index.js';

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
// a tab kept mounted across tab switches (the shell hides it and calls show()/hide()): the Console, so an offline preview,
// a pairing in progress or an open request is still there when the owner comes back from another tab
const kept = (m) => Object.freeze({ ...m, meta: freeze({ ...m.meta, keep: true }) });

// The lazy screens: meta (as the module registers it once adapted), loader, adapter.
// The bottom bar has five tabs: Home, Console, Check, Crew, More (coordinator, 2026-12-25). Everything else is under More:
// Tools (Policy, Merchants, Verify, ...) and Play (Daily Break, Break the Limit), then Burns, Receipts, About.
//  home  feat/miniapp-home, already a tab, the first screen
//  console  feat/miniapp-console, already a tab; kept mounted across tab switches (meta.keep, the `kept` adapter)
//  check, crew  CONTRACT.md modules (feat/miniapp-check, -crew) made tabs with the short tab-bar title
//  daily  feat/miniapp-daily, under More (Play); its model pulls in the 1.5 MB engine bundle (site/app/engine/leeway-engine.js)
//  policy  feat/miniapp-policy, under More; its share links are #/policy/p1.<token>
//  merchants, verify  feat/miniapp-explore, under More, already shell screens; Verify's bundle is large (ledger-tools.js)
//  insights  feat/miniapp-insights, under More (Tools, first row), already a shell screen
//  allowances  feat/miniapp-allowances: Allowances (who can spend your tokens), under Check (its Allowances segment); #/guard is its alias
//  island  feat/miniapp-island: Home's hero (home/index.js mounts it); as a screen only #/island/<lighthouse>, under Home
//  lab  feat/miniapp-policy-lab, under More, a shell screen; it pulls in the engine bundle; drafts come as #/lab/p1.<token>
//  passport  feat/miniapp-passport, under More (Tools) and a Home card once one is kept; #/passport/verify?p=lp1_… opens outside Telegram too
//  settings  feat/miniapp-digest, under More, already a shell screen: the "Weekly summary in the bot" switch
export const LAZY = Object.freeze([
  { meta: freeze({ id: 'home', title: 'Home', icon: 'sail', iconPaths: HOME_ICONS.lighthouse, order: 0, needs: [], tab: true, kicker: 'Your harbour' }), load: () => import('./home/index.js'), adapt: null },
  { meta: freeze({ id: 'console', title: 'Console', icon: 'console', order: 10, needs: [], tab: true, kicker: 'Owner console', keep: true }), load: () => import('./console/index.js'), adapt: kept },
  { meta: freeze({ id: 'check', title: 'Check', icon: 'shield', order: 20, needs: ['auth'], tab: true }), load: () => import('./check/index.js'), adapt: tab({ order: 20, title: 'Check' }) },
  { meta: freeze({ id: 'daily', title: 'Daily Break', icon: 'bolt', iconPaths: DAILY_ICONS.bolt, order: 60, needs: [], parent: 'more' }), load: () => import('./daily/index.js'), adapt: child({ parent: 'more', order: 60 }) },
  { meta: freeze({ id: 'crew', title: 'Crew', icon: 'crew', iconPaths: CREW_ICONS.crew, order: 30, needs: ['auth'], tab: true }), load: () => import('./crew/index.js'), adapt: tab({ order: 30, title: 'Crew' }) },
  { meta: freeze({ id: 'policy', title: 'Policy Builder', icon: 'logo', iconPaths: POLICY_ICONS.logo, order: 15, needs: [], parent: 'more', tail: true }), load: () => import('./policy/index.js'), adapt: child({ parent: 'more', tail: true, routeAsHash: true }) },
  { meta: Object.freeze({ id: 'merchants', title: 'x402 Market', icon: 'store', iconPaths: Object.freeze([...EXPLORE_ICONS.store]), order: 30, needs: Object.freeze([]), parent: 'more', kicker: 'x402 merchants, probed without paying' }), load: () => import('./merchants/index.js'), adapt: null },
  { meta: freeze({ id: 'allowances', title: 'Allowances', icon: 'shield', iconPaths: ALLOWANCE_ICONS, order: 12, parent: 'check', needs: ['auth'], kicker: 'Allowances' }), load: () => import('./allowances/index.js'), adapt: null },
  { meta: Object.freeze({ id: 'island', title: 'The island', icon: 'sail', order: 5, needs: Object.freeze([]), parent: 'home', kicker: 'Home' }), load: () => import('./island/index.js'), adapt: null },
  { meta: Object.freeze({ id: 'insights', title: 'Insights', icon: 'console', order: 8, needs: Object.freeze([]), parent: 'more', keep: true, kicker: 'Insights', iconPaths: Object.freeze(['M4 20V11', 'M10 20V5', 'M16 20v-6', 'M21 20H3']) }), load: () => import('./insights/index.js'), adapt: null },
  { meta: Object.freeze({ id: 'verify', title: 'Verify', icon: 'seal', iconPaths: Object.freeze([...EXPLORE_ICONS.seal]), order: 40, needs: Object.freeze([]), parent: 'more', kicker: 'Ledger and receipts' }), load: () => import('./verify/index.js'), adapt: null },
  { meta: Object.freeze({ id: 'lab', title: 'Policy Lab', icon: 'flask', order: 16, needs: Object.freeze([]), parent: 'more', tail: true, kicker: 'Policy Lab', iconPaths: Object.freeze(['M9 3h6', 'M10 3v6l-5 9a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-9V3', 'M7.5 15h9']) }), load: () => import('./lab/index.js'), adapt: null },
  { meta: Object.freeze({ id: 'passport', title: 'Agent Passport', icon: 'passport', order: 45, needs: Object.freeze([]), parent: 'more', kicker: 'Signed by the owner', iconPaths: Object.freeze(['M6 3h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z', 'M12 13.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M9 17h6']) }), load: () => import('./passport/index.js'), adapt: null },
  { meta: Object.freeze({ id: 'settings', title: 'Settings', icon: 'gear', order: 70, needs: Object.freeze([]), parent: 'more', kicker: 'Sound, the weekly summaries' }), load: () => import('./settings/index.js'), adapt: null },
].map((e) => Object.freeze(e)));
const lazy = Object.fromEntries(LAZY.map((e) => [e.meta.id, lazyScreen(e.meta, e.load, e.adapt)]));

// Break the Limit (the game, ui/play.js) moves from the bar to More > Play; its module keeps its own meta otherwise
const playChild = Object.freeze({ meta: Object.freeze({ ...playScreen.meta, tab: false, parent: 'more', order: 61, title: 'Break the Limit' }), mount: playScreen.mount });

export const SCREENS = [lazy.home, lazy.console, lazy.check, lazy.crew, moreScreen, lazy.allowances, lazy.island, lazy.insights, lazy.policy, lazy.lab, lazy.merchants, lazy.verify, lazy.passport, lazy.daily, setupScreen, healthScreen, playChild, burnsScreen, receiptsScreen, aboutScreen, lazy.settings];

// The first screen when a link names none, and old ids that still open something.
export const DEFAULT_SCREEN = 'home';
export const ALIASES = new Map([['game', 'play'], ['guard', 'allowances']]);
