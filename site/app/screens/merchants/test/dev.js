// Dev page wiring: mounts the Merchant Explorer on a stub ctx. It reads the index the site publishes (same origin).
// Not loaded by the app. ?m=<host> opens one merchant.
import { mount } from '../index.js';
import { stubCtx } from './stub-ctx.js';

const q = new URLSearchParams(location.search);
const { ctx, rec, attach } = stubCtx({ storage: globalThis.sessionStorage });
const m = q.get('m');
const screen = mount(document.getElementById('root'), { ...ctx, route: { id: 'merchants', sub: m ? [m.replace(/\./g, '_')] : [] } });
attach(screen);
window.__merchants = { screen, rec };
