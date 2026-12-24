// The screen registry: one import per screen. Agents add or replace exactly one line here for their screen.
import * as consoleScreen from './console/index.js';
import * as checkScreen from './check/index.js';
import * as crewModule from './crew/index.js';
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

const crewScreen = asShellTab(crewModule, { order: 30, title: 'Crew' });

export const SCREENS = [consoleScreen, checkScreen, crewScreen, playScreen, moreScreen, burnsScreen, receiptsScreen, aboutScreen, setupScreen, healthScreen];

// The first screen when a link names none, and old ids that still open something.
export const DEFAULT_SCREEN = 'console';
export const ALIASES = new Map([['home', 'console'], ['game', 'play']]);
