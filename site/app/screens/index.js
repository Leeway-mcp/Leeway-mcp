// The screen registry: one import per screen. Agents add or replace exactly one line here for their screen.
// Console, Check, Crew and Daily load on first open (lazyTab below), so the first paint waits only for the shell.
import { ICONS as DAILY_ICONS } from './daily/dom.js';
import { ICONS as CREW_ICONS } from './crew/dom.js';
import * as playScreen from './play/index.js';
import * as moreScreen from './more/index.js';
import * as burnsScreen from './burns/index.js';
import * as receiptsScreen from './receipts/index.js';
import * as aboutScreen from './about/index.js';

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
 * A tab whose module is imported on its first mount. The meta is declared here so the tab bar and the router work
 * before the module loads; router.test.mjs checks that each one equals what the module itself would register.
 * adapt: asShellTab options for a CONTRACT.md-only module, or null for one that already speaks the shell's lifecycle.
 */
export function lazyTab(meta, load, adapt = null) {
  let mod = null;
  return Object.freeze({
    meta,
    async mount(root, ctx) {
      mod ||= await load().then((m) => (adapt ? asShellTab(m, adapt) : m));
      return mod.mount(root, ctx);
    },
  });
}

const freeze = (o) => Object.freeze({ ...o, needs: Object.freeze([...(o.needs || [])]) });
// the Owner Console (feat/miniapp-console) already declares itself a tab
export const CONSOLE_META = freeze({ id: 'console', title: 'Console', icon: 'console', order: 10, needs: [], tab: true, kicker: 'Owner console' });
// Check (feat/miniapp-check), Crew Pass (feat/miniapp-crew) and Daily Break (feat/miniapp-daily): CONTRACT.md modules,
// mapped by asShellTab; the meta is the one asShellTab gives with the short tab-bar title
export const CHECK_META = freeze({ id: 'check', title: 'Check', icon: 'shield', order: 20, needs: ['auth'], tab: true });
export const CREW_META = freeze({ id: 'crew', title: 'Crew', icon: 'shield', iconPaths: CREW_ICONS.shield, order: 30, needs: ['auth'], tab: true });
// Daily's model pulls in the 1.5 MB engine bundle (site/app/engine/leeway-engine.js)
export const DAILY_META = freeze({ id: 'daily', title: 'Daily', icon: 'bolt', iconPaths: DAILY_ICONS.bolt, order: 25, needs: [], tab: true });

const consoleScreen = lazyTab(CONSOLE_META, () => import('./console/index.js'));
const checkScreen = lazyTab(CHECK_META, () => import('./check/index.js'), { order: 20, title: 'Check' });
const crewScreen = lazyTab(CREW_META, () => import('./crew/index.js'), { order: 30, title: 'Crew' });
const dailyScreen = lazyTab(DAILY_META, () => import('./daily/index.js'), { order: 25, title: 'Daily' });

export const SCREENS = [consoleScreen, checkScreen, dailyScreen, crewScreen, playScreen, moreScreen, burnsScreen, receiptsScreen, aboutScreen];

// The first screen when a link names none, and old ids that still open something.
export const DEFAULT_SCREEN = 'console';
export const ALIASES = new Map([['home', 'console'], ['game', 'play']]);
