// Break the Limit (ui/play.js, game logic in core/game.js; owned by the game branch). Kept alive: a run survives a tab switch.
import { mountPlay } from '../../ui/play.js';
import { legacy } from '../legacy.js';

export const meta = { id: 'play', title: 'Play', icon: 'play', order: 40, needs: [], tab: true, keep: true, css: false };
// the game's verdict haptics (ui/play.js) get their sounds: paid, held, refused
export const mount = legacy(mountPlay, { sounds: { success: 'paid', warning: 'held', error: 'refused' } });
