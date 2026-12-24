// Burns (ui/burns.js): every $LEEWAY burn, read live from /token/burns.json.
import { mountBurns } from '../../ui/burns.js';
import { legacy } from '../legacy.js';

export const meta = { id: 'burns', title: 'Burns', icon: 'burns', order: 10, needs: [], parent: 'more', keep: true, css: false };
export const mount = legacy(mountBurns);
