// Dev page wiring: mounts the Daily Break screen on a stub ctx (no network). Not loaded by the app.
import { mount } from '../index.js';
import { stubCtx } from './stub-ctx.js';

const q = new URLSearchParams(location.search);
const { ctx } = stubCtx({ day: q.get('day'), api: q.get('api') || 'on', storage: globalThis.sessionStorage, local: globalThis.localStorage });
const ctrl = mount(document.getElementById('root'), ctx);
window.__daily = ctrl;
const play = q.get('play');
if (play) {
  const wait = () => new Promise((ok) => setTimeout(ok, 60));
  (async () => {
    while (!ctrl.run) await wait();
    const ids = play === 'par' ? ctrl.run.scenario.parLine : play.split(',').filter(Boolean);
    for (const id of ids) { ctrl.play(id); await wait(); }
    if (q.get('end') === '1' && !ctrl.run.over) ctrl.end();
    document.body.dataset.ready = '1';
  })();
} else (async () => { while (!ctrl.run) await new Promise((ok) => setTimeout(ok, 60)); document.body.dataset.ready = '1'; })();
