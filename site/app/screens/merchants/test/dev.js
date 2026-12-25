// Dev page wiring: mounts the Merchant Explorer on a stub ctx. It reads the index the site publishes (same origin).
// Not loaded by the app. ?m=<host> opens one merchant. ?radar=1 answers /app-api/radar/* from the sample week
// (test/radar-demo.js); ?radar=off and ?radar=auth show the published-index fallback with each reason.
import { mount } from '../index.js';
import { stubCtx } from './stub-ctx.js';
import { radarDemo } from './radar-demo.js';

const q = new URLSearchParams(location.search);
const { ctx, rec, attach } = stubCtx({ storage: globalThis.sessionStorage });
const m = q.get('m');
const rq = q.get('radar');
const radar = rq ? radarDemo({ mode: rq === 'off' ? 'off' : rq === 'auth' ? 'auth' : 'on', delayMs: 150 }) : null;
// ?radar=sample: the same week marked sample (as the app's ?demo=1 serves it), for the sample wording
if (radar && rq === 'sample') { const api = radar.api; radar.api = async (p, o) => { const r = await api(p, o); return r && typeof r === 'object' && !Array.isArray(r) ? { ...r, sample: true } : r; }; }
if (radar) { ctx.api = radar.api; if (rq !== 'off' && rq !== 'auth') document.querySelector('.xp-dev__tag').textContent = 'Dev preview · Radar sample week'; }
const screen = mount(document.getElementById('root'), { ...ctx, route: { id: 'merchants', sub: m ? [m.replace(/\./g, '_')] : [] } });
attach(screen);
window.__merchants = { screen, rec, radarCalls: radar ? radar.calls : null };
