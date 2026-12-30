// What is Leeway (ui/about.js).
import { mountAbout } from '../../ui/about.js';
import { legacy } from '../legacy.js';

export const meta = { id: 'about', title: 'What is Leeway', icon: 'about', order: 30, needs: [], parent: 'more', keep: true, css: false };
export const mount = legacy(mountAbout);
