// The screen registry: one import per screen. Agents add or replace exactly one line here for their screen.
import * as consoleScreen from './console/index.js';
import * as checkScreen from './check/index.js';
import * as crewScreen from './crew/index.js';
import * as playScreen from './play/index.js';
import * as moreScreen from './more/index.js';
import * as burnsScreen from './burns/index.js';
import * as receiptsScreen from './receipts/index.js';
import * as aboutScreen from './about/index.js';

export const SCREENS = [consoleScreen, checkScreen, crewScreen, playScreen, moreScreen, burnsScreen, receiptsScreen, aboutScreen];

// The first screen when a link names none, and old ids that still open something.
export const DEFAULT_SCREEN = 'console';
export const ALIASES = new Map([['home', 'console'], ['game', 'play']]);
