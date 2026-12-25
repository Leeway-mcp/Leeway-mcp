// Dev page wiring: mounts the Crew Pass screen on a stub ctx (test/fixtures.js). Not loaded by the app.
import { mount } from '../index.js';
import { stubCtx } from './fixtures.js';

const q = new URLSearchParams(location.search);
const scenario = q.get('s') || 'active';
const fail = new Set((q.get('fail') || '').split(',').filter(Boolean));
const { ctx, rec } = stubCtx(scenario, { sub: q.get('sub') || undefined, fail, delay: Number(q.get('delay') || 0) });
window.__crew = { rec, ctrl: mount(document.getElementById('root'), ctx) };
