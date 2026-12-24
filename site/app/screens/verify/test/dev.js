// Dev page wiring: mounts the Verify screen on a stub ctx. Files stay in this page's memory. Not loaded by the app.
import { mount } from '../index.js';
import { stubCtx } from '../../merchants/test/stub-ctx.js';

const { ctx, rec, attach } = stubCtx({ storage: globalThis.sessionStorage, id: 'verify' });
const screen = mount(document.getElementById('root'), { ...ctx, route: { id: 'verify', sub: [] } });
attach(screen);
window.__verify = { screen, rec };
